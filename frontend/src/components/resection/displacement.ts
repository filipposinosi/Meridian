// Displacement mode core: a brush that pushes tissue instead of removing it.
// Pure and framework-free; visual only (no analysis ever reads this).
//
// Convention (backward warp): the displayed image is out(x) = orig(x - u(x)),
// u in voxel units over the RAS voxel grid (index = x + nx*(y + ny*z)).
// Content originally at p is therefore shown at x with x - u(x) = p (forwardPoint).

import type { Vec3, VolumeDims } from './types';

/** Inclusive integer voxel bounds; structurally identical to glassCarve's CarveBox. */
export interface DisplacementBox {
  min: [number, number, number];
  max: [number, number, number];
}

export interface PushOptions {
  /** Brush centre, voxel units (float). */
  center: Vec3;
  /** Brush radius in voxels. */
  radius: number;
  /** 0..1 (slider 1-100 % / 100). */
  force: number;
  mode: 'radial' | 'smudge';
  /** Voxel-unit drag delta since the last sample; required for smudge. */
  direction?: Vec3;
}

export interface StrokeDelta {
  /** Full-res voxel box to re-warp. */
  box: DisplacementBox;
  /** Same region in half-res node indices (what before/after cover). */
  cbox: DisplacementBox;
  /** u nodes over `cbox` (x-fastest, 3 floats per voxel) before / after the stroke. */
  before: Float32Array;
  after: Float32Array;
}

export type NumericArray =
  | Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array
  | Int32Array | Uint32Array | Float32Array | Float64Array;

/** Gaussian sigma = radius * SIGMA_FRAC; support cut at radius * CUTOFF. */
const SIGMA_FRAC = 0.5;
const CUTOFF = 1.5;
/** Radial push per sample at force 1, as a fraction of the radius. */
const MAX_STEP_FRAC = 0.25;
/** Row-sum Lipschitz bound of u; < 1 keeps x - u(x) invertible and the fixed point convergent. */
const MAX_JAC = 0.8;
/** u is stored at half resolution, so node-index differences are 2x per-voxel ones. */
const MAX_JAC_NODES = 2 * MAX_JAC;
/** Brushes below this radius (voxels) act as this radius: the node lattice has spacing 2. */
const MIN_RADIUS = 2;
const FWD_MAX_ITERS = 24;
const FWD_EPS = 1e-4;
const SKIP_EPS = 1e-3;

const boxCount = (b: DisplacementBox) =>
  (b.max[0] - b.min[0] + 1) * (b.max[1] - b.min[1] + 1) * (b.max[2] - b.min[2] + 1);

/** Copy `region` between compact x-fastest arrays whose boxes both contain it. */
function copyBox(
  src: Float32Array, sb: DisplacementBox, dst: Float32Array, db: DisplacementBox, region: DisplacementBox,
): void {
  const sw = sb.max[0] - sb.min[0] + 1, sh = sb.max[1] - sb.min[1] + 1;
  const dw = db.max[0] - db.min[0] + 1, dh = db.max[1] - db.min[1] + 1;
  const rowLen = (region.max[0] - region.min[0] + 1) * 3;
  for (let z = region.min[2]; z <= region.max[2]; z++) {
    for (let y = region.min[1]; y <= region.max[1]; y++) {
      const s = 3 * ((region.min[0] - sb.min[0]) + sw * ((y - sb.min[1]) + sh * (z - sb.min[2])));
      const d = 3 * ((region.min[0] - db.min[0]) + dw * ((y - db.min[1]) + dh * (z - db.min[2])));
      dst.set(src.subarray(s, s + rowLen), d);
    }
  }
}

/**
 * Max over voxels of the row-sum norm of the Jacobian of a vec3 field stored
 * x-fastest with the given float strides (central differences, one-sided at edges),
 * sampled every `step` voxels (fine for smooth fields; a wide brush has sigma >> 1).
 */
