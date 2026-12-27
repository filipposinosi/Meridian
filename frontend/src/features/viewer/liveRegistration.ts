import axios from 'axios';
import { API_BASE, apiUrl } from '../../lib/apiBase';

export type RegistrationTransform = 'rigid' | 'affine';
export type RegistrationMetric = 'mi' | 'ncc' | 'ssd';
export type RegistrationStatus = 'native' | 'registering' | 'registered' | 'reference' | 'failed';

/** Row-major 4x4. */
export type Mat4 = number[][];

export interface MetricCurve {
  level: number;
  shrink: number;
  /** [iteration, metric] pairs. */
  points: [number, number][];
}

export interface RegistrationState {
  status: RegistrationStatus;
  transform: RegistrationTransform;
  metric: RegistrationMetric;
  /** 'skullstrip' | 'init' while preparing, else null. */
  stage: string | null;
  level: number;
  levels: number;
  iteration: number;
  curves: MetricCurve[];
  /** Most recent metric value (or the final one after done). */
  lastMetric: number | null;
  /** Latest flat row-major 4x4 matrix reported by the backend. */
  matrix: number[] | null;
  error: string | null;
  /** True once a streamed job ran for this layer in this session (false for fast-path/cached loads). */
  live: boolean;
}

export type LiveRegistrationEvent =
  | { type: 'stage'; stage: string }
  | { type: 'level'; level: number; levels: number; shrink: number }
  | { type: 'iter'; level: number; iteration: number; metric: number; matrix: number[] }
  | { type: 'done'; display_path: string; metric: number; matrix: number[] }
  | { type: 'error'; detail: string }
  | { type: 'cancelled' };

export interface StartLiveRegistrationParams {
  subject: string;
  sourcePath: string;
  sessionId: string;
  /** null/undefined -> backend default (structural preproc). */
  referencePath?: string | null;
  transform?: RegistrationTransform;
  metric?: RegistrationMetric;
}

export interface LiveRegistrationJob {
  kind: 'job';
  jobId: string;
  /** Subscribe to the SSE stream. Returns an unsubscribe function. */
  subscribe: (onEvent: (ev: LiveRegistrationEvent) => void) => () => void;
  /** Stop the optimizer on the server and close the stream. */
  cancel: () => Promise<void>;
}

export interface LiveRegistrationFastPath {
  kind: 'fast';
  displayPath: string;
  /** true: a cached registration; false: already on the reference grid. */
  registered: boolean;
  /** Cached moving->reference matrix (flat row-major 16, RAS mm); null when already on the reference grid. */
  matrix: number[] | null;
}

export type StartLiveRegistrationResult = LiveRegistrationJob | LiveRegistrationFastPath;

export interface LiveRegistrationDeps {
  post?: (url: string, body: unknown) => Promise<{ data: any }>;
  EventSourceCtor?: new (url: string) => EventSource;
}

const TERMINAL: ReadonlySet<string> = new Set(['done', 'error', 'cancelled']);

export const initialRegistrationState = (
  transform: RegistrationTransform = 'affine',
  metric: RegistrationMetric = 'mi',
): RegistrationState => ({
  status: 'native', transform, metric, stage: null, level: 0, levels: 0, iteration: 0,
  curves: [], lastMetric: null, matrix: null, error: null, live: false,
});

const mul4 = (a: Mat4, b: Mat4): Mat4 =>
  a.map((_, i) => b[0].map((__, j) => a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j] + a[i][3] * b[3][j]));

const toMat4 = (flat: readonly number[]): Mat4 => [0, 1, 2, 3].map(r => flat.slice(r * 4, r * 4 + 4));

export const IDENTITY16: readonly number[] = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];

/** a @ b for flat row-major 4x4 matrices; a missing/malformed operand counts as identity. */
export function composeMatrices(a: number[] | null | undefined, b: number[] | null | undefined): number[] {
  const A = a && a.length === 16 ? toMat4(a) : toMat4([...IDENTITY16]);
  const B = b && b.length === 16 ? toMat4(b) : toMat4([...IDENTITY16]);
  return mul4(A, B).flat();
}

/**
 * registered_vox2ras = matrix @ original_vox2ras (matrix: row-major 16, RAS mm).
 * `referenceMatrix` (optional, row-major 16) is the display matrix of a reference
 * layer that has itself been moved; it is composed on the left.
 */
export function applyRegistrationMatrix(
  originalAffine: number[][],
  matrix: readonly number[],
  referenceMatrix?: readonly number[] | null,
): number[][] {
  if (matrix.length !== 16) throw new Error('registration matrix must have 16 entries');
  let m = toMat4(matrix);
  if (referenceMatrix && referenceMatrix.length === 16) m = mul4(toMat4(referenceMatrix), m);
  return mul4(m, originalAffine.map(r => r.slice(0, 4)));
}

