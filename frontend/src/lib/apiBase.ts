import axios, { AxiosError } from 'axios';
import i18n from 'i18next';

/**
 * Single source of truth for the backend API base URL.
 *
 * `API_BASE` always includes the `/api` mount prefix, so every call site
 * writes the path exactly as the backend serves it (`${API}/subjects`, or
 * equivalently `apiUrl('/subjects')`):
 *
 * - Development: the UI is served by Vite (http://127.0.0.1:5173) and the
 *   dev-server proxy forwards `/api` to the backend, so the base is `/api`.
 * - Packaged builds: the UI loads from `file://.../dist/index.html`, where a
 *   relative URL would resolve to `file:///...` and every backend call would
 *   fail. There the backend is always the Electron-spawned uvicorn on
 *   127.0.0.1:<port> (see `electron/main.cjs`; the port arrives as the
 *   `backendPort` query parameter, default 8000), so an absolute base is required.
 *
 * Every backend URL in `src/` must go through `API_BASE` (directly via
 * template strings) or `apiUrl` — never a hard-coded relative path.
 */

/**
 * Per-launch loopback token. The Electron main process mints a random token
 * on every launch and hands it to the backend (`MERIDIAN_LOOPBACK_TOKEN`) and
 * to this renderer (preload `getLoopbackToken`). The backend rejects loopback
 * requests without it, so a foreign web page can never drive the local
 * backend even if it reaches 127.0.0.1:8000. Null outside Electron (plain
 * browser dev against a manually started backend), where the backend runs
 * with token enforcement disabled.
 */
let loopbackToken: string | null = null;

export function setLoopbackToken(token: string | null): void {
  loopbackToken = token && token.length > 0 ? token : null;
}

/** Resolve the token without Electron IPC (tests, SSR). */
export function getLoopbackToken(): string | null {
  return loopbackToken;
}

/**
 * Fetch the per-launch token from the Electron preload bridge. Resolves to
 * null outside Electron. Call once at startup (see `main.tsx`); the axios
 * interceptor and `apiUrl` read the stored value lazily at request time.
 */
export async function initLoopbackToken(): Promise<string | null> {
  try {
    const token = await window.electron?.getLoopbackToken?.();
    setLoopbackToken(typeof token === 'string' ? token : null);
  } catch {
    setLoopbackToken(null);
  }
  return loopbackToken;
}

const DEFAULT_BACKEND_PORT = 8000;

/**
 * Packaged builds: the Electron main process picks a free loopback port per
 * launch and appends it to the file:// URL it loads (`index.html?backendPort=N`).
 * It must be readable synchronously (API_BASE is a module-level constant), so a
 * query parameter is used rather than an async preload call.
 */
function parseBackendPort(search?: string): number {
  const raw = new URLSearchParams(search ?? '').get('backendPort');
  const port = raw ? Number(raw) : NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_BACKEND_PORT;
}

function resolveApiBase(locationProtocol?: string, search?: string): string {
  if (locationProtocol === 'file:') {
    return `http://127.0.0.1:${parseBackendPort(search)}/api`;
  }
  return '/api';
}

const browserProtocol =
  typeof window !== 'undefined' && window.location ? window.location.protocol : undefined;

const browserSearch =
  typeof window !== 'undefined' && window.location ? window.location.search : undefined;

export const API_BASE: string = resolveApiBase(browserProtocol, browserSearch);

/**
 * Prefix a backend path (e.g. `/subjects`) with the API base. Appends the
 * loopback token as a query parameter when one is set, so `fetch`,
 * `EventSource`, and Niivue (which fetch the URL directly) are authorized
 * without any per-call-site token plumbing.
 */