function maxJacobian(
  d: Float32Array, base: number, sx: number, sy: number, sz: number, bx: number, by: number, bz: number, step: number,
): number {
  let best = 0;
  for (let z = 0; z < bz; z += step) {
    const z0 = Math.max(z - 1, 0), z1 = Math.min(z + 1, bz - 1), dzz = z1 - z0;
    for (let y = 0; y < by; y += step) {
      const y0 = Math.max(y - 1, 0), y1 = Math.min(y + 1, by - 1), dyy = y1 - y0;
      for (let x = 0; x < bx; x += step) {
        const x0 = Math.max(x - 1, 0), x1 = Math.min(x + 1, bx - 1), dxx = x1 - x0;
        const ax0 = base + x0 * sx + y * sy + z * sz, ax1 = base + x1 * sx + y * sy + z * sz;
        const ay0 = base + x * sx + y0 * sy + z * sz, ay1 = base + x * sx + y1 * sy + z * sz;
        const az0 = base + x * sx + y * sy + z0 * sz, az1 = base + x * sx + y * sy + z1 * sz;
        for (let c = 0; c < 3; c++) {
          const s = (dxx ? Math.abs(d[ax1 + c] - d[ax0 + c]) / dxx : 0)
            + (dyy ? Math.abs(d[ay1 + c] - d[ay0 + c]) / dyy : 0)
            + (dzz ? Math.abs(d[az1 + c] - d[az0 + c]) / dzz : 0);
          if (s > best) best = s;
        }
      }
    }
  }
  return best;
}

export class DisplacementField {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  private u: Float32Array | null = null;
  private scratch: Float32Array = new Float32Array(0);
  private s3 = new Float64Array(3);
  private rowBuf = new Float32Array(0);
  /** Half-res node grid dims (node j sits at voxel 2j). */
  private readonly cx: number;
  private readonly cy: number;
  private readonly cz: number;
  private stroke: { box: DisplacementBox; before: Float32Array } | null = null;
  private touched: DisplacementBox | null = null;

  constructor(dims: VolumeDims) {
    this.nx = dims.nx; this.ny = dims.ny; this.nz = dims.nz;
    this.cx = Math.ceil(dims.nx / 2); this.cy = Math.ceil(dims.ny / 2); this.cz = Math.ceil(dims.nz / 2);
  }

  /** True until the first push (no memory held). Stays false after undo-to-zero. */
  get isEmpty(): boolean { return this.u === null; }
  get bytes(): number { return this.u ? this.u.byteLength : 0; }
  /** Voxel box that ever held a nonzero u (grows only; outside it x - u(x) = x, so points are untouched). */
  get bounds(): DisplacementBox | null { return this.touched; }

  private touch(b: DisplacementBox): void {
    const t = this.touched;
    this.touched = t
      ? {
        min: [Math.min(t.min[0], b.min[0]), Math.min(t.min[1], b.min[1]), Math.min(t.min[2], b.min[2])],
        max: [Math.max(t.max[0], b.max[0]), Math.max(t.max[1], b.max[1]), Math.max(t.max[2], b.max[2])],
      }
      : { min: [...b.min], max: [...b.max] };
  }

  private get full(): DisplacementBox {
    return { min: [0, 0, 0], max: [this.nx - 1, this.ny - 1, this.nz - 1] };
  }

  private get cfull(): DisplacementBox {
    return { min: [0, 0, 0], max: [this.cx - 1, this.cy - 1, this.cz - 1] };
  }

  /** Node box -> full-res voxels it can influence (trilinear support, clamped). */
  private toVoxBox(c: DisplacementBox): DisplacementBox {
    return {
      min: [Math.max(0, 2 * c.min[0] - 1), Math.max(0, 2 * c.min[1] - 1), Math.max(0, 2 * c.min[2] - 1)],
      max: [Math.min(this.nx - 1, 2 * c.max[0] + 1), Math.min(this.ny - 1, 2 * c.max[1] + 1), Math.min(this.nz - 1, 2 * c.max[2] + 1)],
    };
  }