/** Pure reducer: fold one SSE event into a layer's state. */
export function reduceRegistrationEvent(state: RegistrationState, ev: LiveRegistrationEvent): RegistrationState {
  switch (ev.type) {
    case 'stage':
      return { ...state, status: 'registering', stage: ev.stage };
    case 'level': {
      const curves = state.curves.some(c => c.level === ev.level)
        ? state.curves
        : [...state.curves, { level: ev.level, shrink: ev.shrink, points: [] }];
      return { ...state, status: 'registering', stage: null, level: ev.level, levels: ev.levels, iteration: 0, curves };
    }
    case 'iter': {
      const exists = state.curves.some(c => c.level === ev.level);
      const base = exists ? state.curves : [...state.curves, { level: ev.level, shrink: 0, points: [] as [number, number][] }];
      const curves = base.map(c => c.level === ev.level ? { ...c, points: [...c.points, [ev.iteration, ev.metric] as [number, number]] } : c);
      return {
        ...state, status: 'registering', stage: null, level: ev.level, iteration: ev.iteration,
        curves, lastMetric: ev.metric, matrix: ev.matrix,
      };
    }
    case 'done':
      return { ...state, status: 'registered', stage: null, lastMetric: ev.metric, matrix: ev.matrix, error: null };
    case 'error':
      return { ...state, status: 'failed', stage: null, error: ev.detail };
    case 'cancelled':
      return { ...state, status: 'native', stage: null };
    default:
      return state;
  }
}

export const isTerminalEvent = (ev: LiveRegistrationEvent): boolean => TERMINAL.has(ev.type);

/**
 * POST the registration request. Returns the fast-path result, or a job handle
 * whose `subscribe` consumes the SSE stream (closing it after a terminal event).
 */
export async function startLiveRegistration(
  params: StartLiveRegistrationParams,
  deps: LiveRegistrationDeps = {},
): Promise<StartLiveRegistrationResult> {
  const post = deps.post ?? ((url: string, body: unknown) => axios.post(url, body));
  const base = `/subjects/${params.subject}/live-registration`;
  const resp = await post(`${API_BASE}${base}`, {
    source_path: params.sourcePath,
    session_id: params.sessionId,
    reference_path: params.referencePath ?? null,
    transform: params.transform ?? 'affine',
    metric: params.metric ?? 'mi',
  });
  const data = resp.data ?? {};
  if (!data.job_id) {
    const m = Array.isArray(data.matrix) && data.matrix.length === 16 ? (data.matrix as number[]).map(Number) : null;
    return { kind: 'fast', displayPath: data.display_path as string, registered: !!data.registered, matrix: m };
  }
  const jobId = String(data.job_id);
  const ESCtor = deps.EventSourceCtor ?? (globalThis as any).EventSource;
  const sources = new Set<EventSource>();
  return {
    kind: 'job',
    jobId,
    subscribe: (onEvent) => {
      const es: EventSource = new ESCtor(apiUrl(`${base}/${jobId}/events`));
      sources.add(es);
      let closed = false;
      const close = () => { if (!closed) { closed = true; es.close(); sources.delete(es); } };
      es.onmessage = (msg: MessageEvent) => {
        let ev: LiveRegistrationEvent;
        try { ev = JSON.parse(msg.data); } catch { return; }
        onEvent(ev);
        if (isTerminalEvent(ev)) close();
      };
      es.onerror = () => {
        // Stream dropped without a terminal event: surface as an error and stop (no auto-retry replay).
        if (closed) return;
        close();
        onEvent({ type: 'error', detail: 'Connection to registration stream lost' });
      };
      return close;
    },
    cancel: async () => {
      sources.forEach(s => s.close());
      sources.clear();
      try { await post(`${API_BASE}${base}/${jobId}/cancel`, {}); } catch { /* job may already be finished */ }
    },
  };
}

const LABEL_TOKENS = ['aseg', 'aparc', 'dseg', 'parcels', 'parcel', 'label', 'atlas', 'seg-'];
// Keep in step with _MASK_NAME_RE / _IMAGE_SUFFIX_RE in backend/app/services/registration.py.
const MASK_NAME = /^(?!.*(?:inpaint|masked)).*(?:lesion|tumou?r|edema|necro|enhancing|(?<![a-z])(?:mask|roi)(?![a-z]))/i;
const IMAGE_SUFFIX = /(?:^|[_-])(?:t1w?|t1c|t1ce|t1gd|t1n|t2w?|t2f|flair|pdw?|swi|dwi|adc|bold|asl|angio|ct|pet)\.(?:nii(?:\.gz)?|mgz)$/i;

/** Binary mask by file name (hand-drawn lesion, ROI, brain mask), never an anatomical image. */
export const isMaskFileName = (name: string): boolean => !IMAGE_SUFFIX.test(name) && MASK_NAME.test(name);

/**
 * Only intensity images are registered live. Tracts/meshes/.mif have no NIfTI affine,
 * anything under processed/ is already in display space, and label/mask volumes must
 * reuse the native T1 transform (old warp-to-mni path), not be MI-registered alone.
 */
export const isLiveRegistrationEligible = (relPath: string): boolean => {
  if (/\.(tck|trk|mif)$/i.test(relPath)) return false;
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('processed/')) return false;
  return !isLabelOrMaskPath(relPath);
};

/** Label (parcellation/segmentation) or binary mask volume, by name. */
export const isLabelOrMaskPath = (relPath: string): boolean => {
  // The file name only: a folder or subject called "tumor01" says nothing about the image.
  const name = relPath.replace(/\\/g, '/').toLowerCase().split('/').pop() ?? '';
  return LABEL_TOKENS.some(t => name.includes(t)) || isMaskFileName(name);
};
