import type { BrushSettings, ResectionMode, Vec3 } from './types';
import { VolumeResectionModel } from './VolumeResectionModel';
import {
  configureAlphaClip,
  find3DPane,
  getMvpFor3DPane,
  mirrorMaskToDrawing,
  type NiivueLike,
  redraw,
  storedValueOf,
  wrapVolume,
} from './niivueAdapter';
import { firstHitAlongRay, unprojectMouseToRay } from './voxelMath';
import { markCineVolumeDirty } from '../../lib/cineProgram';
import * as cineMod from '../../lib/cineProgram';
import { visibleIntensityThreshold } from '../../features/viewer/tissue';
import { isLabelLike } from '../../features/viewer/layerTextures';
import { DisplacementSession, type PushMode } from './DisplacementSession';
import type { StrokeDelta as DisplaceDelta } from './displacement';
import { boxOfBalls, boxOfIndices, mergeBox, setGlassCarve, type CarveBox } from '../../lib/glassCarve';

export interface ResectionControllerOptions {
  /** Initial brush configuration. */
  brush?: Partial<BrushSettings>;
  /** Defaults to 'derivedVolume' (true carve of the rendered volume). */
  mode?: ResectionMode;
  /** Legacy diagnostic index; carving now applies to every loaded NiiVue volume. */
  volumeIndex?: number;
  /** Called after each redraw so the React UI can re-render counters. */
  onChange?: () => void;
}

export type ResectionTool = 'resect' | 'displace';
const DEFAULT_DISPLACE_FORCE_PCT = 30;

const DEFAULT_BRUSH: BrushSettings = {
  radiusMm: 10,
  forcePct: 50,
  tissueThreshold: 0, // "anything above background counts as tissue" — kept internal.
  maxRayLengthMm: null,
};

/**
 * Maximum bowl peak depth at 100 % force, in mm. The brush is a Gaussian
 * bowl whose centre depth scales linearly with force; force=100 % carves
 * up to this much in a single stamp.
 */
const MAX_PEAK_DEPTH_MM = 3.0;

/**
 * Minimum time between brush stamps, in ms, mapped from the force slider.
 * Low force → slow stamping (curette feel); high force → fast (drill feel).
 */
const STAMP_INTERVAL_AT_FULL_MS = 16;    // ~60 Hz at force=100 (one stamp per frame)
const STAMP_INTERVAL_AT_MIN_MS = 250;    // ~4 Hz when force is barely on

/**
 * Floor multiplier on the smallest voxel dimension for the bowl's peak
 * depth. > 1 ensures the bowl always has enough axial extent to enclose at
 * least one voxel centre at the bowl axis, so the canary fires and no
 * stamp is a complete no-op.
 */
const PEAK_DEPTH_VOXEL_FLOOR = 1.0;

/**
 * Orchestrates the resection tool. Owns the model, handles mouse events on
 * the canvas, and keeps NiiVue in sync. The controller is entirely
 * imperative — the React layer just calls `attach`, sets `enabled`, and
 * subscribes to `onChange`.
 */
export class ResectionController {
  private readonly nv: NiivueLike;
  private readonly canvas: HTMLCanvasElement;
  private readonly opts: Required<Omit<ResectionControllerOptions, 'brush'>> & { brush: BrushSettings };

