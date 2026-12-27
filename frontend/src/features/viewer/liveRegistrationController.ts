import {
  IDENTITY16,
  applyRegistrationMatrix,
  composeMatrices,
  initialRegistrationState,
  isTerminalEvent,
  reduceRegistrationEvent,
  startLiveRegistration,
  type LiveRegistrationEvent,
  type LiveRegistrationJob,
  type RegistrationMetric,
  type RegistrationState,
  type RegistrationTransform,
  type StartLiveRegistrationResult,
} from './liveRegistration';
import { gridOf, gridsMatch, type VolumeGrid } from './maskFollow';

export interface LiveRegistrationOptions {
  /** Layer path of the reference (Task 5). null/undefined: backend default. */
  referencePath?: string | null;
  /** Display matrix (flat row-major 16) of the reference layer, composed on the left. */
  referenceMatrix?: number[] | null;
  transform?: RegistrationTransform;
  metric?: RegistrationMetric;
}

export interface LiveRegistrationPlan {
  sourcePath: string;
  /** Path the caller should download/display now (raw source for a job, display_path for the fast path). */
  loadPath: string;
  /** Present when a streamed job was started. */
  job: LiveRegistrationJob | null;
  options: LiveRegistrationOptions;
  fastRegistered?: boolean;
  /** Fast path: cached moving->reference matrix (null when already on the reference grid). */
  fastMatrix?: number[] | null;
}

export interface ControllerConfig {
  subject: string;
  sessionId: string;
  /** Push a new vox2ras into the loaded image and redraw (NiiVue: image.setAffine + nv.updateGLVolume). */
  applyAffine: (layerPath: string, image: any, affine: number[][]) => void;
  onChange: (states: Record<string, RegistrationState>) => void;
  /** Fresh reference options at rerun time (the reference may have moved since the plan was made). */
  getReferenceOptions?: (layerPath: string) => Pick<LiveRegistrationOptions, 'referencePath' | 'referenceMatrix'>;
  /** Error text for a `cancelled` event the controller did not request (e.g. a server-side cancel). */
  cancelledMessage?: () => string;
  /** Monotonic clock in ms (tests inject a fake one). */
  now?: () => number;
  schedule?: (cb: () => void) => number;
  unschedule?: (id: number) => void;
  start?: typeof startLiveRegistration;
}

interface Layer {
  image: any;
  original: number[][];
  sourcePath: string;
  options: LiveRegistrationOptions;
}

interface ActiveJob {
  job: LiveRegistrationJob;
  unsub: (() => void) | null;
  pending: LiveRegistrationEvent[];
  frame: number | null;
}

/** Matrices queued above this count are a replayed backlog (fast optimizer / late subscribe): animate them. */
const REPLAY_MIN = 6;
/** A backlog is played out within roughly this time, whatever its length. */
const MAX_REPLAY_MS = 1200;
/** Never let a display update cost more than half of the main thread: wait as long as the last one took. */
const MAX_COOLDOWN_MS = 250;
/** Intermediate matrices closer than this to what is shown are skipped (0.05 mm; 5e-4 ~ 0.05 mm at 100 mm radius). */
const MIN_STEP_MM = 0.05;
const MIN_STEP_LINEAR = 5e-4;

/** True when `a` differs from `b` by a visible amount (translation in mm, linear part unitless). */
export function matrixStepIsVisible(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < 12; i++) {
    const lim = i % 4 === 3 ? MIN_STEP_MM : MIN_STEP_LINEAR;
    if (Math.abs(a[i] - b[i]) >= lim) return true;
  }
  return false;
}

interface Anim {
  /** Received matrices not yet shown; the last one is always shown exactly. */
  queue: number[][];
  frame: number | null;
  /** Playing a backlog: keeps stepping through it instead of jumping to the newest matrix. */
  replay: boolean;
  /** Last matrix pushed to the viewer (registration matrix, before the reference composition). */
  shown: number[] | null;
  lastAt: number;
  cooldown: number;
}