export function apiUrl(path: string): string {
  const base = `${API_BASE}${path}`;
  if (!loopbackToken) {
    return base;
  }
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}token=${encodeURIComponent(loopbackToken)}`;
}

// Authorize every axios request centrally: the interceptor reads the stored
// token lazily, so calls made before `initLoopbackToken` resolves simply
// carry no token (backend enforces only when it was given one). Skips URLs
// that already carry the token via `apiUrl` to avoid doubling the parameter.
// Only attach token to relative URLs or API_BASE calls, not to arbitrary
// external absolute URLs.
/**
 * Token goes only to relative URLs and the app's own API base. Other loopback
 * origins (another local service on a different port) must never receive it.
 */
export function shouldAttachToken(url: string): boolean {
  return (url.startsWith('/') && !url.startsWith('//')) || url.startsWith(API_BASE);
}

axios.interceptors.request.use((config) => {
  if (!loopbackToken) {
    return config;
  }
  const url = config.url ?? '';
  if (url.includes('token=')) {
    return config;
  }
  if (!shouldAttachToken(url)) {
    return config;
  }
  config.params = { ...(config.params as Record<string, unknown> | undefined), token: loopbackToken };
  return config;
});

/**
 * Default timeout for ordinary JSON calls. Long-running work opts out by
 * passing `timeout: 0` on the request (axios native), and is skipped
 * automatically for blob/arraybuffer/stream downloads, FormData uploads and
 * the path patterns below, which run synchronous backend jobs (ANTs, exports).
 * EventSource streams do not go through axios and are never affected.
 */
export const DEFAULT_API_TIMEOUT_MS = 60_000;
const LONG_RUNNING_PATH = /\/(register-file|upload|export|download|convert|install|import|connectivity\/(matrix|measures))\b/;

// Status polls of an export job (`/export-scene/jobs/{id}`) are short requests
// that must keep the normal timeout; only the job creation and the
// `/download` stream are long-running.
const STATUS_POLL_PATH = /\/export-scene\/jobs\/[^/?#]+\/?(\?|#|$)/;

export function isLongRunningUrl(url: string): boolean {
  return LONG_RUNNING_PATH.test(url) && !STATUS_POLL_PATH.test(url);
}

axios.defaults.timeout = DEFAULT_API_TIMEOUT_MS;

axios.interceptors.request.use((config) => {
  if (config.timeout !== DEFAULT_API_TIMEOUT_MS) {
    return config;
  }
  const streaming =
    config.responseType === 'blob' || config.responseType === 'arraybuffer' || config.responseType === 'stream';
  const upload = typeof FormData !== 'undefined' && config.data instanceof FormData;
  if (streaming || upload || isLongRunningUrl(config.url ?? '')) {
    config.timeout = 0;
  }
  return config;
});

export type ApiErrorKind = 'network' | 'timeout' | 'http' | 'cancelled' | 'unknown';

export interface NormalizedApiError {
  kind: ApiErrorKind;
  status?: number;
  /** Localized, user-facing message. */
  message: string;
  /** Raw backend `detail` when present (may be technical). */
  detail?: string;
}

/** Window event fired when a request fails without reaching the backend. */
export const BACKEND_UNREACHABLE_EVENT = 'meridian:backend-unreachable';

function translate(key: string, fallback: string): string {
  try {
    const out = i18n.t(key);
    return typeof out === 'string' && out && out !== key ? out : fallback;
  } catch {
    return fallback;
  }
}

/** Classify any thrown value into a consistent, localized error shape. */
export function normalizeApiError(error: unknown): NormalizedApiError {
  if (axios.isCancel(error)) {
    return { kind: 'cancelled', message: translate('api.cancelled', 'Request cancelled.') };
  }
  if (axios.isAxiosError(error)) {
    const err = error as AxiosError<any>;
    if (err.response) {
      const data = err.response.data;
      const raw = typeof data?.detail === 'string' ? data.detail : typeof data?.message === 'string' ? data.message : undefined;
      return {
        kind: 'http',
        status: err.response.status,
        detail: raw,
        message: raw || translate('api.serverError', 'The server could not complete the request.'),
      };
    }
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
      return { kind: 'timeout', message: translate('api.timeout', 'The backend took too long to respond. Try again.') };
    }
    return { kind: 'network', message: translate('api.network', 'Cannot reach the backend. Check that it is running.') };
  }
  return {
    kind: 'unknown',
    message: error instanceof Error && error.message ? error.message : translate('api.unknown', 'Something went wrong.'),
  };
}

/** Convenience: the user-facing message for any thrown value. */
export function getApiErrorMessage(error: unknown): string {
  return normalizeApiError(error).message;
}

// Attach the normalized shape as `error.apiError` without altering the
// original AxiosError, so existing `error.response?.data?.detail` readers
// keep working.
axios.interceptors.response.use(
  (response) => response,
  (error) => {
    const normalized = normalizeApiError(error);
    if (error && typeof error === 'object') {
      (error as { apiError?: NormalizedApiError }).apiError = normalized;
    }
    if (normalized.kind === 'network' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(BACKEND_UNREACHABLE_EVENT));
    }
    return Promise.reject(error);
  },
);

// Exported for unit tests (node --test with type stripping).
export { resolveApiBase };