  /** Trilinear u at a full-res voxel position (edge-clamped) into this.s3. */
  private sampleU(x: number, y: number, z: number): void {
    const { cx: nx, cy: ny, cz: nz, u, s3 } = this;
    if (!u) { s3[0] = s3[1] = s3[2] = 0; return; }
    x *= 0.5; y *= 0.5; z *= 0.5;
    x = x < 0 ? 0 : x > nx - 1 ? nx - 1 : x;
    y = y < 0 ? 0 : y > ny - 1 ? ny - 1 : y;
    z = z < 0 ? 0 : z > nz - 1 ? nz - 1 : z;
    const x0 = x | 0, y0 = y | 0, z0 = z | 0; // clamped >= 0
    const x1 = x0 + 1 < nx ? x0 + 1 : x0, y1 = y0 + 1 < ny ? y0 + 1 : y0, z1 = z0 + 1 < nz ? z0 + 1 : z0;
    const fx = x - x0, fy = y - y0, fz = z - z0;
    const i000 = 3 * (x0 + nx * (y0 + ny * z0)), i100 = 3 * (x1 + nx * (y0 + ny * z0));
    const i010 = 3 * (x0 + nx * (y1 + ny * z0)), i110 = 3 * (x1 + nx * (y1 + ny * z0));
    const i001 = 3 * (x0 + nx * (y0 + ny * z1)), i101 = 3 * (x1 + nx * (y0 + ny * z1));
    const i011 = 3 * (x0 + nx * (y1 + ny * z1)), i111 = 3 * (x1 + nx * (y1 + ny * z1));
    for (let c = 0; c < 3; c++) {
      const a = u[i000 + c] + (u[i100 + c] - u[i000 + c]) * fx;
      const b = u[i010 + c] + (u[i110 + c] - u[i010 + c]) * fx;
      const d = u[i001 + c] + (u[i101 + c] - u[i001 + c]) * fx;
      const e = u[i011 + c] + (u[i111 + c] - u[i011 + c]) * fx;
      const ab = a + (b - a) * fy, de = d + (e - d) * fy;
      s3[c] = ab + (de - ab) * fz;
    }
  }