const defaultSchedule = (cb: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : (setTimeout(cb, 16) as unknown as number);
const defaultUnschedule = (id: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
  else clearTimeout(id);
};

export const DEFAULT_CANCELLED_MESSAGE = 'Registration was cancelled';

interface Follower {
  image: any;
  original: number[][];
  parent: string;
}

const readAffine = (image: any): number[][] =>
  (typeof image.getAffine === 'function' ? image.getAffine() : image.hdr.affine).map((r: number[]) => r.slice(0, 4));

/** Framework-free owner of per-layer live-registration jobs and state. */
export class LiveRegistrationController {
  private states: Record<string, RegistrationState> = {};
  /** Survives completion/failure so rerun/cancel keep working; removed only by forget. */
  private layers = new Map<string, Layer>();
  private jobs = new Map<string, ActiveJob>();
  /** State a layer had before it was starred, restored when the star moves away. */
  private preReference = new Map<string, RegistrationState | null>();
  /**
   * Display matrix per layer path (flat 16): maps the layer's RAW source world into the displayed world.
   * Live: R_used @ M; fast path: R @ (M_cached or I); native placement: I. Survives `forget` (a hidden row stays
   * on the rail and can still be the starred reference); dropped only by `clearDisplay`.
   */
  private display = new Map<string, number[]>();
  /** Native masks displayed through their parent's display matrix (same voxel grid). */
  private followers = new Map<string, Follower>();
  private anims = new Map<string, Anim>();
  private rerunTokens = new Map<string, number>();
  private rerunSeq = 0;
  private cfg: ControllerConfig;
  private listeners = new Set<() => void>();
  private coarseListeners = new Set<() => void>();
  private coarse: Record<string, RegistrationState> = {};

  constructor(cfg: ControllerConfig) { this.cfg = cfg; }

  getStates = (): Record<string, RegistrationState> => this.states;

  /** Every state change (one per animation frame while a job streams). For the panel. */
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };

  /**
   * States whose identity changes only on status/stage/level/error transitions, never per iteration:
   * what SubjectRecap reads so it does not re-render on every optimizer event (curves/iteration/metric/matrix
   * in these objects are stale; use `getStates` for them).
   */
  getCoarseStates = (): Record<string, RegistrationState> => this.coarse;
  subscribeCoarse = (l: () => void): (() => void) => { this.coarseListeners.add(l); return () => { this.coarseListeners.delete(l); }; };

  private now(): number { return this.cfg.now ? this.cfg.now() : (typeof performance !== 'undefined' ? performance.now() : Date.now()); }

  /** Raw-source-world -> displayed-world matrix of a layer (see `display`), or null if unknown. */
  getDisplayMatrix(layerPath: string): number[] | null {
    this.settle(layerPath); // a reference must be read at its final position, not mid-animation
    return this.display.get(layerPath) ?? null;
  }

  private animOf(path: string): Anim {
    let a = this.anims.get(path);
    if (!a) { a = { queue: [], frame: null, replay: false, shown: null, lastAt: -Infinity, cooldown: 0 }; this.anims.set(path, a); }
    return a;
  }

  private dropAnim(path: string) {
    const a = this.anims.get(path);
    if (!a) return;
    if (a.frame !== null) (this.cfg.unschedule ?? defaultUnschedule)(a.frame);
    this.anims.delete(path);
  }

  /** Push one registration matrix into the viewer (and every mask following it), timing the cost. */
  private showMatrix(path: string, layer: Layer, m: number[]) {
    const a = this.animOf(path);
    const t0 = this.now();
    const R = layer.options.referenceMatrix;
    this.cfg.applyAffine(path, layer.image, applyRegistrationMatrix(layer.original, m, R));
    this.setDisplay(path, composeMatrices(R, m));
    const t1 = this.now();
    a.shown = m;
    a.lastAt = t1;
    a.cooldown = Math.min(MAX_COOLDOWN_MS, Math.max(0, t1 - t0));
  }

  private kick(path: string) {
    const a = this.animOf(path);
    if (a.frame !== null) return;
    a.frame = (this.cfg.schedule ?? defaultSchedule)(() => { a.frame = null; this.tick(path); });
  }

  private tick(path: string) {
    const a = this.anims.get(path);
    const layer = this.layers.get(path);
    if (!a || !layer || a.queue.length === 0) { if (a) a.replay = false; return; }
    if (this.now() < a.lastAt + a.cooldown) { this.kick(path); return; }
    const steps = a.replay ? Math.max(1, Math.floor(MAX_REPLAY_MS / Math.max(16, a.cooldown))) : 1;
    const n = a.replay ? Math.ceil(a.queue.length / steps) : a.queue.length;
    const batch = a.queue.splice(0, n);
    const m = batch[batch.length - 1];
    const lastOne = a.queue.length === 0;
    if (lastOne ? !a.shown || a.shown.some((v, i) => v !== m[i]) : !a.shown || matrixStepIsVisible(m, a.shown)) {
      this.showMatrix(path, layer, m);
    }
    if (lastOne) a.replay = false; else this.kick(path);
  }

  /** Show the newest received matrix now (exact), dropping the rest of any queued animation. */
  private settle(path: string) {
    const a = this.anims.get(path);
    const layer = this.layers.get(path);
    if (!a || !layer || a.queue.length === 0) return;
    const m = a.queue[a.queue.length - 1];
    a.queue = [];
    a.replay = false;
    if (a.frame !== null) { (this.cfg.unschedule ?? defaultUnschedule)(a.frame); a.frame = null; }
    this.showMatrix(path, layer, m);
  }

  /** The row left the rail: forget its display matrix. */
  clearDisplay(layerPath: string) { this.display.delete(layerPath); }

  private setDisplay(path: string, matrix: number[]) {
    this.display.set(path, matrix);
    this.followers.forEach((f, maskPath) => {
      if (f.parent === path) this.cfg.applyAffine(maskPath, f.image, applyRegistrationMatrix(f.original, matrix));
    });
  }

  /** Layers a native mask can follow: live job ran here and the layer is registering or (live-)registered. */
  private isFollowable(path: string): boolean {
    const st = this.states[path];
    if (!this.layers.has(path) || !st) return false;
    return st.status === 'registering' || st.status === 'registered' || st.status === 'reference'
      || (st.status === 'failed' && !st.error); // stopped: the last live matrix is kept
  }

  /**
   * A volume derived from `parentPath` on the SAME voxel grid (e.g. its skull-stripped brain) can be displayed raw
   * and follow it: the parent is live-registering/registered, or sits on the reference via the fast path / native
   * placement (its display matrix is known and still tracked).
   */
  canFollow(parentPath: string): boolean {
    if (this.isFollowable(parentPath)) return true;
    const st = this.states[parentPath];
    return !!st && this.display.has(parentPath) && !(st.status === 'failed' && st.error);
  }

  hasFollowCandidates(): boolean {
    for (const p of this.layers.keys()) if (this.isFollowable(p)) return true;
    return false;
  }

  /** A followable layer whose raw grid equals `grid` (dims + vox2ras within 1e-3), or null. */
  findGridParent(grid: VolumeGrid | null): string | null {
    if (!grid) return null;
    for (const [p, layer] of this.layers) {
      if (this.isFollowable(p) && gridsMatch(grid, gridOf(layer.image, layer.original))) return p;
    }
    return null;
  }

  /** Display a (raw) mask through `parentPath`'s display matrix, now and on every later update. */
  follow(maskPath: string, image: any, parentPath: string) {
    const original = readAffine(image);
    this.followers.set(maskPath, { image, original, parent: parentPath });
    this.cfg.applyAffine(maskPath, image, applyRegistrationMatrix(original, this.display.get(parentPath) ?? IDENTITY16));
  }

  private setState(path: string, next: RegistrationState | null) {
    const s = { ...this.states };
    if (next) s[path] = next; else delete s[path];
    this.states = s;
    let coarseChanged = false;
    const c: Record<string, RegistrationState> = {};
    for (const k of Object.keys(s)) {
      const o = this.coarse[k];
      const n = s[k];
      const same = o && o.status === n.status && o.stage === n.stage && o.level === n.level && o.levels === n.levels
        && o.error === n.error && o.live === n.live && o.transform === n.transform && o.metric === n.metric;
      c[k] = same ? o : n;
      if (!same) coarseChanged = true;
    }
    if (Object.keys(this.coarse).length !== Object.keys(c).length) coarseChanged = true;
    if (coarseChanged) { this.coarse = c; this.coarseListeners.forEach(l => l()); }
    this.cfg.onChange(s);
    this.listeners.forEach(l => l());
  }

  /** Ask the backend; decide what to display now. Throws if the request itself fails. */
  async plan(sourcePath: string, options: LiveRegistrationOptions = {}): Promise<LiveRegistrationPlan> {
    const transform = options.transform ?? 'affine';
    const metric = options.metric ?? 'mi';
    const res: StartLiveRegistrationResult = await (this.cfg.start ?? startLiveRegistration)({
      subject: this.cfg.subject,
      sessionId: this.cfg.sessionId,
      sourcePath,
      referencePath: options.referencePath ?? null,
      transform,
      metric,
    });
    if (res.kind === 'fast') {
      this.setState(sourcePath, {
        ...initialRegistrationState(transform, metric),
        // Already on the reference grid is plain native placement; 'reference' belongs to the star.
        status: res.registered ? 'registered' : 'native',
      });
      return {
        sourcePath, loadPath: res.displayPath, job: null, options,
        fastRegistered: res.registered, fastMatrix: res.matrix ?? null,
      };
    }
    this.setState(sourcePath, { ...initialRegistrationState(transform, metric), status: 'registering', live: true });
    return { sourcePath, loadPath: sourcePath, job: res, options };
  }

  /** The planned layer failed to load: stop its job and drop its state. */
  discard(plan: LiveRegistrationPlan) {
    // The backend dedupes identical requests to one job: don't kill a job another binding is using.
    if (plan.job && this.jobs.get(plan.sourcePath)?.job.jobId !== plan.job.jobId) void plan.job.cancel();
    if (!this.layers.has(plan.sourcePath) && !this.jobs.has(plan.sourcePath)) this.setState(plan.sourcePath, null);
  }

  /** Call once the (raw) image is displayed: starts consuming events for a job plan. */
  attach(layerPath: string, image: any, plan: LiveRegistrationPlan) {
    // A previous optimizer for this path must not keep running server-side, unless it is the very job we got again.
    this.stopJob(layerPath, this.jobs.get(layerPath)?.job.jobId !== plan.job?.jobId);
    this.layers.delete(layerPath);
    this.dropAnim(layerPath);
    if (!plan.job) {
      // Fast path: the file is resampled onto the reference's native grid; if the reference is itself
      // displayed through R, move the layer into the displayed world too (R @ file affine).
      const R = plan.options.referenceMatrix;
      const hasR = !!R && R.length === 16;
      if (hasR) {
        this.cfg.applyAffine(layerPath, image, applyRegistrationMatrix(readAffine(image), IDENTITY16, R));
      }
      // In terms of the RAW source (what the backend registers against when this layer is starred), the layer
      // sits at R @ M_cached (M = I when the source was already on the reference grid).
      this.setDisplay(layerPath, composeMatrices(hasR ? R : null, plan.fastMatrix ?? null));
      return;
    }
    const original = readAffine(image);
    this.layers.set(layerPath, { image, original, sourcePath: plan.sourcePath, options: plan.options });
    this.setDisplay(layerPath, [...IDENTITY16]); // shown raw until the first iteration arrives
    this.bind(layerPath, plan.job);
  }

  private bind(path: string, job: LiveRegistrationJob) {
    const active: ActiveJob = { job, unsub: null, pending: [], frame: null };
    this.jobs.set(path, active);
    active.unsub = job.subscribe((ev) => this.enqueue(path, active, ev));
  }

  private enqueue(path: string, active: ActiveJob, ev: LiveRegistrationEvent) {
    if (this.jobs.get(path) !== active) return; // stale
    active.pending.push(ev);
    if (isTerminalEvent(ev)) { this.flush(path, active); return; }
    if (active.frame === null) {
      active.frame = (this.cfg.schedule ?? defaultSchedule)(() => { active.frame = null; this.flush(path, active); });
    }
  }

  private flush(path: string, active: ActiveJob) {
    if (active.frame !== null) { (this.cfg.unschedule ?? defaultUnschedule)(active.frame); active.frame = null; }
    const events = active.pending;
    active.pending = [];
    const layer = this.layers.get(path);
    if (events.length === 0 || this.jobs.get(path) !== active || !layer) return;
    let state = this.states[path] ?? initialRegistrationState();
    const matrices: number[][] = [];
    for (const raw of events) {
      // Every cancel the controller issues unsubscribes first, so a `cancelled` reaching here was not requested:
      // surface it as a failure instead of silently leaving the layer unregistered.
      const ev: LiveRegistrationEvent = raw.type === 'cancelled'
        ? { type: 'error', detail: this.cfg.cancelledMessage?.() ?? DEFAULT_CANCELLED_MESSAGE }
        : raw;
      state = reduceRegistrationEvent(state, ev);
      if ((ev.type === 'iter' || ev.type === 'done') && ev.matrix.length === 16) matrices.push(ev.matrix);
    }
    if (state.status === 'failed' || state.status === 'native') {
      this.dropAnim(path);
      this.cfg.applyAffine(path, layer.image, layer.original); // revert
      this.setDisplay(path, [...IDENTITY16]);
    } else if (matrices.length) {
      this.present(path, layer, matrices, state.status !== 'registering');
    }
    this.setState(path, state);
    if (state.status !== 'registering') this.stopJob(path, false);
  }

  /**
   * Show freshly received matrices. Normal streaming (a few per frame): the newest one is applied right away,
   * but no sooner than the previous apply's own cost, so a slow GL upload cannot saturate the main thread.
   * A backlog (the optimizer finished before the stream attached, or events piled up) is played back as a
   * short animation through the received matrices. Either way the last received matrix (the `done` one) is
   * always shown exactly, and a terminal batch with no backlog is applied synchronously.
   */
  private present(path: string, layer: Layer, matrices: number[][], terminal: boolean) {
    const a = this.animOf(path);
    a.queue.push(...matrices);
    if (!a.replay && a.queue.length <= REPLAY_MIN) {
      if (terminal || this.now() >= a.lastAt + a.cooldown) { this.settle(path); return; }
      a.queue = [a.queue[a.queue.length - 1]]; // coalesce: only the newest matters
    } else {
      a.replay = true;
    }
    this.kick(path);
  }

  /** Release the stream (and optionally cancel the server job); the layer record is kept. */
  private stopJob(path: string, cancelServer: boolean) {
    const active = this.jobs.get(path);
    if (!active) return;
    active.unsub?.();
    if (active.frame !== null) (this.cfg.unschedule ?? defaultUnschedule)(active.frame);
    if (cancelServer) void active.job.cancel();
    this.jobs.delete(path);
  }

  /** True when the layer has a raw in-memory record, so a re-run can restart from native placement. */
  canRerun(layerPath: string): boolean { return this.layers.has(layerPath); }

  /** Stop the optimizer but KEEP the last applied matrix; state becomes `failed` without an error ("Stopped"). */
  stop(layerPath: string) {
    const active = this.jobs.get(layerPath);
    if (!active) return;
    this.flush(layerPath, active); // apply any buffered iterations so state matches what is shown
    this.settle(layerPath);
    if (this.jobs.get(layerPath) !== active) return; // already finished by the flush
    this.stopJob(layerPath, true);
    const prev = this.states[layerPath] ?? initialRegistrationState();
    this.setState(layerPath, { ...prev, status: 'failed', stage: null, error: null });
  }

  /** Stop the optimizer (if running) and revert the layer to its original placement. */
  cancel(layerPath: string) {
    const layer = this.layers.get(layerPath);
    if (!layer) return;
    this.stopJob(layerPath, true);
    this.dropAnim(layerPath);
    this.cfg.applyAffine(layerPath, layer.image, layer.original);
    this.setDisplay(layerPath, [...IDENTITY16]);
    const prev = this.states[layerPath];
    this.setState(layerPath, { ...(prev ?? initialRegistrationState()), status: 'native', stage: null });
  }

  /**
   * The layer became the starred reference: stop any running job (reverting to native placement) and mark it
   * `reference`. A finished registration keeps its matrix so layers registered against it compose with it.
   */
  markReference(layerPath: string) {
    const wasRunning = this.jobs.has(layerPath);
    if (wasRunning) this.cancel(layerPath);
    // Capture AFTER cancelling, so unmarking never restores a `registering` spinner with no job behind it.
    if (!this.preReference.has(layerPath)) {
      this.preReference.set(layerPath, wasRunning
        ? { ...(this.states[layerPath] ?? initialRegistrationState()), status: 'native', stage: null }
        : this.states[layerPath] ?? null);
    }
    if (wasRunning) {
      this.setState(layerPath, { ...initialRegistrationState(), status: 'reference' });
      return;
    }
    const prev = this.states[layerPath] ?? initialRegistrationState();
    this.setState(layerPath, { ...prev, status: 'reference' });
  }

  /** The star moved away from this layer: restore the state it had before (or `native` if it had none). */
  unmarkReference(layerPath: string) {
    if (!this.preReference.has(layerPath)) return;
    const prev = this.preReference.get(layerPath) ?? null;
    this.preReference.delete(layerPath);
    if (this.states[layerPath]?.status !== 'reference') return;
    this.setState(layerPath, prev ?? { ...initialRegistrationState(), status: 'native' });
  }

  /** Layer removed/hidden: cancel any job and forget everything about it. */
  forget(layerPath: string) {
    this.rerunTokens.delete(layerPath);
    this.stopJob(layerPath, true);
    // `display` outlives forget (a hidden row can still be the starred reference): a dropped replay queue must
    // not leave an intermediate matrix there. Map only: the layer is leaving the viewer, no GL/follower calls.
    const q = this.anims.get(layerPath)?.queue;
    const layer = this.layers.get(layerPath);
    if (q && q.length && layer) this.display.set(layerPath, composeMatrices(layer.options.referenceMatrix, q[q.length - 1]));
    this.dropAnim(layerPath);
    this.layers.delete(layerPath);
    this.followers.delete(layerPath);
    this.preReference.delete(layerPath);
    if (this.states[layerPath]) this.setState(layerPath, null);
  }

  /** Forget every layer except `keep` (used when the viewer replaces all volumes). */
  forgetAllExcept(keep: string | null = null) {
    const all = new Set([...this.layers.keys(), ...this.jobs.keys(), ...this.followers.keys()]);
    all.forEach(p => { if (p !== keep) this.forget(p); });
  }

  /** Restart from the original (native) placement with new settings; works after done/failed. */
  async rerun(layerPath: string, opts: { transform: RegistrationTransform; metric: RegistrationMetric }) {
    const layer = this.layers.get(layerPath);
    if (!layer) return; // layer was loaded via the fast path: nothing native to re-register
    const options = { ...layer.options, ...this.cfg.getReferenceOptions?.(layerPath), ...opts };
    const prevState = this.states[layerPath];
    // Per-layer in-flight token: a newer rerun (or forget) supersedes this one, whose result is then discarded.
    const token = ++this.rerunSeq;
    this.rerunTokens.set(layerPath, token);
    const superseded = () => this.rerunTokens.get(layerPath) !== token;
    try {
      const plan = await this.plan(layer.sourcePath, options);
      if (superseded()) return;
      if (!plan.job) {
        // Backend says no work is needed (cached/same grid): keep the current placement and previous state.
        if (prevState) this.setState(layerPath, prevState);
        return;
      }
      this.stopJob(layerPath, this.jobs.get(layerPath)?.job.jobId !== plan.job.jobId);
      this.dropAnim(layerPath);
      this.cfg.applyAffine(layerPath, layer.image, layer.original);
      this.setDisplay(layerPath, [...IDENTITY16]);
      layer.options = options;
      this.bind(layerPath, plan.job);
    } catch (e: any) {
      if (superseded()) return;
      this.stopJob(layerPath, true);
      this.dropAnim(layerPath);
      this.setState(layerPath, {
        ...initialRegistrationState(opts.transform, opts.metric),
        status: 'failed', error: String(e?.message ?? e),
      });
    }
  }

  dispose() {
    this.forgetAllExcept(null);
  }
}