  private modelsByVolume = new Map<any, VolumeResectionModel>();
  private _enabled = false;
  private _mode: ResectionMode;
  private _tool: ResectionTool = 'resect';
  private _pushMode: PushMode = 'radial';
  private _displaceForcePct = DEFAULT_DISPLACE_FORCE_PCT;
  /** Visual-only tissue displacement; the resection masks stay in undisplaced (base) space. */
  private readonly session: DisplacementSession;
  /** One chronological history across both tools: which tool's action is undone/redone next. Model stacks hold the carves. */
  private order: ('carve' | 'displace')[] = [];
  private redoOrder: ('carve' | 'displace')[] = [];
  private displaceUndo: DisplaceDelta[] = [];
  private displaceRedo: DisplaceDelta[] = [];
  private lastDisplaceUploadMs = 0;
  private displaceUploadTimer: ReturnType<typeof setTimeout> | null = null;
  private displaceUploadBox: CarveBox | null = null;
  private dragging = false;
  private rafQueued = false;
  /** 3D camera captured at stroke start; restored if anything resets it mid-stroke. */
  private viewLock: { az: number; el: number; scale: number; pos: number[] | null } | null = null;
  private lastEvent: { x: number; y: number } | null = null;
  /** Previous carve centre in mm — used to sweep continuous lateral coverage. */
  private lastStrokeMm: Vec3 | null = null;
  /** performance.now() of the last stamp — used for the rate throttle. */
  private lastStampTimeMs = 0;
  static readonly UPLOAD_INTERVAL_MS = 33;
  private carveUploadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastVolumeUploadTime = 0;
  private now(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
  private flushCarveUpload = (): void => {
    this.carveUploadTimer = null;
    this.lastVolumeUploadTime = this.now();
    this.uploadVolumes(Array.from(this.modelsByVolume.keys()));
    if (this.dragging) this.opts.onChange();
  };
  /** performance.now() of the last volume texture upload — throttles updateGLVolume to 30 Hz. */
  /** Print one diagnostic block on the very first carve attempt. */
  /** Saved original `nv.updateGLVolume` so persistence-hook can be removed. */
  private originalUpdateGLVolume: (() => void) | null = null;
  /** Animation-frame id for the persistence watchdog. */
  private watchdogRaf = 0;
  /** Re-entry guard so the watchdog can't loop through our own updateGLVolume. */
  private inWatchdogUpload = false;
  /** Floating div that visualises the brush footprint in the 3D pane. */
  private brushCursorEl: HTMLDivElement | null = null;

  constructor(nv: NiivueLike, canvas: HTMLCanvasElement, options: ResectionControllerOptions = {}) {
    this.nv = nv;
    this.canvas = canvas;
    this.opts = {
      brush: { ...DEFAULT_BRUSH, ...(options.brush ?? {}) },
      mode: options.mode ?? 'derivedVolume',
      volumeIndex: options.volumeIndex ?? 0,
      onChange: options.onChange ?? (() => {}),
    };
    this._mode = this.opts.mode;
    this.session = new DisplacementSession({
      nv,
      models: () => this.modelsByVolume.entries(),
      mode: () => this._mode,
      onWarped: (box) => this.onDisplaced(box),
      isNearest: (v) => { try { return isLabelLike(v); } catch { return false; } },
    });
  }

  // ---- public API ----------------------------------------------------------

  get enabled(): boolean { return this._enabled; }
  /** Tissue is currently pushed: mesh points and volumes on screen are not the real data. */
  get displaced(): boolean { return this.session.active; }
  get brush(): BrushSettings { return this.opts.brush; }
  get mode(): ResectionMode { return this._mode; }
  get tool(): ResectionTool { return this._tool; }
  get pushMode(): PushMode { return this._pushMode; }
  get displaceForcePct(): number { return this._displaceForcePct; }
  get hasUndo(): boolean { return this.order.length > 0 || this.activeModels().some((m) => m.hasUndo); }
  get hasRedo(): boolean { return this.redoOrder.length > 0 || this.activeModels().some((m) => m.hasRedo); }
  /** Total masked voxels across all active resection models. */
  get maskedVoxelCount(): number {
    let n = 0;
    for (const model of this.activeModels()) {
      const count = (model as { maskedCount?: number }).maskedCount;
      if (typeof count === 'number') {
        n += count;
      } else {
        // Fallback for lightweight test doubles that only provide `mask`.
        const m = model.mask;
        for (let i = 0; i < m.length; i++) if (m[i]) n++;
      }
    }
    return n;
  }

  get activeVolumeModelCount(): number { return this.activeModels().length; }

  setBrushRadius(mm: number): void {
    this.opts.brush.radiusMm = Math.max(0.5, mm);
    this.opts.onChange();
  }
  setForcePct(pct: number): void {
    this.opts.brush.forcePct = Math.max(0, Math.min(100, pct));
    this.opts.onChange();
  }
  setTool(tool: ResectionTool): void {
    this._tool = tool;
    this.opts.onChange();
  }
  setPushMode(mode: PushMode): void {
    this._pushMode = mode;
    this.opts.onChange();
  }
  setDisplaceForcePct(pct: number): void {
    this._displaceForcePct = Math.max(1, Math.min(100, pct));
    this.opts.onChange();
  }
  /** Advanced override — not surfaced in the default UI. */
  setTissueThreshold(t: number): void {
    this.opts.brush.tissueThreshold = t;
    this.opts.onChange();
  }
  setMode(mode: ResectionMode): void {
    this._mode = mode;
    // Mode toggle is a render-time concern; nothing to recompute right now,
    // but we re-mirror the mask so the drawing layer matches the new mode.
    this.syncDrawingLayer();
    this.redraw();
    this.opts.onChange();
  }

  setEnabled(on: boolean): void {
    if (on === this._enabled) return;
    this._enabled = on;
    if (on) {
      this.ensureModels();
      // NiiVue listens to mouse events (not pointer events) on the canvas in
      // bubble phase. We register in capture phase and use
      // stopImmediatePropagation so the canvas's bubble-phase listeners
      // (NiiVue's rotate / pan / wheel handlers) don't also fire.
      this.canvas.addEventListener('mousedown', this.onMouseDown, true);
      this.canvas.addEventListener('mousemove', this.onHoverMove, true);
      this.canvas.addEventListener('mouseleave', this.onHoverLeave, true);
      this.canvas.addEventListener('contextmenu', this.swallow, true);
      this.canvas.style.cursor = 'none';
      this.ensureBrushCursor();
      // eslint-disable-next-line no-console
      console.info('[resection] enabled — drag in the 3D pane to carve');
    } else {
      this.canvas.removeEventListener('mousedown', this.onMouseDown, true);
      this.canvas.removeEventListener('mousemove', this.onHoverMove, true);
      this.canvas.removeEventListener('mouseleave', this.onHoverLeave, true);
      this.canvas.removeEventListener('contextmenu', this.swallow, true);
      this.detachDragListeners();
      this.canvas.style.cursor = '';
      this.removeBrushCursor();
      // Displacement is NOT cleared: it stays on volumes, meshes and glass until Reset, a new plan or a new background.
    }
    this.opts.onChange();
  }

  /** Drop all displacement (volumes, meshes, history entries); carves are kept. */
  private clearDisplacement(): void {
    if (!this.session.reset() && this.displaceUndo.length === 0 && this.displaceRedo.length === 0) return;
    this.dropDisplaceHistory();
    this.redraw();
  }

  private dropDisplaceHistory(): void {
    this.order = this.order.filter((k) => k === 'carve');
    this.redoOrder = this.redoOrder.filter((k) => k === 'carve');
    this.displaceUndo = [];
    this.displaceRedo = [];
  }

  undo(): void {
    if (this.order[this.order.length - 1] === 'displace') {
      const d = this.displaceUndo.pop();
      this.order.pop();
      if (d) {
        this.displaceRedo.push(d);
        this.redoOrder.push('displace');
        this.session.undo(d);
        this.redraw();
        this.opts.onChange();
      }
      return;
    }
    let changed = false;
    for (const model of this.activeModels()) {
      changed = model.undoStroke() || changed;
    }
    if (changed) {
      this.order.pop();
      this.redoOrder.push('carve');
      this.syncDrawingLayer();
      this.redraw();
      this.opts.onChange();
    }
  }

  redo(): void {
    if (this.redoOrder[this.redoOrder.length - 1] === 'displace') {
      const d = this.displaceRedo.pop();
      this.redoOrder.pop();
      if (d) {
        this.displaceUndo.push(d);
        this.order.push('displace');
        this.session.redo(d);
        this.redraw();
        this.opts.onChange();
      }
      return;
    }
    let changed = false;
    for (const model of this.activeModels()) {
      changed = model.redoStroke() || changed;
    }
    if (changed) {
      this.redoOrder.pop();
      this.order.push('carve');
      this.syncDrawingLayer();
      this.redraw();
      this.opts.onChange();
    }
  }

  reset(): void {
    const models = this.activeModels();
    if (models.length === 0) return;
    this.session.reset();
    this.order = []; this.redoOrder = []; this.displaceUndo = []; this.displaceRedo = [];
    for (const model of models) model.reset();
    this.syncDrawingLayer();
    this.redraw();
    this.opts.onChange();
  }

  /** Build a copy of the carved volume buffer for export / save. */
  snapshotDerivedVolume(): ArrayBufferView | null {
    const m = this.primaryModel();
    // Displacement is visual only: an export must see the undisplaced carved tissue.
    return (m && this.session.snapshotBase(m)) ?? m?.snapshotDerivedVolume() ?? null;
  }

  /**
   * Return the model for a specific NiiVue volume object, or null if none
   * has been built yet (e.g. volume not loaded). Used at save time to extract
   * the mask and undo/redo history.
   */
  getModel(nvVolume: unknown): VolumeResectionModel | null {
    const member = this.resolveMemberVolume(nvVolume);
    if (!member) return null;
    return this.modelsByVolume.get(member) ?? null;
  }

  /**
   * Resolve a caller-held NiiVue volume reference to the live member of
   * `nv.volumes`. Normally identical; falls back to matching by volume id so
   * a reference that went stale across a volume reload still resolves instead
   * of silently addressing nothing. Migrates a same-id model entry onto the
   * live object when the underlying image buffer is identical.
   */
  resolveMemberVolume(nvVolume: unknown): unknown | null {
    const volumes: unknown[] = Array.isArray(this.nv?.volumes) ? this.nv.volumes : [];
    if (!nvVolume) return null;
    if (volumes.includes(nvVolume)) return nvVolume;
    const id = (nvVolume as { id?: unknown })?.id;
    if (id === undefined || id === null) return null;
    const member = volumes.find((v) => (v as { id?: unknown })?.id === id);
    if (!member) return null;
    const stale = this.modelsByVolume.get(nvVolume);
    if (stale) {
      this.modelsByVolume.delete(nvVolume);
      const memberImg = (member as { img?: unknown })?.img ?? null;
      if (memberImg && (stale.vol.liveImg as unknown) === memberImg) {
        this.modelsByVolume.set(member, stale);
      }
    }
    return member;
  }

  /**
   * Replace the model for `nvVolume` with a pre-built one (loaded from a
   * saved plan). Mirrors the mask to the drawing layer and redraws immediately.
   * Installs the persistence hook and watchdog if not already running.
   */
  loadModel(nvVolume: unknown, model: VolumeResectionModel): void {
    const member = this.resolveMemberVolume(nvVolume) ?? nvVolume;
    this.clearDisplacement();
    const oldModel = this.modelsByVolume.get(member);
    if (oldModel) {
      // wrapVolume captured originalImg from the carved live buffer, so the
      // new model's originalImg reflects the old plan's carve rather than the
      // pristine pre-carve state. Inherit the truly pristine snapshot from the
      // outgoing model and restore live so syncDrawingLayer starts from a clean
      // slate (no bleeding of the old plan into the new one).
      const pristine = oldModel.vol.originalImg as any;
      (model.vol.originalImg as any).set(pristine);
      (model.vol.liveImg as any).set(pristine);
    }
    this.modelsByVolume.set(member, model);
    this.installPersistenceHook();
    this.startWatchdog();
    this.syncDrawingLayer();
    this.redraw();
    this.opts.onChange();
  }

  /** Un-carve every layer whose model is not in `keep`: a loaded plan replaces what was carved before it. */
  resetExcept(keep: ReadonlySet<VolumeResectionModel>): void {
    const others = this.activeModels().filter((m) => !keep.has(m));
    if (others.length === 0) return;
    for (const m of others) m.reset();
    this.order = [];
    this.redoOrder = [];
    this.syncDrawingLayer();
    this.redraw();
    this.opts.onChange();
  }

  /** Discard the model so a new volume can be attached. */
  dispose(): void {
    this.setEnabled(false);
    this.stopWatchdog();
    this.uninstallPersistenceHook();
    this.removeBrushCursor();
    this.session.dispose();
    if (this.displaceUploadTimer) clearTimeout(this.displaceUploadTimer);
    if (this.carveUploadTimer !== null) {
      clearTimeout(this.carveUploadTimer);
      this.carveUploadTimer = null;
    }
    for (const v of this.modelsByVolume.keys()) {
      delete (v as any).__meridianCarveMask;
      delete (v as any).__meridianOrigImg;
    }
    this.modelsByVolume.clear();
    this.carveDirtyUnknown = true;
    setGlassCarve(this.nv, null);
  }

  /**
   * Ensure a model exists for the given NiiVue volume object, wrapping it on
   * demand. Used by wand-erase, which targets a specific layer without
   * requiring the brush to be enabled first. Returns null when the volume has
   * no image data (e.g. a mesh representation).
   */
  ensureModelForVolume(nvVolume: unknown): VolumeResectionModel | null {
    const member = this.resolveMemberVolume(nvVolume);
    if (!member || !(member as { img?: unknown }).img) return null;
    const existing = this.modelsByVolume.get(member);
    if (existing) return existing;
    const volumes: unknown[] = Array.isArray(this.nv?.volumes) ? this.nv.volumes : [];
    const idx = volumes.indexOf(member);
    if (idx < 0) return null;
    const vol = wrapVolume(this.nv, idx);
    if (!vol) return null;
    configureAlphaClip(this.nv);
    const model = new VolumeResectionModel(vol);
    this.modelsByVolume.set(member, model);
    this.installPersistenceHook();
    this.startWatchdog();
    return model;
  }

  /**
   * Commit a wand-grown RAS index set to the given target NiiVue volumes.
   * Every target records its own stroke (correct per-volume originals), so
   * undo restores each layer exactly. Targets must share the seed grid —
   * the caller filters by dims. Refreshes rendering and notifies React.
   *
   * Fast path: `applyIndices` already wrote the sentinel at exactly the new
   * voxels, so there is no full-volume restamp — O(grown), not O(volume).
   * Only mark-only mode takes the full `syncDrawingLayer` route.
   */
  commitWandErase(
    targetNvVolumes: unknown[],
    rasIndices: ArrayLike<number>,
  ): { models: number; voxels: number } {
    let models = 0;
    let voxels = 0;
    // The wand grew on the displayed tissue: for displaced volumes the same tissue is other base voxels.
    const set = this.session.active ? this.session.indexSet(rasIndices) : null;
    const baseIdx = set ? this.session.toBase(set) : null;
    for (const nvVol of targetNvVolumes) {
      const m = this.ensureModelForVolume(nvVol);
      if (!m) continue;
      m.beginStroke();
      const n = baseIdx && this.session.has(m) ? this.session.applyBase(m, baseIdx) : m.applyIndices(rasIndices);
      const delta = m.endStroke();
      if (delta) {
        models++;
        voxels += n;
      }
    }
    if (models > 0) {
      this.clearRedoHistory();
      this.order.push('carve');
      if (set) this.session.rewarp(this.session.pad(set.box));
      if (this._mode === 'displayOnly') {
        this.syncDrawingLayer();
        this.redraw();
      } else {
        this.clearDrawingLayer();
        const primary = this.primaryModel();
        if (primary) {
          const { nx, ny, nz } = primary.vol.dims;
          this.noteCarved(boxOfIndices(rasIndices, [nx, ny, nz]));
        }
        // Upload only the carved layers: updateGLVolume re-uploads EVERY
        // volume texture (full CPU convert + GPU upload each), which stalls
        // for seconds with several large overlays. Same refreshLayers calls,
        // restricted to what changed, with a full redraw fallback.
        this.uploadVolumes(targetNvVolumes);
      }
      this.opts.onChange();
    }
    return { models, voxels };
  }

  /** Blank the NiiVue drawing layer (used after incremental erase commits). */
  private clearDrawingLayer(): void {
    try {
      const bmp = this.nv?.drawBitmap as Uint8Array | undefined;
      if (bmp) bmp.fill(0);
      this.nv?.refreshDrawing?.();
    } catch {
      // Drawing layer is cosmetic — never break the carve path.
    }
  }

  private consumeDirtyBox(): CarveBox | undefined {
    if (this.carveDirtyUnknown) return undefined;
    const box = this.carveDirty ?? undefined;
    this.carveDirty = null;
    return box;
  }

  private uploadVolumes(volumes: Iterable<any>): void {
    const box = this.consumeDirtyBox();
    for (const [v, m] of this.modelsByVolume.entries()) {
      (v as any).__meridianCarveMask =
        this._mode === 'displayOnly' ? undefined : (this.session.displayedMask(m) ?? m.mask);
      (v as any).__meridianOrigImg =
        this._mode === 'displayOnly'
          ? undefined
          : (this.session.active ? (this.session.snapshotBase(m) ?? m.vol.originalImg) : m.vol.originalImg);
    }
    const targets = new Set(volumes);
    const allVolumes: any[] = Array.isArray(this.nv?.volumes) ? this.nv.volumes : [];
    const primary = this.modelsByVolume.keys().next().value;
    if (typeof this.nv.refreshLayers === 'function') {
      let layer = 0;
      let uploaded = 0;
      for (const v of allVolumes) {
        if (!v?.toRAS) continue;
        if (targets.has(v)) {
          this.nv.refreshLayers(v, layer);
          markCineVolumeDirty(this.nv, v, v === primary ? box : undefined);
          uploaded++;
        }
        layer++;
      }
      if (uploaded === 0) this.nv.updateGLVolume?.();
    } else {
      this.nv.updateGLVolume?.();
      for (const v of targets) {
        markCineVolumeDirty(this.nv, v, v === primary ? box : undefined);
      }
    }
    this.publishCarve(box);
    this.nv.drawScene?.();
  }

  // ---- internals -----------------------------------------------------------

  /** The carved volumes' voxels changed in place: the cinematic value pack must repack them. */
  private markCarved(tracked = false): void {
    // Only a stroke that noted its box may narrow the repack, and only for the primary volume (the box's grid).
    const box = tracked ? this.pendingCarveBox() : undefined;
    let first = true;
    for (const v of this.modelsByVolume.keys()) { markCineVolumeDirty(this.nv, v, first ? box : undefined); first = false; }
    this.publishCarve();
  }

  /** Voxels changed in the primary volume since the last publish, or undefined when not tracked. */
  private pendingCarveBox(): CarveBox | undefined {
    return this.carveDirtyUnknown ? undefined : this.carveDirty ?? undefined;
  }

  private carveVersion = 0;
  /** Voxels changed since the last publish; unknown (first publish, undo/redo/reset, mode flips) means a full upload. */
  private carveDirty: CarveBox | null = null;
  private carveDirtyUnknown = true;
  private noteCarved(box: CarveBox | null): void {
    if (this.carveDirtyUnknown || !box) return;
    this.carveDirty = this.carveDirty ? mergeBox(this.carveDirty, box) : box;
  }
  /**
   * Hand the primary mask to the glass pass, which cuts glass surfaces where it is set. The texture is updated lazily,
   * once per glass draw, from the dirty box when it is known. Nothing changed since the last publish: nothing to do.
   */
  private publishCarve(box?: CarveBox): void {
    for (const [v, m] of this.modelsByVolume.entries()) {
      (v as any).__meridianCarveMask =
        this._mode === 'displayOnly' ? undefined : (this.session.displayedMask(m) ?? m.mask);
      (v as any).__meridianOrigImg =
        this._mode === 'displayOnly'
          ? undefined
          : (this.session.active ? (this.session.snapshotBase(m) ?? m.vol.originalImg) : m.vol.originalImg);
    }
    if (this._mode === 'displayOnly') {
      this.carveDirtyUnknown = true;
      this.carveDirty = null;
      setGlassCarve(this.nv, null);
      return;
    }
    const m = this.primaryModel();
    if (!m) { this.carveDirtyUnknown = true; this.carveDirty = null; setGlassCarve(this.nv, null); return; }
    if (!this.carveDirtyUnknown && !this.carveDirty && !box) return;
    const { nx, ny, nz } = m.vol.dims;
    const dirty = box ?? (this.carveDirtyUnknown ? undefined : this.carveDirty ?? undefined);
    this.carveDirty = null;
    this.carveDirtyUnknown = false;
    // Glass meshes move with the warp, so they must be cut by the displayed mask.
    setGlassCarve(this.nv, { mask: this.session.displayedMask(m) ?? m.mask, dims: [nx, ny, nz], mm2frac: m.vol.mm2frac, version: ++this.carveVersion, dirty });
  }

  private redraw(): void {
    this.carveDirtyUnknown = true; // undo / redo / reset / mode flips: the changed region is not tracked
    this.nv.updateGLVolume?.();
    this.markCarved();
    this.nv.drawScene?.();
  }

  refreshActiveVolumeModels(): void {
    const volumes: any[] = Array.isArray(this.nv?.volumes) ? this.nv.volumes : [];
    const active = new Set(volumes.filter((v) => v?.img));
    for (const volume of Array.from(this.modelsByVolume.keys())) {
      if (!active.has(volume)) {
        this.modelsByVolume.delete(volume);
        this.carveDirtyUnknown = true; // the primary model (mask, dims) may have changed: republish in full
        this.publishCarve();
      }
    }

    for (let i = 0; i < volumes.length; i++) {
      const volume = volumes[i];
      if (!volume?.img || this.modelsByVolume.has(volume)) continue;
      const vol = wrapVolume(this.nv, i);
      if (!vol) continue;
      configureAlphaClip(this.nv);
      const model = new VolumeResectionModel(vol);
      if (this.dragging) model.beginStroke();
      this.modelsByVolume.set(volume, model);
      // eslint-disable-next-line no-console
      console.info('[resection] sentinel value for carved voxels:', vol.backgroundValue,
        '(cal_min/max are configured by the viewer; sentinel sits far below cal_min)');
    }

    if (this.modelsByVolume.size > 0) {
      this.installPersistenceHook();
      this.startWatchdog();
    }
  }

  private ensureModels(): boolean {
    this.refreshActiveVolumeModels();
    if (this.modelsByVolume.size > 0) return true;
    // eslint-disable-next-line no-console
    console.warn('[resection] cannot build model yet — no active NiiVue volumes');
    return false;
  }

  private activeModels(): VolumeResectionModel[] {
    this.refreshActiveVolumeModels();
    return Array.from(this.modelsByVolume.values());
  }

  private primaryModel(): VolumeResectionModel | null {
    return this.activeModels()[0] ?? null;
  }

  /**
   * Make the carve survive any external refresh — adding tracts/meshes,
   * loading overlays, mode toggles, etc. — by intercepting
   * `nv.updateGLVolume` and re-applying the mask to `vol.img` immediately
   * before the texture is re-uploaded. The mask is the source of truth;
   * `liveImg` is treated as a possibly-stale cache.
   *
   * Idempotent — we only patch once per NiiVue instance.
   */
  private installPersistenceHook(): void {
    if (this.originalUpdateGLVolume) return;
    const nv = this.nv;
    if (typeof nv?.updateGLVolume !== 'function') return;
    const original = nv.updateGLVolume.bind(nv);
    this.originalUpdateGLVolume = original;
    nv.updateGLVolume = (...args: unknown[]) => {
      this.refreshActiveVolumeModels();
      // The watchdog has just re-applied the mask itself: a second full-volume scan would only repeat it.
      if (!this.inWatchdogUpload) this.reapplyMaskToLiveBuffer();
      return original(...args);
    };
  }

  private uninstallPersistenceHook(): void {
    if (!this.originalUpdateGLVolume) return;
    try { this.nv.updateGLVolume = this.originalUpdateGLVolume; } catch { /* noop */ }
    this.originalUpdateGLVolume = null;
  }

  /**
   * Watchdog. Once per animation frame we verify that the carved state is
   * still reflected in `vol.img`. If NiiVue reassigned the buffer (mesh load,
   * overlay add, etc.) we re-resolve our reference. If a known-masked voxel
   * has been reverted to its pre-carve value we re-apply the mask and force
   * a re-upload. The mask is the source of truth; the live buffer is cache.
   *
   * Cost when idle: a single property read + maybe one indexed compare.
   */
  private startWatchdog(): void {
    if (this.watchdogRaf) return;
    const tick = () => {
      this.watchdogTick();
      // Idle (mode off, nothing carved or displaced): no per-frame loop; enabling or loading a model restarts it.
      this.watchdogRaf = this.watchdogNeeded() ? requestAnimationFrame(tick) : 0;
    };
    this.watchdogRaf = requestAnimationFrame(tick);
  }

  private stopWatchdog(): void {
    if (this.watchdogRaf) cancelAnimationFrame(this.watchdogRaf);
    this.watchdogRaf = 0;
  }

  /** The loop only has work while the mode is on, a displacement is shown, or something is carved. */
  private watchdogNeeded(): boolean {
    if (this._enabled || this.session.active) return true;
    for (const m of this.modelsByVolume.values()) if (m.canaryRasIdx >= 0) return true;
    return false;
  }

  private watchdogTick(): void {
    if (this.inWatchdogUpload) return;
    if (this.session.active) {
      this.refreshActiveVolumeModels();
      if (this.session.dropIfOrphaned()) { // the background volume was replaced by a different one
        this.dropDisplaceHistory();
        this.redraw();
        this.opts.onChange();
        return;
      }
      this.session.watchMeshes();
      if (!this.session.repair()) return;
      this.inWatchdogUpload = true;
      try { this.nv.updateGLVolume?.(); } finally { this.inWatchdogUpload = false; }
      this.markCarved();
      return;
    }
    if (this._mode !== 'derivedVolume') return;
    this.refreshActiveVolumeModels();

    let needUpload = false;
    for (const [volume, m] of this.modelsByVolume) {
      const canaryRas = m.canaryRasIdx;
      if (canaryRas < 0 || !volume?.img) continue; // nothing carved yet

      let needReapply = false;
      // Did NiiVue swap out the buffer (e.g. img regenerated from imgRaw)?
      if (volume.img !== m.vol.liveImg) {
        m.vol.liveImg = volume.img;
        needReapply = true;
      } else {
        const natIdx = m.vol.rasToNativeIndex[canaryRas];
        const cur = (volume.img as unknown as { [k: number]: number })[natIdx];
        const bg = storedValueOf(volume.img as ArrayBufferView, m.vol.backgroundValue);
        // NaN-safe compare against the value the buffer actually holds (float32 rounding, integer wrap/clamp).
        const reverted = Number.isNaN(bg) ? !Number.isNaN(cur) : cur !== bg;
        if (reverted) needReapply = true;
      }

      if (!needReapply) continue;
      this.reapplyMaskToModel(m);
      needUpload = true;
    }

    if (!needUpload) return;

    // Trigger texture re-upload. Use a re-entry guard so our hooked
    // updateGLVolume (which re-applies on its own) doesn't cascade.
    this.inWatchdogUpload = true;
    try { this.nv.updateGLVolume?.(); }
    finally { this.inWatchdogUpload = false; }
    this.markCarved();
  }

  /**
   * Restore the carved state to `vol.img`:
   *   1. Walk the binary mask, write the sentinel at every core voxel.
   *   2. Walk `edgeWrites`, write each stored blended value at the
   *      corresponding feathered-edge voxel.
   *
   * Mask voxels and edgeWrites entries are mutually exclusive by construction
   * (see `applyBrush`), so the order doesn't change the result. Both passes
   * are O(touched voxels), idempotent, and safe to run before any GPU
   * texture upload. Called from the updateGLVolume hook and the watchdog.
   */
  private reapplyMaskToLiveBuffer(): void {
    if (this.session.active) { this.session.repair(); return; } // base + warp, not the raw mask
    // In displayOnly mode the volume buffer should stay pristine — nothing
    // to enforce here.
    if (this._mode === 'displayOnly') return;
    for (const model of this.modelsByVolume.values()) {
      this.reapplyMaskToModel(model);
    }
  }

  private reapplyMaskToModel(m: VolumeResectionModel): void {
    const ras2nat = m.vol.rasToNativeIndex;
    const live = m.vol.liveImg as unknown as { [k: number]: number };
    const bg = m.vol.backgroundValue;
    const mask = m.mask;
    for (let r = 0; r < mask.length; r++) {
      if (mask[r]) live[ras2nat[r]] = bg;
    }
    if (m.edgeWrites.size > 0) {
      for (const [rasIdx, value] of m.edgeWrites) {
        // Defensive: if mask was set after edgeWrites for this voxel, the
        // core wins. (Shouldn't happen with current invariants but cheap.)
        if (mask[rasIdx]) continue;
        live[ras2nat[rasIdx]] = value;
      }
    }
  }

  private syncDrawingLayer(): void {
    const models = this.activeModels();
    const primary = models[0];
    if (!primary) return;

    if (this.session.active) {
      // Rebuild every displayed volume from (original + mask) through the warp.
      this.session.rebuild();
      if (this._mode === 'displayOnly') mirrorMaskToDrawing(this.nv, this.session.displayedMask(primary) ?? primary.mask, 1);
      else mirrorMaskToDrawing(this.nv, new Uint8Array(primary.mask.length), 0);
      return;
    }

    if (this._mode === 'displayOnly') {
      // "Mark only": leave the rendered volume intact and use the drawing
      // layer (red overlay) as the visual indicator. Include the feathered
      // edge voxels in the mark so the painted region matches what would
      // be carved — otherwise marks look smaller than the carved volume.
      for (const model of models) {
        const live = model.vol.liveImg as any;
        const orig = model.vol.originalImg as any;
        live.set(orig);
      }
      mirrorMaskToDrawing(this.nv, primary.mask, 1, primary.edgeWrites);
    } else {
      // "Carve": the rendered voxels themselves represent the resection.
      // Re-apply mask to the live buffer (safe after an undo / mode-flip)
      // and CLEAR the drawing layer — otherwise the red overlay paints on
      // top of the carved cavity and hides it.
      //
      // Mask is RAS-ordered; live/orig are native-ordered. Start from the
      // pristine buffer in native order, then re-stamp both the binary core
      // (mask) AND the feathered edge writes via the permutation.
      for (const model of models) {
        const v = model.vol;
        const mask = model.mask;
        const live = v.liveImg as any;
        const orig = v.originalImg as any;
        const ras2nat = v.rasToNativeIndex;
        live.set(orig);
        for (let r = 0; r < mask.length; r++) {
          if (mask[r]) live[ras2nat[r]] = v.backgroundValue;
        }
        for (const [rasIdx, value] of model.edgeWrites) {
          if (mask[rasIdx]) continue;
          live[ras2nat[rasIdx]] = value;
        }
      }
      mirrorMaskToDrawing(this.nv, new Uint8Array(primary.mask.length), 0);
    }
  }

  // Mouse handlers — installed on the canvas in CAPTURE phase. We use
  // stopImmediatePropagation so NiiVue's own mousedown/mousemove/mouseup
  // listeners (also on the canvas, bubble phase) never see the event.
  // Drag-phase listeners go on `window` so we don't lose the gesture if
  // the cursor leaves the canvas.

  private swallow = (e: Event): void => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (!this._enabled) return;
    if (e.button !== 0) return; // left-click only
    if (!this.ensureModels()) return;

    // Snapshot the 3D camera BEFORE any redraw so the stroke keeps the
    // user's rotated/zoomed/panned view (tract edit mode behaves the same).
    const sc = this.nv?.scene;
    this.viewLock = sc
      ? {
          az: sc.renderAzimuth,
          el: sc.renderElevation,
          scale: sc.volScaleMultiplier,
          pos: this.nv.position ? Array.from(this.nv.position as ArrayLike<number>) : null,
        }
      : null;

    // Force a synchronous render before reading any pane/camera geometry.
    // NiiVue's own layout (canvas backing-store size, pivot3D,
    // furthestFromPivot, volScaleMultiplier) only gets recomputed inside an
    // actual draw3D() pass. A ResizeObserver-driven resize (e.g. the
    // ResectionPanel mounting and shrinking the viewer when resection mode
    // turns on) is rAF-deferred, so without this, the very first click of a
    // stroke can read stale pivot/scale/canvas-size state left over from
    // before that resize settled — reconstructing a camera that doesn't
    // match what's actually on screen. NiiVue's own picking (crosshair /
    // depthPicker) never hits this because it always runs *inside* the same
    // draw3D() call that renders the frame; this makes ours do the same.
    this.nv?.drawScene?.();

    const pane = find3DPane(this.nv);
    const inside = pane && this.inPane(e, pane.cssRect);
    if (!pane || !inside) return;

    // Block NiiVue from also processing this mousedown.
    e.stopImmediatePropagation();
    e.preventDefault();

    this.dragging = true;
    this.lastStrokeMm = null;
    this.lastStampTimeMs = 0;
    this.lastVolumeUploadTime = 0;
    this.clearRedoHistory();
    if (this._tool === 'displace') {
      for (const model of this.activeModels()) model.clearRedo();
      this.session.beginStroke();
    } else {
      for (const model of this.activeModels()) model.beginStroke();
    }
    this.lastEvent = this.cssCoords(e);
    window.addEventListener('mousemove', this.onMouseMove, true);
    window.addEventListener('mouseup', this.onMouseUp, true);
    this.applyAtCurrentEvent();
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this._enabled || !this.dragging) return;
    e.stopImmediatePropagation();
    this.lastEvent = this.cssCoords(e);
    if (this.rafQueued) return;
    this.rafQueued = true;
    requestAnimationFrame(() => {
      this.rafQueued = false;
      // Mouseup may land before this frame: the stroke is already closed.
      if (this.dragging) this.applyAtCurrentEvent();
    });
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (!this._enabled || !this.dragging) return;
    e.stopImmediatePropagation();
    this.dragging = false;
    this.lastStrokeMm = null;
    this.detachDragListeners();
    if (this._tool === 'displace') {
      const delta = this.session.endStroke();
      if (delta) { this.displaceUndo.push(delta); this.order.push('displace'); }
      this.flushDisplaceUpload();
      this.redraw();
      this.restoreViewLock();
      this.viewLock = null;
      this.opts.onChange();
      return;
    }
    let carved = false;
    for (const model of this.activeModels()) carved = !!model.endStroke() || carved;
    if (carved) this.order.push('carve');
    if (this.session.active || this._mode === 'displayOnly') {
      this.syncDrawingLayer();
      this.redraw();
    } else {
      if (this.carveUploadTimer !== null) {
        clearTimeout(this.carveUploadTimer);
        this.carveUploadTimer = null;
      }
      this.flushCarveUpload();
    }
    this.restoreViewLock();
    this.viewLock = null;
    this.opts.onChange();
  };

  /** Re-apply the stroke-start camera if something reset it; redraw only on change. */
  private restoreViewLock(): void {
    const lock = this.viewLock;
    const nv = this.nv;
    const sc = nv?.scene;
    if (!lock || !sc) return;
    const pos = nv.position ? Array.from(nv.position as ArrayLike<number>) : null;
    const posChanged = !!lock.pos && (!pos || lock.pos.some((v, i) => v !== pos[i]));
    if (sc.renderAzimuth === lock.az && sc.renderElevation === lock.el
      && sc.volScaleMultiplier === lock.scale && !posChanged) return;
    // eslint-disable-next-line no-console
    console.warn('[resection] camera changed during stroke, restoring', {
      az: [sc.renderAzimuth, lock.az], el: [sc.renderElevation, lock.el],
      scale: [sc.volScaleMultiplier, lock.scale], pos: [pos, lock.pos],
    }, new Error('trace').stack);
    sc.renderAzimuth = lock.az;
    sc.renderElevation = lock.el;
    sc.volScaleMultiplier = lock.scale;
    if (lock.pos) nv.position = lock.pos;
    try { nv.drawScene?.(); } catch { /* non-critical */ }
  }

  private detachDragListeners(): void {
    window.removeEventListener('mousemove', this.onMouseMove, true);
    window.removeEventListener('mouseup', this.onMouseUp, true);
  }

  // ─── Brush cursor visualization ─────────────────────────────────────────
  //
  // A simple absolutely-positioned div sized to the projected brush diameter.
  // Lives as a sibling of the canvas, follows the cursor while resection is
  // enabled, and hides when the cursor leaves the 3D pane. The diameter is
  // computed from the MVP by projecting two world-mm points (brush centre
  // and centre + r·X̂) so it tracks the real on-screen brush size as the
  // user zooms / rotates.

  private onHoverMove = (e: MouseEvent): void => {
    if (!this._enabled || this.dragging) return;
    const css = this.cssCoords(e);
    // Cheap pick — when hovering outside tissue this returns null and we
    // still want the cursor to follow the mouse, so fall back to mm=null.
    const pick = this.pickVoxelUnderMouse(css.x, css.y);
    this.updateBrushCursor(css.x, css.y, pick?.mm ?? null, true);
  };

  private onHoverLeave = (): void => {
    if (!this.brushCursorEl) return;
    this.brushCursorEl.style.display = 'none';
  };

  private ensureBrushCursor(): void {
    if (this.brushCursorEl) return;
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const el = document.createElement('div');
    el.className = 'resection-brush-cursor';
    el.style.display = 'none';
    parent.appendChild(el);
    this.brushCursorEl = el;
  }

  private removeBrushCursor(): void {
    this.brushCursorEl?.remove();
    this.brushCursorEl = null;
  }

  private updateBrushCursor(cssX: number, cssY: number, brushMm: Vec3 | null, visible: boolean): void {
    const el = this.brushCursorEl;
    if (!el) return;
    if (!visible) { el.style.display = 'none'; return; }

    const pane = find3DPane(this.nv);
    const inPane = !!pane && cssX >= pane.cssRect.left && cssX <= pane.cssRect.left + pane.cssRect.width
                            && cssY >= pane.cssRect.top  && cssY <= pane.cssRect.top + pane.cssRect.height;
    if (!inPane) { el.style.display = 'none'; return; }

    const diameterPx = this.projectBrushDiameterPx(brushMm, pane);
    
    // Position the cursor at the mouse position (cssX/cssY are canvas-relative)
    // The brush carves at brushMm (ray intersection), but the cursor should follow the mouse
    // for better UX - the diameter projection accounts for the depth at the hit point
    
    // Position relative to the canvas's offsetParent (the niivue-container)
    // so coordinates match the canvas's CSS-pixel space.
    const rect = this.canvas.getBoundingClientRect();
    const parentRect = el.parentElement?.getBoundingClientRect();
    const offX = parentRect ? rect.left - parentRect.left : 0;
    const offY = parentRect ? rect.top - parentRect.top : 0;

    el.style.display = 'block';
    el.style.left = `${offX + cssX}px`;
    el.style.top = `${offY + cssY}px`;
    el.style.width = `${diameterPx}px`;
    el.style.height = `${diameterPx}px`;
  }

  /**
   * On-screen brush diameter in CSS pixels at the current view. If we have a
   * hit point we use that as the reference depth — the projection is more
   * accurate where the user is actually carving. Otherwise we fall back to
   * the volume centre.
   *
   * Projects points offset from the center in multiple directions (X, Y, Z)
   * and takes the maximum screen-space distance to get the true apparent
   * diameter of the sphere from the current viewing angle.
   *
   * Uses the bowl's enclosing radius (max of lateral radius and peak depth)
   * to show the full extent of the brush, including the depth component.
   */
  private projectBrushDiameterPx(brushMm: Vec3 | null, pane: NonNullable<ReturnType<typeof find3DPane>>): number {
    const r = this.opts.brush.radiusMm;
    const mvp = getMvpFor3DPane(this.nv, pane);
    const model = this.primaryModel();
    if (!mvp || !model) return Math.max(8, r * 2);
    
    // Reference point for projection: pick or volume centre.
    const ref: Vec3 = brushMm ?? model.vol.frac2mm([0.5, 0.5, 0.5]);
    
    // Calculate the actual brush extent based on force (peak depth)
    const forceUnit = this.opts.brush.forcePct / 100;
    const pix = model.vol.pixDimsMm;
    const minVoxMm = Math.min(pix[0], pix[1], pix[2]);
    const peakDepth = Math.max(minVoxMm * PEAK_DEPTH_VOXEL_FLOOR, forceUnit * MAX_PEAK_DEPTH_MM);
    const halfVox = 0.5 * minVoxMm;
    // The bowl's enclosing sphere radius (from voxelMath.forEachVoxelInBowl)
    const enclosingRadius = Math.max(r, peakDepth) + halfVox;
    
    // Project center point
    const center = projectMmToCss(mvp, ref, pane);
    if (!center) return Math.max(8, r * 2);
    
    // Project points offset in X, Y, Z directions using the enclosing radius
    // Also include diagonal directions to capture the full sphere extent
    const offsets: Vec3[] = [
      [ref[0] + enclosingRadius, ref[1], ref[2]],
      [ref[0] - enclosingRadius, ref[1], ref[2]],
      [ref[0], ref[1] + enclosingRadius, ref[2]],
      [ref[0], ref[1] - enclosingRadius, ref[2]],
      [ref[0], ref[1], ref[2] + enclosingRadius],
      [ref[0], ref[1], ref[2] - enclosingRadius],
      // Diagonals
      [ref[0] + enclosingRadius * 0.707, ref[1] + enclosingRadius * 0.707, ref[2]],
      [ref[0] + enclosingRadius * 0.707, ref[1] - enclosingRadius * 0.707, ref[2]],
      [ref[0] - enclosingRadius * 0.707, ref[1] + enclosingRadius * 0.707, ref[2]],
      [ref[0] - enclosingRadius * 0.707, ref[1] - enclosingRadius * 0.707, ref[2]],
    ];
    
    let maxDist = 0;
    for (const offset of offsets) {
      const proj = projectMmToCss(mvp, offset, pane);
      if (proj) {
        const dist = Math.hypot(proj[0] - center[0], proj[1] - center[1]);
        maxDist = Math.max(maxDist, dist);
      }
    }
    
    // The maximum distance from center to any offset point = radius in screen pixels
    // Diameter = 2 * radius
    const diameter = 2 * maxDist;
    
    return Math.max(6, diameter);
  }

  private applyAtCurrentEvent(): void {
    const models = this.activeModels();
    if (models.length === 0 || !this.lastEvent) return;
    const pick = this.pickVoxelUnderMouse(this.lastEvent.x, this.lastEvent.y);
    if (!pick) return;
    this.updateBrushCursor(this.lastEvent.x, this.lastEvent.y, pick.mm, true);

    if (this._tool === 'displace') { this.displaceAtPick(pick.mm); return; }

    const forceUnit = this.opts.brush.forcePct / 100;
    if (forceUnit < 0.01) {
      // 0 % force = brush off. Stamp the time so raising the slider doesn't
      // immediately dump a backlog of buffered stamps.
      this.lastStampTimeMs = performance.now();
      return;
    }

    // Force controls the stamp rate: low force → slow stamping (curette),
    // high force → fast (drill). The lateral sweep on the next stamp
    // bridges any mouse motion that happened during the throttle window.
    const stampInterval = STAMP_INTERVAL_AT_MIN_MS
      + forceUnit * (STAMP_INTERVAL_AT_FULL_MS - STAMP_INTERVAL_AT_MIN_MS);
    const now = performance.now();
    if (this.lastStampTimeMs && now - this.lastStampTimeMs < stampInterval) return;

    // Lens-shaped brush: hemisphere of radius `r` on the camera side
    // (back-fills uncarved shoulders) + Gaussian disc of peak depth
    // `peakDepth` into tissue. Floor-clamped so even low force has axial
    // volume.
    const pix = models[0].vol.pixDimsMm;
    const minVoxMm = Math.min(pix[0], pix[1], pix[2]);
    const peakDepth = Math.max(minVoxMm * PEAK_DEPTH_VOXEL_FLOOR, forceUnit * MAX_PEAK_DEPTH_MM);
    const r = this.opts.brush.radiusMm;
    const axis = pick.dirMm;

    // Displaced volumes: hit the tissue the user sees (mapped into base space), the rest as usual.
    const handled = this.session.active
      ? this.session.carveBowl(this.lastStrokeMm, pick.mm, axis, r, peakDepth)
      : null;
    for (const model of models) {
      if (handled?.has(model)) continue;
      if (this.lastStrokeMm) {
        model.applyBowlSweep(this.lastStrokeMm, pick.mm, axis, r, peakDepth);
      } else {
        model.applyBowl(pick.mm, axis, r, peakDepth);
      }
    }

    {
      const { nx, ny, nz } = models[0].vol.dims;
      const pad = Math.max(...pix) * 2;
      this.noteCarved(boxOfBalls(models[0].vol.mm2frac, [nx, ny, nz], this.lastStrokeMm ? [this.lastStrokeMm, pick.mm] : [pick.mm], r + peakDepth + pad));
    }
    this.lastStrokeMm = pick.mm;
    this.lastStampTimeMs = now;
    // Real-time voxel carving: applyBowl already wrote carved voxels to liveImg,
    // so re-uploading the volume texture shows the actual cavity. Throttled to
    // ~30 Hz so large volumes don't stall the GPU; intermediate frames re-render
    // the already-uploaded texture without an upload.
    const nowUpload = this.now();
    if (nowUpload - this.lastVolumeUploadTime >= ResectionController.UPLOAD_INTERVAL_MS) {
      if (this.carveUploadTimer !== null) {
        clearTimeout(this.carveUploadTimer);
        this.carveUploadTimer = null;
      }
      this.flushCarveUpload();
    } else {
      if (this.carveUploadTimer === null) {
        const wait = ResectionController.UPLOAD_INTERVAL_MS - (nowUpload - this.lastVolumeUploadTime);
        this.carveUploadTimer = setTimeout(this.flushCarveUpload, Math.max(0, wait));
      }
      this.nv.drawScene?.();
    }
    this.restoreViewLock();
  }

  /** Displace tool: queue the brush at the surface hit (voxel units); the session pushes once per frame. */
  private displaceAtPick(mm: Vec3): void {
    const m = this.primaryModel();
    if (!m) return;
    const { nx, ny, nz } = m.vol.dims, f = m.vol.mm2frac(mm), p = m.vol.pixDimsMm;
    this.session.sample({
      center: [f[0] * Math.max(1, nx - 1), f[1] * Math.max(1, ny - 1), f[2] * Math.max(1, nz - 1)],
      mode: this._pushMode,
      force: Math.max(0.01, this._displaceForcePct / 100),
      radius: this.opts.brush.radiusMm / Math.cbrt(p[0] * p[1] * p[2]),
    });
  }

  /** A push changed volumes in `box`: upload them, at most ~30 Hz (a full texture upload per volume is costly). */
  private onDisplaced(box: CarveBox): void {
    this.displaceUploadBox = this.displaceUploadBox ? mergeBox(this.displaceUploadBox, box) : box;
    const wait = 33 - (performance.now() - this.lastDisplaceUploadMs);
    if (wait <= 0) this.flushDisplaceUpload();
    else if (!this.displaceUploadTimer) this.displaceUploadTimer = setTimeout(() => this.flushDisplaceUpload(), wait);
  }

  private flushDisplaceUpload(): void {
    if (this.displaceUploadTimer) { clearTimeout(this.displaceUploadTimer); this.displaceUploadTimer = null; }
    const box = this.displaceUploadBox;
    this.displaceUploadBox = null;
    if (!box || !this.session.active) return;
    this.lastDisplaceUploadMs = performance.now();
    this.noteCarved(box);
    this.uploadVolumes(this.session.volumes);
    this.restoreViewLock();
  }

  private clearRedoHistory(): void {
    this.redoOrder = [];
    this.displaceRedo = [];
  }

  private effectiveTissueThreshold(volume: unknown): number {
    const base = this.opts.brush.tissueThreshold;
    try {
      if (cineMod.isCineActive?.(this.nv)) {
        const t = visibleIntensityThreshold(this.nv, volume);
        if (t !== null && Number.isFinite(t)) return Math.max(base, t);
      }
    } catch { /* fallback to base */ }
    return base;
  }

  private pickVoxelUnderMouse(cssX: number, cssY: number) {
    this.refreshActiveVolumeModels();
    if (this.modelsByVolume.size === 0) return null;
    const pane = find3DPane(this.nv);
    if (!pane) return null;
    const mvp = getMvpFor3DPane(this.nv, pane);
    if (!mvp) return null;
    const ray = unprojectMouseToRay(mvp, pane.cssRect, cssX, cssY);
    if (!ray) return null;
    let best: ReturnType<typeof firstHitAlongRay> = null;
    let bestDepth = Number.POSITIVE_INFINITY;
    for (const [volume, model] of this.modelsByVolume.entries()) {
      const pick = firstHitAlongRay(
        model.vol,
        ray.originMm,
        ray.directionMm,
        this.effectiveTissueThreshold(volume),
        this.opts.brush.maxRayLengthMm,
      );
      if (!pick) continue;
      const dx = pick.mm[0] - ray.originMm[0];
      const dy = pick.mm[1] - ray.originMm[1];
      const dz = pick.mm[2] - ray.originMm[2];
      const depth = dx * ray.directionMm[0] + dy * ray.directionMm[1] + dz * ray.directionMm[2];
      if (depth < bestDepth) {
        best = pick;
        bestDepth = depth;
      }
    }
    return best;
  }

  private cssCoords(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private inPane(e: MouseEvent, rect: { left: number; top: number; width: number; height: number }): boolean {
    const { x, y } = this.cssCoords(e);
    return x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height;
  }
}

// Re-export for convenience of consumers that only import the controller.
export type { Vec3 };

/**
 * Project a world-mm point through the NiiVue 3D pane MVP to CSS-pixel
 * coordinates on the canvas. Returns null on a degenerate projection.
 */
function projectMmToCss(
  mvp: Float32Array | Float64Array,
  mm: Vec3,
  pane: { cssRect: { left: number; top: number; width: number; height: number } },
): [number, number] | null {
  const cx = mvp[0] * mm[0] + mvp[4] * mm[1] + mvp[8]  * mm[2] + mvp[12];
  const cy = mvp[1] * mm[0] + mvp[5] * mm[1] + mvp[9]  * mm[2] + mvp[13];
  const cw = mvp[3] * mm[0] + mvp[7] * mm[1] + mvp[11] * mm[2] + mvp[15];
  if (Math.abs(cw) < 1e-9) return null;
  const ndcX = cx / cw, ndcY = cy / cw;
  return [
    (ndcX * 0.5 + 0.5) * pane.cssRect.width + pane.cssRect.left,
    (1 - (ndcY * 0.5 + 0.5)) * pane.cssRect.height + pane.cssRect.top,
  ];
}