  /**
   * Apply one brush sample. Returns the touched full-res box (re-warp this region)
   * or null when nothing changed. Weight is a Gaussian (sigma = radius/2) shifted to
   * reach 0 at radius*1.5. Radial pushes by force*radius*0.25 along a smoothed
   * unit direction (p-c)/sqrt(d^2+sigma^2), regular at the centre; smudge adds
   * force*direction. The field lives on a half-res node lattice (node j at voxel 2j),
   * so radii under 2 voxels act as 2.
   *
   * ponytail: composition is the backward-warp one, new u(x) = delta(x) + u(x - delta(x)),
   * then one [1 2 1]/4 pass per axis in the interior of the node box (the rim is left as
   * composed so it meets the untouched field). If the result's row-sum Jacobian exceeds
   * 0.8 per voxel the update is blended back toward the old field (norm is convex, so the
   * bound holds up to finite-difference error). Ceiling: pushing hard against an
   * already-saturated region simply stops moving it, and we only bound u inside the
   * touched box, not globally.
   */
  push(opts: PushOptions): DisplacementBox | null {
    const { center, force, mode, direction } = opts;
    const radius = Math.max(opts.radius, MIN_RADIUS);
    if (!(force > 0) || !(opts.radius > 0)) return null;
    if (mode === 'smudge' && (!direction || (!direction[0] && !direction[1] && !direction[2]))) return null;
    const { cx, cy, cz } = this;
    const R = radius * CUTOFF;
    const cmax = [cx - 1, cy - 1, cz - 1];
    const box: DisplacementBox = { min: [0, 0, 0], max: [0, 0, 0] };
    for (let a = 0; a < 3; a++) {
      box.min[a] = Math.max(0, Math.floor((center[a] - R) / 2));
      box.max[a] = Math.min(cmax[a], Math.ceil((center[a] + R) / 2));
      if (box.min[a] > box.max[a]) return null;
    }

    if (!this.u) this.u = new Float32Array(3 * cx * cy * cz);
    const u = this.u;
    this.growStroke(box);

    const bx = box.max[0] - box.min[0] + 1, by = box.max[1] - box.min[1] + 1, bz = box.max[2] - box.min[2] + 1;
    const n3 = 3 * bx * by * bz;
    if (this.scratch.length < n3) this.scratch = new Float32Array(n3);
    const nu = this.scratch;
    const sigma = radius * SIGMA_FRAC, inv2s2 = 1 / (2 * sigma * sigma), s2 = sigma * sigma, R2 = R * R;
    const gR = Math.exp(-(R * R) * inv2s2), wNorm = 1 / (1 - gR);
    const amp = force * (mode === 'radial' ? radius * MAX_STEP_FRAC : 1);
    const dir = direction ?? [0, 0, 0];
    const s3 = this.s3;

    let o = 0;
    for (let k = box.min[2]; k <= box.max[2]; k++) {
      const z = 2 * k, dz = z - center[2];
      for (let j = box.min[1]; j <= box.max[1]; j++) {
        const y = 2 * j, dy = y - center[1];
        let gi = 3 * (box.min[0] + cx * (j + cy * k));
        for (let i = box.min[0]; i <= box.max[0]; i++, o += 3, gi += 3) {
          const x = 2 * i, dx = x - center[0];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= R2) { nu[o] = u[gi]; nu[o + 1] = u[gi + 1]; nu[o + 2] = u[gi + 2]; continue; }
          const w = (Math.exp(-d2 * inv2s2) - gR) * wNorm;
          let ex: number, ey: number, ez: number;
          if (mode === 'radial') {
            const m = (w * amp) / Math.sqrt(d2 + s2);
            ex = m * dx; ey = m * dy; ez = m * dz;
          } else {
            const m = w * amp;
            ex = m * dir[0]; ey = m * dir[1]; ez = m * dir[2];
          }
          this.sampleU(x - ex, y - ey, z - ez);
          nu[o] = ex + s3[0]; nu[o + 1] = ey + s3[1]; nu[o + 2] = ez + s3[2];
        }
      }
    }

    this.smoothInterior(nu, bx, by, bz);

    // Invertibility limit: blend back toward the old field if the bound is exceeded.
    const jNew = maxJacobian(nu, 0, 3, 3 * bx, 3 * bx * by, bx, by, bz, 1);
    if (jNew > MAX_JAC_NODES) {
      const jOld = maxJacobian(u, 3 * (box.min[0] + cx * (box.min[1] + cy * box.min[2])), 3, 3 * cx, 3 * cx * cy, bx, by, bz, 1);
      const s = jOld >= MAX_JAC_NODES ? 0 : Math.min(1, (MAX_JAC_NODES - jOld) / (jNew - jOld));
      o = 0;
      for (let k = box.min[2]; k <= box.max[2]; k++) {
        for (let j = box.min[1]; j <= box.max[1]; j++) {
          let gi = 3 * (box.min[0] + cx * (j + cy * k));
          for (let i = 0; i < bx; i++, o += 3, gi += 3) {
            nu[o] = u[gi] + s * (nu[o] - u[gi]);
            nu[o + 1] = u[gi + 1] + s * (nu[o + 1] - u[gi + 1]);
            nu[o + 2] = u[gi + 2] + s * (nu[o + 2] - u[gi + 2]);
          }
        }
      }
    }

