import { maskedVolumeStats, type VolumeStats } from './modality';

type Affine = number[][];

const dimsOf = (v: any): [number, number, number] | null => {
  const d = v?.hdr?.dims;
  if (!d || !(d[1] >= 1) || !(d[2] >= 1) || !(d[3] >= 1)) return null;
  return [d[1], d[2], d[3]];
};

const affineOf = (v: any): Affine | null => {
  const a = v?.hdr?.affine;
  if (!Array.isArray(a) || a.length < 3 || a.slice(0, 3).some((r: unknown) => !Array.isArray(r) || (r as number[]).length < 4)) return null;
  return a;
};

/**
 * True when two volumes share one voxel grid: same dimensions and the same voxel -> mm affine (1e-3 mm). A brain mask
 * gates a layer only then: a mask from another image (a raw T1's SynthStrip mask on a skull-stripped or preprocessed T1)
 * may sit in a different world frame and would cut the brain where they disagree.
 */
export function sameGrid(a: any, b: any): boolean {
  const ad = dimsOf(a), bd = dimsOf(b), aa = affineOf(a), ba = affineOf(b);
  if (!ad || !bd || !aa || !ba) return false;
  return ad.every((x, i) => x === bd[i]) && aa.slice(0, 3).every((r, i) => r.slice(0, 4).every((x, j) => Math.abs(x - ba[i][j]) < 1e-3));
}

/** Inverse of the 3x4 affine's linear part (voxel -> mm), as a 3x3 plus the original translation. */
export function invert(a: Affine): number[][] | null {
  const [m0, m1, m2] = [a[0], a[1], a[2]];
  const det = m0[0] * (m1[1] * m2[2] - m1[2] * m2[1]) - m0[1] * (m1[0] * m2[2] - m1[2] * m2[0]) + m0[2] * (m1[0] * m2[1] - m1[1] * m2[0]);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [
    [(m1[1] * m2[2] - m1[2] * m2[1]) / det, (m0[2] * m2[1] - m0[1] * m2[2]) / det, (m0[1] * m1[2] - m0[2] * m1[1]) / det],
    [(m1[2] * m2[0] - m1[0] * m2[2]) / det, (m0[0] * m2[2] - m0[2] * m2[0]) / det, (m0[2] * m1[0] - m0[0] * m1[2]) / det],
    [(m1[0] * m2[1] - m1[1] * m2[0]) / det, (m0[1] * m2[0] - m0[0] * m2[1]) / det, (m0[0] * m1[1] - m0[1] * m1[0]) / det],
  ];
}

/**
 * One flag per voxel of `v` (its own file order): 1 where the mask is set at that voxel's world position (nearest
 * neighbour, no dilation). Both volumes are mapped through their NIfTI voxel -> mm affines, so the mask may be on another
 * grid. Null when either grid is unknown or the mask covers none of the layer.
 */
export function maskFlagsInLayerGrid(v: any, mask: any): Uint8Array | null {
  const ld = dimsOf(v), md = dimsOf(mask);
  const la = affineOf(v), ma = affineOf(mask);
  const mimg = mask?.img as ArrayLike<number> | undefined;
  if (!ld || !md || !la || !ma || !mimg || mimg.length < md[0] * md[1] * md[2]) return null;
  const inv = invert(ma);
  if (!inv) return null;
  const n = ld[0] * ld[1] * ld[2];
  const out = new Uint8Array(n);
  let any = false;
  const same = ld.every((x, i) => x === md[i]) && la.slice(0, 3).every((r, i) => r.slice(0, 4).every((x, j) => Math.abs(x - ma[i][j]) < 1e-4));
  if (same) {
    for (let i = 0; i < n; i++) if (mimg[i] > 0) { out[i] = 1; any = true; }
    return any ? out : null;
  }
  // mask voxel = inv * (L * [i j k 1] - mT): precompute the per-axis steps as a combined 3x4 matrix.
  const t = [ma[0][3], ma[1][3], ma[2][3]];
  const c = [0, 1, 2].map(r => [0, 1, 2, 3].map(col => {
    let s = 0;
    for (let k = 0; k < 3; k++) s += inv[r][k] * (la[k][col] - (col === 3 ? t[k] : 0));
    return s;
  }));
  const [mx, my, mz] = md;
  for (let k = 0; k < ld[2]; k++) {
    for (let j = 0; j < ld[1]; j++) {
      for (let i = 0; i < ld[0]; i++) {
        const x = Math.round(c[0][0] * i + c[0][1] * j + c[0][2] * k + c[0][3]);
        if (x < 0 || x >= mx) continue;
        const y = Math.round(c[1][0] * i + c[1][1] * j + c[1][2] * k + c[1][3]);
        if (y < 0 || y >= my) continue;
        const z = Math.round(c[2][0] * i + c[2][1] * j + c[2][2] * k + c[2][3]);
        if (z < 0 || z >= mz) continue;
        if (mimg[x + mx * (y + my * z)] > 0) { out[i + ld[0] * (j + ld[1] * k)] = 1; any = true; }
      }
    }
  }
  return any ? out : null;
}

const cache = new WeakMap<object, { mask: object; frame: number; stats: VolumeStats | null }>();

/**
 * Cost: one pass over the layer (plus a nearest-neighbour lookup per voxel when the mask is on another grid, roughly
 * tens of ms for 256^3) on the main thread, once per (volume, mask) at the first resolve after the bind.
 *
 * The volume's histograms over the voxels inside `mask` (exact, no dilation), computed once per (volume, mask) and
 * cached. Null (caller uses the whole volume) when the mask cannot be mapped onto the volume or is empty there.
 */
export function gatedVolumeStats(v: any, mask: any): VolumeStats | null {
  if (!v || !mask || typeof v !== 'object') return null;
  const frame = v.frame4D ?? 0;
  const hit = cache.get(v);
  if (hit && hit.mask === mask && hit.frame === frame) return hit.stats;
  const flags = maskFlagsInLayerGrid(v, mask);
  const stats = flags ? maskedVolumeStats(v, flags) : null;
  const usable = stats && stats.nonZero > 0 ? stats : null;
  cache.set(v, { mask, frame, stats: usable });
  return usable;
}
