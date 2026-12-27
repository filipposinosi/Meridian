import { isLabelOrMaskPath } from './liveRegistration';

/** Voxel grid of a volume: dims (x, y, z) and row-major vox2ras. */
export interface VolumeGrid {
  dims: number[];
  affine: number[][];
}

export const GRID_TOLERANCE = 1e-3;

/** Raw grid of a loaded NiiVue image (header dims + file affine), or null if unreadable. */
export function gridOf(image: any, affine?: number[][]): VolumeGrid | null {
  const dims = image?.hdr?.dims;
  const aff = affine ?? (typeof image?.getAffine === 'function' ? image.getAffine() : image?.hdr?.affine);
  if (!Array.isArray(dims) && !ArrayBuffer.isView(dims)) return null;
  if (!Array.isArray(aff) || aff.length < 3) return null;
  return { dims: Array.from(dims as ArrayLike<number>).slice(1, 4).map(Number), affine: aff.map((r: number[]) => r.slice(0, 4)) };
}

/** Same voxel grid: identical dims and vox2ras within `tol` (mm / unitless). */
export function gridsMatch(a: VolumeGrid | null, b: VolumeGrid | null, tol = GRID_TOLERANCE): boolean {
  if (!a || !b || a.dims.length !== 3 || b.dims.length !== 3) return false;
  if (a.dims.some((d, i) => d !== b.dims[i])) return false;
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const x = a.affine[r]?.[c];
      const y = b.affine[r]?.[c];
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x - y) > tol) return false;
    }
  }
  return true;
}

/**
 * Native (not under processed/) label/mask volume: these are never live-registered themselves, but may
 * follow a live-registered parent that shares their voxel grid.
 */
export function isFollowableMask(relPath: string): boolean {
  if (/\.(tck|trk|mif)$/i.test(relPath)) return false;
  if (relPath.replace(/\\/g, '/').toLowerCase().includes('processed/')) return false;
  return isLabelOrMaskPath(relPath);
}

export interface MaskLoadDeps<T> {
  /** Download + parse the file at a subject-relative path. */
  loadImage: (path: string) => Promise<T>;
  /** Live-registered (or registering) parent layer sharing the image's grid, or null. */
  findParent: (loaded: T) => string | null;
  /** Old path: ANTs-aligned display path (warp-to-mni), or the input path when no alignment is needed/possible. */
  resolveAligned: (path: string) => Promise<string>;
}

/**
 * Load a native mask raw; keep it raw when it sits on a live-registered parent's grid (the caller then makes it
 * follow the parent's display matrix), else fall back to the aligned display path.
 */
export async function loadMaskFollowingParent<T>(
  relPath: string,
  deps: MaskLoadDeps<T>,
): Promise<{ loaded: T; loadedPath: string; parent: string | null }> {
  const raw = await deps.loadImage(relPath);
  const parent = deps.findParent(raw);
  if (parent) return { loaded: raw, loadedPath: relPath, parent };
  const aligned = await deps.resolveAligned(relPath);
  if (aligned === relPath) return { loaded: raw, loadedPath: relPath, parent: null };
  return { loaded: await deps.loadImage(aligned), loadedPath: aligned, parent: null };
}