    // Commit (rows are contiguous in x).
    o = 0;
    for (let k = box.min[2]; k <= box.max[2]; k++) {
      for (let j = box.min[1]; j <= box.max[1]; j++) {
        u.set(nu.subarray(o, o + 3 * bx), 3 * (box.min[0] + cx * (j + cy * k)));
        o += 3 * bx;
      }
    }
    const vb = this.toVoxBox(box);
    this.touch(vb);
    return vb;
  }

  /** One [1 2 1]/4 pass per axis on interior voxels of a box-local array. */
  private smoothInterior(a: Float32Array, bx: number, by: number, bz: number): void {
    const dims = [bx, by, bz], strides = [3, 3 * bx, 3 * bx * by];
    for (let ax = 0; ax < 3; ax++) {
      const n = dims[ax], st = strides[ax];
      if (n < 3) continue;
      const o1 = (ax + 1) % 3, o2 = (ax + 2) % 3;
      const n1 = dims[o1], n2 = dims[o2];
      // Iterate lines along `ax`; carry prev (pre-smoothing) value so the pass is in place.
      for (let j = 0; j < n2; j++) {
        for (let i = 0; i < n1; i++) {
          const base = i * strides[o1] + j * strides[o2];
          for (let c = 0; c < 3; c++) {
            let prev = a[base + c];
            for (let t = 1; t < n - 1; t++) {
              const idx = base + t * st + c;
              const cur = a[idx];
              a[idx] = 0.25 * prev + 0.5 * cur + 0.25 * a[idx + st];
              prev = cur;
            }
          }
        }
      }
    }
  }

  // ---- stroke / undo -------------------------------------------------------

  beginStroke(): void { this.stroke = null; this.strokeOpen = true; }
  private strokeOpen = false;

  /** Extend the stroke's "before" snapshot to cover `box` (u not yet modified there). */
  private growStroke(box: DisplacementBox): void {
    if (!this.strokeOpen || !this.u) return;
    const cur = this.stroke;
    if (cur && cur.box.min.every((v, a) => box.min[a] >= v) && cur.box.max.every((v, a) => box.max[a] <= v)) return;
    const union: DisplacementBox = cur
      ? {
        min: [Math.min(cur.box.min[0], box.min[0]), Math.min(cur.box.min[1], box.min[1]), Math.min(cur.box.min[2], box.min[2])],
        max: [Math.max(cur.box.max[0], box.max[0]), Math.max(cur.box.max[1], box.max[1]), Math.max(cur.box.max[2], box.max[2])],
      }
      : box;
    const before = new Float32Array(3 * boxCount(union));
    copyBox(this.u, this.cfull, before, union, union);
    if (cur) copyBox(cur.before, cur.box, before, union, cur.box); // earlier pushes already altered u there
    this.stroke = { box: union, before };
  }

  /** Close the stroke; null when nothing was pushed. */
  endStroke(): StrokeDelta | null {
    this.strokeOpen = false;
    const s = this.stroke;
    this.stroke = null;
    if (!s || !this.u) return null;
    const after = new Float32Array(s.before.length);
    copyBox(this.u, this.cfull, after, s.box, s.box);
    return { box: this.toVoxBox(s.box), cbox: s.box, before: s.before, after };
  }

  /** Restore pre-stroke u; returns the box to re-warp. */
  undo(delta: StrokeDelta): DisplacementBox { return this.apply(delta.before, delta); }
  redo(delta: StrokeDelta): DisplacementBox { return this.apply(delta.after, delta); }

  private apply(data: Float32Array, d: StrokeDelta): DisplacementBox {
    if (!this.u) this.u = new Float32Array(3 * this.cx * this.cy * this.cz);
    copyBox(data, d.cbox, this.u, this.cfull, d.cbox);
    this.touch(d.box);
    return d.box;
  }

  /**
   * Drop the whole field. Returns the full-grid box to re-warp, or null if already
   * empty. Stroke deltas recorded earlier are still valid to redo/undo (they hold
   * absolute values), but callers normally clear their history on reset.
   */
  reset(): DisplacementBox | null {
    if (!this.u) return null;
    this.u = null;
    this.stroke = null;
    this.touched = null;
    return this.full;
  }

  // ---- warping -------------------------------------------------------------

  /**
   * out(x) = orig(x - u(x)) for x inside `box` only (clamped to the grid).
   * 'linear' for intensities, 'nearest' for labels/masks. Integer targets are
   * rounded; samples past the grid clamp to the edge. Voxels with |u| < 1e-3 are
   * copied verbatim, so an empty field reproduces `orig` exactly. `perm` (RAS index ->
   * storage index, like VolumeRef.rasToNativeIndex) lets orig/out be in native order.
   */
  warpInto(
    orig: NumericArray, out: NumericArray, box: DisplacementBox,
    opts: { interp: 'linear' | 'nearest'; perm?: ArrayLike<number> },
  ): void {
    const P = opts.perm;
    const { nx, ny, nz, cx, cy, cz, u } = this;
    const x0 = Math.max(0, box.min[0]), x1 = Math.min(nx - 1, box.max[0]);
    const y0 = Math.max(0, box.min[1]), y1 = Math.min(ny - 1, box.max[1]);
    const z0 = Math.max(0, box.min[2]), z1 = Math.min(nz - 1, box.max[2]);
    const round = !(out instanceof Float32Array || out instanceof Float64Array);
    const nearest = opts.interp === 'nearest';
    const mx = nx - 1, my = ny - 1, mz = nz - 1;
    if (!u) {
      for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) {
        const b = nx * (y + ny * z);
        for (let x = x0; x <= x1; x++) { const j = P ? P[b + x] : b + x; out[j] = orig[j]; }
      }
      return;
    }
    let row = this.rowBuf;
    const mLo = 3 * (x0 >> 1), mHi = 3 * Math.min(cx, (x1 >> 1) + 2);
    for (let z = z0; z <= z1; z++) {
      // u at a voxel = mean of the 1/2/4/8 surrounding nodes (voxel coords are exact node halves).
      const zA = z >> 1, zB = (z & 1) && zA + 1 < cz ? zA + 1 : zA;
      for (let y = y0; y <= y1; y++) {
        const yA = y >> 1, yB = (y & 1) && yA + 1 < cy ? yA + 1 : yA;
        // Average the 4 neighbouring node rows once per (y,z); x then needs 1 or 2 nodes.
        const r0 = 3 * cx * (yA + cy * zA), r1 = 3 * cx * (yB + cy * zA), r2 = 3 * cx * (yA + cy * zB), r3 = 3 * cx * (yB + cy * zB);
        if (row.length < 3 * cx) row = this.rowBuf = new Float32Array(3 * cx);
        for (let m = mLo; m < mHi; m++) row[m] = 0.25 * (u[r0 + m] + u[r1 + m] + u[r2 + m] + u[r3 + m]);
        for (let x = x0; x <= x1; x++) {
          const i = x + nx * (y + ny * z);
          const xA = 3 * (x >> 1);
          let ux: number, uy: number, uz: number;
          if (x & 1) {
            const xB = xA + 3 < 3 * cx ? xA + 3 : xA;
            ux = 0.5 * (row[xA] + row[xB]); uy = 0.5 * (row[xA + 1] + row[xB + 1]); uz = 0.5 * (row[xA + 2] + row[xB + 2]);
          } else { ux = row[xA]; uy = row[xA + 1]; uz = row[xA + 2]; }
          // Under 1/1000 voxel is invisible; copying keeps untouched regions exact and cheap.
          if (ux < SKIP_EPS && ux > -SKIP_EPS && uy < SKIP_EPS && uy > -SKIP_EPS && uz < SKIP_EPS && uz > -SKIP_EPS) { const j = P ? P[i] : i; out[j] = orig[j]; continue; }
          let sx = x - ux, sy = y - uy, sz = z - uz;
          sx = sx < 0 ? 0 : sx > mx ? mx : sx;
          sy = sy < 0 ? 0 : sy > my ? my : sy;
          sz = sz < 0 ? 0 : sz > mz ? mz : sz;
          const oi = P ? P[i] : i;
          if (nearest) {
            const k = Math.round(sx) + nx * (Math.round(sy) + ny * Math.round(sz));
            out[oi] = orig[P ? P[k] : k];
            continue;
          }
          const ax = sx | 0, ay = sy | 0, az = sz | 0; // sx >= 0 here
          const bx = ax < mx ? ax + 1 : ax, by = ay < my ? ay + 1 : ay, bz = az < mz ? az + 1 : az;
          const fx = sx - ax, fy = sy - ay, fz = sz - az;
          const r00 = nx * (ay + ny * az), r10 = nx * (by + ny * az), r01 = nx * (ay + ny * bz), r11 = nx * (by + ny * bz);
          const a00 = P ? P[ax + r00] : ax + r00, b00 = P ? P[bx + r00] : bx + r00;
          const a10 = P ? P[ax + r10] : ax + r10, b10 = P ? P[bx + r10] : bx + r10;
          const a01 = P ? P[ax + r01] : ax + r01, b01 = P ? P[bx + r01] : bx + r01;
          const a11 = P ? P[ax + r11] : ax + r11, b11 = P ? P[bx + r11] : bx + r11;
          const c00 = orig[a00] + (orig[b00] - orig[a00]) * fx;
          const c10 = orig[a10] + (orig[b10] - orig[a10]) * fx;
          const c01 = orig[a01] + (orig[b01] - orig[a01]) * fx;
          const c11 = orig[a11] + (orig[b11] - orig[a11]) * fx;
          const e0 = c00 + (c10 - c00) * fy, e1 = c01 + (c11 - c01) * fy;
          const v = e0 + (e1 - e0) * fz;
          out[oi] = round ? Math.round(v) : v;
        }
      }
    }
  }

  /** u at voxel position p written into out (no allocation). */
  displacementInto(p: ArrayLike<number>, out: number[] | Float32Array | Float64Array): void {
    this.sampleU(p[0], p[1], p[2]);
    out[0] = this.s3[0]; out[1] = this.s3[1]; out[2] = this.s3[2];
  }

  /** u at a voxel position (trilinear). Allocates; for tests and one-off queries. */
  displacementAt(p: Vec3): Vec3 {
    this.sampleU(p[0], p[1], p[2]);
    return [this.s3[0], this.s3[1], this.s3[2]];
  }

  /**
   * Where content originally at voxel position `p` is displayed now: solves
   * x - u(x) = p by x <- p + u(x), which converges because |Jacobian| < 0.8.
   * Stops early at 1e-4 voxel (max 24 iterations). Writes into `out`.
   */
  forwardPointInto(p: Vec3 | ArrayLike<number>, out: Float32Array | number[] | Float64Array, outOffset = 0): void {
    let x = p[0], y = p[1], z = p[2];
    if (this.u) {
      const s3 = this.s3;
      for (let it = 0; it < FWD_MAX_ITERS; it++) {
        this.sampleU(x, y, z);
        const nx2 = p[0] + s3[0], ny2 = p[1] + s3[1], nz2 = p[2] + s3[2];
        const delta = Math.abs(nx2 - x) + Math.abs(ny2 - y) + Math.abs(nz2 - z);
        x = nx2; y = ny2; z = nz2;
        if (delta < FWD_EPS) break;
      }
    }
    out[outOffset] = x; out[outOffset + 1] = y; out[outOffset + 2] = z;
  }

  forwardPoint(p: Vec3): Vec3 {
    const o: Vec3 = [0, 0, 0];
    this.forwardPointInto(p, o);
    return o;
  }

  /**
   * In-place batch over voxel-space coordinates: point k lives at
   * xyz[offset + k*stride .. +2]. Callers convert mm <-> voxel around this.
   */
  forwardPoints(xyz: Float32Array, stride = 3, offset = 0): void {
    if (!this.u) return;
    const tmp = [0, 0, 0];
    for (let i = offset; i + 2 < xyz.length; i += stride) {
      tmp[0] = xyz[i]; tmp[1] = xyz[i + 1]; tmp[2] = xyz[i + 2];
      this.forwardPointInto(tmp, xyz, i);
    }
  }
}
