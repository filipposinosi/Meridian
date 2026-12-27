import { apiUrl } from '../../lib/apiBase';
import type { GlassItem } from './glassPlan';
import { GlassSurfaces, type GlassMeshInput } from './glassSurfaces';

/** Smooth, light meshes for glass: nii2mesh pre-smoothing plus 40 post-smoothing iterations, 20 % reduction. */
export const GLASS_SMOOTH = 40;
export const GLASS_REDUCE = 0.2;
const LABEL_CONCURRENCY = 3;
const BATCH = 8;

export class GlassUnavailableError extends Error {}

const stem = (path: string) => (path.split('/').pop() ?? path).replace(/\.(nii(\.gz)?|mgz)$/i, '');

async function getOk(url: string, signal?: AbortSignal): Promise<Response> {
  const resp = await fetch(url, { signal });
  if (resp.status === 503) throw new GlassUnavailableError('nii2mesh not installed');
  if (!resp.ok) throw new Error(`mesh request failed: ${resp.status}`);
  return resp;
}

export function glassMeshUrl(subject: string, path: string, params: Record<string, string | number>): string {
  const q = new URLSearchParams({ path, smooth: String(GLASS_SMOOTH), reduce: String(GLASS_REDUCE) });
  for (const [k, v] of Object.entries(params)) q.set(k, String(v));
  return apiUrl(`/subjects/${subject}/nifti-mesh?${q}`);
}

/**
 * Fetch and register the glass surfaces of one planned layer. `path` is the backend path of the
 * displayed file. Resolves when every mesh is added (or the signal aborts).
 */
export async function loadGlassItem(
  surfaces: GlassSurfaces, subject: string, item: GlassItem, path: string, signal?: AbortSignal, onlyLabels?: readonly number[],
): Promise<void> {
  if (item.kind === 'iso') {
    const resp = await getOk(item.meshUrl ?? glassMeshUrl(subject, path, { mode: 'iso', iso: item.iso! }), signal);
    const buffer = await resp.arrayBuffer();
    if (signal?.aborted) return;
    // Checked again after parsing (inside add): an aborted run never adds meshes next to a newer run's.
    await surfaces.add({ key: item.key, name: `${stem(path)}.glass.obj`, buffer, rgb: item.color, strength: item.strength }, signal);
    return;
  }
  if (onlyLabels && onlyLabels.length === 0) return;
  const params: Record<string, string | number> = { mode: 'labels' };
  if (onlyLabels && (!item.labels || onlyLabels.length < item.labels.length)) {
    params.labels = onlyLabels.slice().sort((a, b) => a - b).join(',');
  }
  const manifest = await (await getOk(glassMeshUrl(subject, path, params), signal)).json() as
    { labels: { label: number; url: string }[] };
  const queue = [...manifest.labels];
  // Local controller chained to the caller's signal: the first worker failure
  // aborts the sibling workers instead of letting them drain the queue.
  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  if (signal?.aborted) inner.abort(); else signal?.addEventListener('abort', onOuterAbort, { once: true });
  const sig = inner.signal;
  const pending: GlassMeshInput[] = [];
  const flush = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0, pending.length);
    await surfaces.addMany(batch, sig);
  };
  const worker = async () => {
    try {
      for (let next = queue.shift(); next && !sig.aborted; next = queue.shift()) {
        const resp = await fetch(apiUrl(next.url), { signal: sig });
        if (resp.status === 404) continue; // this label has no surface: skip it, keep the rest
        if (resp.status === 503) throw new GlassUnavailableError('nii2mesh not installed');
        if (!resp.ok) throw new Error(`mesh request failed: ${resp.status}`);
        const buffer = await resp.arrayBuffer();
        if (sig.aborted) return;
        pending.push({
          key: item.key, label: next.label, name: `${stem(path)}.L${next.label}.glass.obj`, buffer,
          rgb: item.labelColors?.[next.label] ?? item.color, strength: item.strength,
        });
        if (pending.length >= BATCH) await flush();
      }
    } catch (e) {
      inner.abort();
      throw e;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(LABEL_CONCURRENCY, queue.length) }, worker));
    await flush();
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
  }
}
