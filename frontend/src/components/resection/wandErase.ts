// Wand-erase support: seed picking in the 3D pane + region growing that mirrors
// NiiVue's clickToSegment (wand) semantics, so a structure clicked in 3D grows
// the same intensity-matched tissue that a 2D wand click would select.
//
// NiiVue reference (v0.69.0):
//   - autoIntensity with thresholdPercent p: range [seed*(1-p), seed*(1+p)]
//     (seed == 0 is treated as 0.01). p == 0 means unbounded.
//   - candidates must also lie within maxDistanceMM (Euclidean, mm) of the seed.
//   - clickToSegmentIs2D == false, so the fill is 3D with 6-connectivity
//     (opts.floodFillNeighbors default).
// Intensities are read from the *live* buffer, so already-carved voxels (which
// sit at the resection sentinel, far below any tissue range) never regrow.

import type { Vec3, VolumeRef } from './types';
import { find3DPane, getMvpFor3DPane, type NiivueLike } from './niivueAdapter';
import { firstHitAlongRay, flatIndex, unprojectMouseToRay } from './voxelMath';

export interface WandEraseSeed {
  /** Flat RAS-ordered voxel index of the seed. */
  rasIdx: number;
  /** Seed position in mm (world/RAS). */
  mm: Vec3;
}

/**
 * Ray-pick a seed voxel from a click in the 3D render pane. Returns null when
 * the click is outside the 3D pane, the pane has no MVP, or the ray hits no
 * tissue (threshold 0 = any non-background voxel, matching the brush default).
 */
export function pickWandSeedFrom3D(
  nv: NiivueLike,
  canvas: HTMLCanvasElement,
  cssX: number,
  cssY: number,
  vol: VolumeRef,
): WandEraseSeed | null {
  const pane = find3DPane(nv);
  if (!pane) return null;
  const r = pane.cssRect;
  if (cssX < r.left || cssX > r.left + r.width || cssY < r.top || cssY > r.top + r.height) {
    return null;
  }
  const mvp = getMvpFor3DPane(nv, pane);
  if (!mvp) return null;
  const ray = unprojectMouseToRay(mvp, r, cssX, cssY);
  if (!ray) return null;
  // eslint-disable-next-line no-void
  void canvas;
  const pick = firstHitAlongRay(vol, ray.originMm, ray.directionMm, 0, null);
  if (!pick) return null;
  const [i, j, k] = pick.voxel;
  return {
    rasIdx: flatIndex(i, j, k, vol.dims.nx, vol.dims.ny),
    mm: pick.mm,
  };
}

/** True when a canvas-relative CSS point falls inside the 3D render pane. */
export function isIn3DPane(nv: NiivueLike, cssX: number, cssY: number): boolean {
  const pane = find3DPane(nv);
  if (!pane) return false;
  const r = pane.cssRect;
  return cssX >= r.left && cssX <= r.left + r.width && cssY >= r.top && cssY <= r.top + r.height;
}

/**
 * Grow the wand region from `seedRasIdx` using NiiVue clickToSegment rules.
 * Returns the grown flat RAS-ordered voxel indices (seed first). determinants:
 * intensity band around the seed value, Euclidean max-distance cutoff in mm,
 * and 6-connected flood fill restricted to in-band candidates.
 *
 * Fast path: pooled scratch buffers (no per-click allocation), generation-
 * stamped visited set (no O(n) clear), and an inlined frac→mm affine (no
 * per-voxel closure calls). Cost scales with the grown region, not the volume.
 */
export function growWandRegion(
  vol: VolumeRef,
  seedRasIdx: number,
  tolerancePct: number,
  maxDistMM: number,
): Uint32Array {
  const { dims } = vol;
  const nx = dims.nx, ny = dims.ny, nz = dims.nz;
  const total = nx * ny * nz;
  if (seedRasIdx < 0 || seedRasIdx >= total) return new Uint32Array(0);

  const ras2nat = vol.rasToNativeIndex;
  const live = vol.liveImg as unknown as ArrayLike<number>;
  const seedVal = live[ras2nat[seedRasIdx]] as number;
  const effective = seedVal === 0 ? 0.01 : seedVal;
  let lo = Number.NEGATIVE_INFINITY;
  let hi = Number.POSITIVE_INFINITY;
  if (tolerancePct !== 0) {
    hi = effective * (1 + tolerancePct);
    lo = effective * (1 - tolerancePct);
  }

  const si = seedRasIdx % nx;
  const sj = Math.floor(seedRasIdx / nx) % ny;
  const sk = Math.floor(seedRasIdx / (nx * ny));

  // Inline frac→mm affine: mm(f) = t + ex*fx + ey*fy + ez*fz. Four closure
  // calls per grow instead of one per visited voxel.
  const f2m = vol.frac2mm;
  const t0 = f2m([0, 0, 0]);
  const ux = f2m([1, 0, 0]);
  const uy = f2m([0, 1, 0]);
  const uz = f2m([0, 0, 1]);
  const exx = ux[0] - t0[0], exy = ux[1] - t0[1], exz = ux[2] - t0[2];
  const eyx = uy[0] - t0[0], eyy = uy[1] - t0[1], eyz = uy[2] - t0[2];
  const ezx = uz[0] - t0[0], ezy = uz[1] - t0[1], ezz = uz[2] - t0[2];
  const invX = nx > 1 ? 1 / (nx - 1) : 0;
  const invY = ny > 1 ? 1 / (ny - 1) : 0;
  const invZ = nz > 1 ? 1 / (nz - 1) : 0;
  const seedMx = t0[0] + exx * si * invX + eyx * sj * invY + ezx * sk * invZ;
  const seedMy = t0[1] + exy * si * invX + eyy * sj * invY + ezy * sk * invZ;
  const seedMz = t0[2] + exz * si * invX + eyz * sj * invY + ezz * sk * invZ;
  const maxDist2 = maxDistMM * maxDistMM;

  // Conservative per-axis search box from the max distance and the finest
  // voxel spacing — bounds the BFS when maxDist is small. Correctness never
  // depends on it (candidates still pass the exact distance test).
  const minPix = Math.max(1e-6, Math.min(vol.pixDimsMm[0], vol.pixDimsMm[1], vol.pixDimsMm[2]));
  const hb = Math.ceil(maxDistMM / minPix);
  const i0 = Math.max(0, si - hb), i1 = Math.min(nx - 1, si + hb);
  const j0 = Math.max(0, sj - hb), j1 = Math.min(ny - 1, sj + hb);
  const k0 = Math.max(0, sk - hb), k1 = Math.min(nz - 1, sk + hb);

  const s = getGrowScratch(total);
  const stamp = s.stamp;
  const queue = s.queue;
  const mark = s.mark;
  const nxy = nx * ny;

  // inlined candidate test: intensity band + exact mm distance
  const probe = (rasIdx: number, i: number, j: number, k: number): boolean => {
    const v = live[ras2nat[rasIdx]] as number;
    if (!(v >= lo && v <= hi)) return false;
    const fx = i * invX, fy = j * invY, fz = k * invZ;
    const dx = (t0[0] + exx * fx + eyx * fy + ezx * fz) - seedMx;
    const dy = (t0[1] + exy * fx + eyy * fy + ezy * fz) - seedMy;
    const dz = (t0[2] + exz * fx + eyz * fy + ezz * fz) - seedMz;
    return dx * dx + dy * dy + dz * dz <= maxDist2;
  };

  if (!probe(seedRasIdx, si, sj, sk)) return new Uint32Array(0);

  let qh = 0, qt = 0;
  stamp[seedRasIdx] = mark;
  queue[qt++] = seedRasIdx;
  while (qh < qt) {
    const cur = queue[qh++];
    const ci = cur % nx;
    const cj = Math.floor(cur / nx) % ny;
    const ck = Math.floor(cur / nxy);
    // 6-neighbourhood, clipped to the search box.
    if (ci > i0) {
      const n = cur - 1;
      if (stamp[n] !== mark && probe(n, ci - 1, cj, ck)) { stamp[n] = mark; queue[qt++] = n; }
    }
    if (ci < i1) {
      const n = cur + 1;
      if (stamp[n] !== mark && probe(n, ci + 1, cj, ck)) { stamp[n] = mark; queue[qt++] = n; }
    }
    if (cj > j0) {
      const n = cur - nx;
      if (stamp[n] !== mark && probe(n, ci, cj - 1, ck)) { stamp[n] = mark; queue[qt++] = n; }
    }
    if (cj < j1) {
      const n = cur + nx;
      if (stamp[n] !== mark && probe(n, ci, cj + 1, ck)) { stamp[n] = mark; queue[qt++] = n; }
    }
    if (ck > k0) {
      const n = cur - nxy;
      if (stamp[n] !== mark && probe(n, ci, cj, ck - 1)) { stamp[n] = mark; queue[qt++] = n; }
    }
    if (ck < k1) {
      const n = cur + nxy;
      if (stamp[n] !== mark && probe(n, ci, cj, ck + 1)) { stamp[n] = mark; queue[qt++] = n; }
    }
  }
  // BFS visit order IS the grown set — copy just the filled prefix.
  const out = new Uint32Array(qt);
  out.set(queue.subarray(0, qt));
  return out;
}

// Pooled scratch for region growing: reused across clicks so growing never
// allocates volume-sized buffers. Keyed by grid size; the stamp array carries
// a generation counter so it never needs clearing.
interface GrowScratch {
  total: number;
  stamp: Uint32Array;
  queue: Int32Array;
  mark: number;
}

let growScratch: GrowScratch | null = null;

function getGrowScratch(total: number): GrowScratch {
  if (!growScratch || growScratch.total !== total) {
    growScratch = { total, stamp: new Uint32Array(total), queue: new Int32Array(total), mark: 0 };
  }
  if (growScratch.mark === 0xffffffff) {
    growScratch.stamp.fill(0);
    growScratch.mark = 0;
  }
  growScratch.mark += 1;
  return growScratch;
}

/**
 * Pooled single-scan collect: flat indices where the bitmap equals penValue.
 * No per-click volume-sized allocation (scratch reused across clicks).
 */
let collectScratch: Uint32Array | null = null;

export function collectBitmapIndices(bitmap: Uint8Array, penValue: number): Uint32Array {
  if (!collectScratch || collectScratch.length < bitmap.length) {
    collectScratch = new Uint32Array(bitmap.length);
  }
  const out = collectScratch;
  let n = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (bitmap[i] === penValue) out[n++] = i;
  }
  return out.subarray(0, n).slice();
}
