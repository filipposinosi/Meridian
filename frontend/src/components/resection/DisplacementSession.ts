// Visual-only tissue displacement for resection mode.
//
// Truth stays undisplaced: `VolumeResectionModel.mask` and its history live in BASE space (the original
// tissue). What NiiVue shows is warp(base) written into `v.img`; meshes (tracts, glass, skin) are moved
// from snapshots of their original points. Nothing here is ever saved or sent to the backend.

import { DisplacementField, type DisplacementBox, type NumericArray, type StrokeDelta } from './displacement';
import type { VolumeResectionModel } from './VolumeResectionModel';
import type { ResectionMode, Vec3, VolumeRef } from './types';
import { allocLike, forEachVoxelInBowl } from './voxelMath';

export type PushMode = 'radial' | 'smudge';

export interface SessionHooks {
  nv: any;
  /** Live volume -> model entries; the first is the primary (defines the field's grid). */
  models: () => Iterable<[any, VolumeResectionModel]>;
  mode: () => ResectionMode;
  /** Volumes changed inside `box` (primary grid): upload them. */
  onWarped: (box: DisplacementBox) => void;
  /** Layers that must warp with 'nearest' (labels, masks). */
  isNearest?: (nvVolume: any) => boolean;
}

interface VolState {
  v: any;
  model: VolumeResectionModel;
  /** Undisplaced tissue (original + resection mask) in the volume's native order. */
  base: NumericArray;
  perm: Uint32Array | undefined;
  nearest: boolean;
  /** A voxel the last warp changed, to notice NiiVue rewriting `v.img`. */
  canary: { nat: number; val: number } | null;
}

interface MeshState { pts: Float32Array; orig: Float32Array; version: number; applied: boolean }

interface Sample { center: Vec3; mode: PushMode; force: number; radius: number }

/** Voxels of the displayed brush region, with a membership grid over their bounding box. */
export interface DisplaySet { idx: number[]; box: DisplacementBox; member: Uint8Array }

/** A mid-stroke mesh update is skipped past this many displaced points (the stroke end does it). */
const LIVE_MESH_POINTS = 150_000;
const MESH_INTERVAL_MS = 200;

const raf = (fn: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : (setTimeout(fn, 16) as unknown as number);
const cancelRaf = (id: number) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id));

const identityCache = new WeakMap<Uint32Array, boolean>();
function isIdentity(p: Uint32Array): boolean {
  let r = identityCache.get(p);
  if (r === undefined) {
    r = true;
    for (let i = 0; i < p.length; i++) if (p[i] !== i) { r = false; break; }
    identityCache.set(p, r);
  }
  return r;
}

export function sameGrid(a: VolumeRef, b: VolumeRef): boolean {
  if (a.dims.nx !== b.dims.nx || a.dims.ny !== b.dims.ny || a.dims.nz !== b.dims.nz) return false;
  const tol = 1e-3 * Math.max(...a.pixDimsMm);
  for (const f of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1]] as Vec3[]) {
    const p = a.frac2mm(f), q = b.frac2mm(f);
    if (Math.abs(p[0] - q[0]) > tol || Math.abs(p[1] - q[1]) > tol || Math.abs(p[2] - q[2]) > tol) return false;
  }
  return true;
}

/** Original tissue with the resection mask (and feathered edges) applied, native order. In mark-only mode nothing is carved. */
export function computeBase(m: VolumeResectionModel, mode: ResectionMode, out?: NumericArray): NumericArray {
  const v = m.vol;
  const orig = v.originalImg as unknown as NumericArray;
  const base = out ?? (allocLike(v.originalImg, orig.length) as unknown as NumericArray);
  base.set(orig as never);
  if (mode === 'derivedVolume') {
    const ras2nat = v.rasToNativeIndex, mask = m.mask;
    for (let r = 0; r < mask.length; r++) if (mask[r]) base[ras2nat[r]] = v.backgroundValue;
    for (const [r, value] of m.edgeWrites) if (!mask[r]) base[ras2nat[r]] = value;
  }
  return base;
}

/** Affine maps between a volume's voxel coordinates (0..n-1) and mm, row-major 3x4: out = M * [in, 1]. */
export function voxelAffines(vol: VolumeRef): { m2v: Float64Array; v2m: Float64Array } {
  const m2v = new Float64Array(12), v2m = new Float64Array(12);
  const { nx, ny, nz } = vol.dims, n = [nx - 1, ny - 1, nz - 1].map((v) => Math.max(1, v));
  const t = vol.frac2mm([0, 0, 0]), f0 = vol.mm2frac([0, 0, 0]);
  for (let a = 0; a < 3; a++) {
    const e: Vec3 = [0, 0, 0]; e[a] = 1;
    const c = vol.frac2mm(e);
    for (let r = 0; r < 3; r++) v2m[4 * r + a] = (c[r] - t[r]) / n[a];
    const m: Vec3 = [0, 0, 0]; m[a] = 1;
    const g = vol.mm2frac(m);
    for (let r = 0; r < 3; r++) m2v[4 * r + a] = (g[r] - f0[r]) * n[r];
  }
  for (let r = 0; r < 3; r++) { v2m[4 * r + 3] = t[r]; m2v[4 * r + 3] = f0[r] * n[r]; }
  return { m2v, v2m };
}

export class DisplacementSession {
  private field: DisplacementField | null = null;
  private primary: VolumeResectionModel | null = null;
  private states = new Map<VolumeResectionModel, VolState>();
  private meshes = new Map<any, MeshState>();
  /** Displayed (warped) primary mask: what the glass carve and the mark-only overlay must show. */
  private dmask: Uint8Array | null = null;
  private version = 0;
  private pending: Sample | null = null;
  private frame = 0;
  private lastCenter: Vec3 | null = null;
  private strokeOpen = false;
  private lastMeshMs = 0;
  private affineFor: VolumeRef | null = null;
  private m2v: Float64Array = new Float64Array(12);
  private v2m: Float64Array = new Float64Array(12);

  constructor(private readonly h: SessionHooks) {}

  /** True while a nonzero displacement is shown. */
  get active(): boolean { return !!this.field && !this.field.isEmpty; }
  has(model: VolumeResectionModel): boolean { return this.active && this.states.has(model); }
  /** Same-grid volumes (their live `v.img` follows the warp). */
  get volumes(): any[] { return this.active ? [...this.states.values()].map((s) => s.v) : []; }

  displayedMask(model: VolumeResectionModel): Uint8Array | null {
    return this.active && model === this.primary ? this.dmask : null;
  }

  /** Undisplaced copy of a displaced model's image (for any export), or null when it is not displaced. */
  snapshotBase(model: VolumeResectionModel): ArrayBufferView | null {
    const s = this.active ? this.states.get(model) : undefined;
    return s ? (s.base.slice() as unknown as ArrayBufferView) : null;
  }

  // ---- setup ---------------------------------------------------------------

  /**
   * Align field and per-volume states with the current models; false when there is nothing to displace.
   * `fresh` rebases while nothing is displaced yet: carves made meanwhile are not in an old base.
   */
  private prepare(fresh = false): boolean {
    if (fresh && !this.active) this.states.clear();
    const entries = [...this.h.models()];
    if (entries.length === 0) return false;
    const primary = entries[0][1];
    if (this.primary && this.primary !== primary) this.reset();
    this.primary = primary;
    const d = primary.vol.dims;
    if (!this.field) {
      this.field = new DisplacementField(d);
      this.dmask = null;
    }
    const live = new Set<VolumeResectionModel>();
    for (const [v, m] of entries) {
      live.add(m);
      if (this.states.has(m) || !sameGrid(primary.vol, m.vol)) continue;
      const base = computeBase(m, this.h.mode());
      const perm = isIdentity(m.vol.rasToNativeIndex) ? undefined : m.vol.rasToNativeIndex;
      const st: VolState = { v, model: m, base, perm, nearest: this.h.isNearest?.(v) ?? false, canary: null };
      this.states.set(m, st);
      if (this.active) this.warpState(st, this.full());
    }
    for (const m of [...this.states.keys()]) if (!live.has(m)) this.states.delete(m);
    if (!this.dmask) this.dmask = primary.mask.slice();
    return true;
  }

  private full(): DisplacementBox {
    const d = this.primary!.vol.dims;
    return { min: [0, 0, 0], max: [d.nx - 1, d.ny - 1, d.nz - 1] };
  }

  // ---- pushing -------------------------------------------------------------

  beginStroke(): void {
    if (!this.prepare(true)) return;
    this.field!.beginStroke();
    this.strokeOpen = true;
    this.lastCenter = null;
    this.lastMeshMs = 0;
  }

  /** Queue a brush sample; at most one push + warp runs per animation frame. */
  sample(s: Sample): void {
    if (!this.strokeOpen) return;
    this.pending = s;
    if (!this.frame) this.frame = raf(() => { this.frame = 0; this.flush(); });
  }

  /** Run the queued sample now. Smudge direction = hit-point travel since the previous push (covers skipped samples). */
  flush(): void {
    const s = this.pending;
    this.pending = null;
    if (!s || !this.field) return;
    const prev = this.lastCenter;
    this.lastCenter = s.center;
    let direction: Vec3 | undefined;
    if (s.mode === 'smudge') {
      if (!prev) return;
      direction = [s.center[0] - prev[0], s.center[1] - prev[1], s.center[2] - prev[2]];
      const len = Math.hypot(...direction);
      if (len > s.radius) for (let a = 0; a < 3; a++) direction[a] *= s.radius / len; // a jump must not fling tissue
    }
    const box = this.field.push({ center: s.center, radius: s.radius, force: s.force, mode: s.mode, direction });
    if (!box) return;
    this.version++;
    this.rewarp(box);
    this.h.onWarped(box);
    const now = performance.now();
    if (now - this.lastMeshMs >= MESH_INTERVAL_MS) { this.lastMeshMs = now; this.moveMeshes(false); }
  }

  /** Close the stroke (flushing the queued sample) and bring meshes fully up to date. */
  endStroke(): StrokeDelta | null {
    if (this.frame) { cancelRaf(this.frame); this.frame = 0; }
    this.flush();
    this.strokeOpen = false;
    const delta = this.field?.endStroke() ?? null;
    this.moveMeshes(true);
    return delta;
  }

  undo(d: StrokeDelta): DisplacementBox | null { return this.replay(() => this.field!.undo(d)); }
  redo(d: StrokeDelta): DisplacementBox | null { return this.replay(() => this.field!.redo(d)); }

  private replay(apply: () => DisplacementBox): DisplacementBox | null {
    if (!this.prepare()) return null;
    const box = apply();
    this.version++;
    this.rewarp(box);
    this.moveMeshes(true);
    return box;
  }

  /** The displaced background was replaced by another volume: drop the (now meaningless) displacement. True if dropped. */
  dropIfOrphaned(): boolean {
    if (!this.active || !this.primary) return false;
    for (const [, m] of this.h.models()) if (m === this.primary) return false;
    this.reset();
    return true;
  }

  /** Show the carved base in every displaced volume again, restore meshes, forget the field. Returns true if anything was displaced. */
  reset(): boolean {
    if (this.frame) { cancelRaf(this.frame); this.frame = 0; }
    this.pending = null;
    this.strokeOpen = false;
    const was = this.active;
    for (const s of this.states.values()) (s.model.vol.liveImg as unknown as NumericArray).set(s.base as never);
    this.states.clear();
    this.field?.reset();
    this.field = null;
    this.primary = null;
    this.dmask = null;
    this.restoreMeshes();
    return was;
  }

  // ---- volumes -------------------------------------------------------------

  /** displayed = warp(base) inside `box`, plus the displayed mask. */
  rewarp(box: DisplacementBox): void {
    const f = this.field;
    if (!f) return;
    for (const s of this.states.values()) this.warpState(s, box);
    if (this.dmask && this.primary) f.warpInto(this.primary.mask, this.dmask, box, { interp: 'nearest' });
  }

  private warpState(s: VolState, box: DisplacementBox): void {
    const live = s.model.vol.liveImg as unknown as NumericArray;
    this.field!.warpInto(s.base, live, box, { interp: s.nearest ? 'nearest' : 'linear', perm: s.perm });
    // Remember a voxel the warp moved so a foreign rewrite of v.img is noticed cheaply.
    const { nx, ny } = s.model.vol.dims, P = s.perm;
    if (s.canary && live[s.canary.nat] === s.canary.val && s.base[s.canary.nat] !== s.canary.val) return;
    s.canary = null;
    for (let z = box.min[2]; z <= box.max[2] && !s.canary; z++) for (let y = box.min[1]; y <= box.max[1] && !s.canary; y++) {
      for (let x = box.min[0]; x <= box.max[0]; x++) {
        const i = x + nx * (y + ny * z), nat = P ? P[i] : i;
        if (live[nat] !== s.base[nat]) { s.canary = { nat, val: live[nat] }; break; }
      }
    }
  }

  /** Rebuild every base from model state (undo/redo/reset/mode flip of the carve) and warp it all. */
  rebuild(): void {
    if (!this.prepare()) return;
    for (const s of this.states.values()) computeBase(s.model, this.h.mode(), s.base);
    this.rewarp(this.full());
  }

  /** NiiVue replaced or reverted a displaced image: rebase and rewarp. Does not upload (callers do). */
  repair(): boolean {
    if (!this.active) return false;
    let bad = false;
    for (const s of this.states.values()) {
      const img = s.v.img;
      if (img && img !== s.model.vol.liveImg) { s.model.vol.liveImg = img; bad = true; }
      else if (s.canary && !Object.is((img as ArrayLike<number>)[s.canary.nat], s.canary.val)) bad = true;
    }
    if (bad) this.rebuild();
    return bad;
  }

  // ---- carving the displayed tissue ---------------------------------------

  private setOf(idx: number[], dims: VolumeRef['dims']): DisplaySet {
    const { nx, ny } = dims;
    const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-1, -1, -1];
    for (const r of idx) {
      const i = r % nx, j = Math.floor(r / nx) % ny, k = Math.floor(r / (nx * ny));
      if (i < min[0]) min[0] = i; if (i > max[0]) max[0] = i;
      if (j < min[1]) min[1] = j; if (j > max[1]) max[1] = j;
      if (k < min[2]) min[2] = k; if (k > max[2]) max[2] = k;
    }
    const w = max[0] - min[0] + 1, h = max[1] - min[1] + 1;
    const member = new Uint8Array(Math.max(0, w * h * (max[2] - min[2] + 1)));
    const uniq: number[] = [];
    for (const r of idx) {
      const i = r % nx, j = Math.floor(r / nx) % ny, k = Math.floor(r / (nx * ny));
      const m = (i - min[0]) + w * ((j - min[1]) + h * (k - min[2]));
      if (!member[m]) { member[m] = 1; uniq.push(r); }
    }
    return { idx: uniq, box: { min, max }, member };
  }

  /** The displayed voxels of a resection bowl swept from `from` to `to` (same geometry and spacing as the carve). */
  bowlSet(from: Vec3 | null, to: Vec3, axis: Vec3, r: number, peak: number): DisplaySet | null {
    if (!this.prepare()) return null;
    const vol = this.primary!.vol;
    const { nx, ny } = vol.dims;
    const idx: number[] = [];
    const stamp = (c: Vec3) => forEachVoxelInBowl(vol, c, axis, r, peak, (i, j, k) => { idx.push(i + nx * (j + ny * k)); });
    const dist = from ? Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) : 0;
    if (!from || dist < 1e-6) stamp(to);
    else {
      const n = Math.max(1, Math.ceil(dist / Math.max(0.25, r * 0.3)));
      for (let s = 1; s <= n; s++) {
        const t = s / n;
        stamp([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]);
      }
    }
    return idx.length ? this.setOf(idx, vol.dims) : null;
  }

  indexSet(displayIdx: ArrayLike<number>): DisplaySet | null {
    if (!this.prepare() || displayIdx.length === 0) return null;
    return this.setOf(Array.from(displayIdx), this.primary!.vol.dims);
  }

  /**
   * The base voxels that show up inside `set`: the carve hits the tissue the user sees. A stretched region has more
   * display voxels than base ones (backward map x - u(x) covers it), a squeezed one the reverse (forward map of each
   * base voxel covers it); the union leaves no holes either way.
   */
  toBase(set: DisplaySet): Uint32Array {
    const f = this.field!, { nx, ny, nz } = this.primary!.vol.dims;
    const mask = this.primary!.mask;
    const dims = [nx, ny, nz];
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    const p = [0, 0, 0], u = [0, 0, 0];
    for (const r of set.idx) {
      p[0] = r % nx; p[1] = Math.floor(r / nx) % ny; p[2] = Math.floor(r / (nx * ny));
      f.displacementInto(p, u);
      for (let a = 0; a < 3; a++) { const b = p[a] - u[a]; if (b < lo[a]) lo[a] = b; if (b > hi[a]) hi[a] = b; }
    }
    const bmin = lo.map((v, a) => Math.max(0, Math.floor(v) - 1)), bmax = hi.map((v, a) => Math.min(dims[a] - 1, Math.ceil(v) + 1));
    const bw = bmax[0] - bmin[0] + 1, bh = bmax[1] - bmin[1] + 1;
    const hit = new Uint8Array(bw * bh * (bmax[2] - bmin[2] + 1));
    const slot = (x: number, y: number, z: number) => (x - bmin[0]) + bw * ((y - bmin[1]) + bh * (z - bmin[2]));
    const inBase = (x: number, y: number, z: number) =>
      x >= bmin[0] && x <= bmax[0] && y >= bmin[1] && y <= bmax[1] && z >= bmin[2] && z <= bmax[2];
    for (const r of set.idx) {
      p[0] = r % nx; p[1] = Math.floor(r / nx) % ny; p[2] = Math.floor(r / (nx * ny));
      f.displacementInto(p, u);
      const x = Math.round(p[0] - u[0]), y = Math.round(p[1] - u[1]), z = Math.round(p[2] - u[2]);
      if (inBase(x, y, z)) hit[slot(x, y, z)] = 1;
    }
    const { min, max } = set.box, w = max[0] - min[0] + 1, h = max[1] - min[1] + 1;
    const q = [0, 0, 0], d = [0, 0, 0];
    const out: number[] = [];
    for (let z = bmin[2]; z <= bmax[2]; z++) for (let y = bmin[1]; y <= bmax[1]; y++) for (let x = bmin[0]; x <= bmax[0]; x++) {
      const r = x + nx * (y + ny * z);
      if (mask[r]) continue;
      if (!hit[slot(x, y, z)]) {
        q[0] = x; q[1] = y; q[2] = z;
        f.forwardPointInto(q, d);
        const i = Math.round(d[0]), j = Math.round(d[1]), k = Math.round(d[2]);
        if (i < min[0] || i > max[0] || j < min[1] || j > max[1] || k < min[2] || k > max[2]) continue;
        if (!set.member[(i - min[0]) + w * ((j - min[1]) + h * (k - min[2]))]) continue;
      }
      out.push(r);
    }
    return Uint32Array.from(out);
  }

  /** Carve base voxels into one model's mask/history in base space (its stroke must be open). Returns voxels flipped. */
  applyBase(model: VolumeResectionModel, baseIdx: Uint32Array): number {
    const s = this.states.get(model);
    if (!s) return model.applyIndices(baseIdx);
    const vol = model.vol, live = vol.liveImg;
    vol.liveImg = s.base as unknown as ArrayBufferView; // its recorded originals and sentinel writes belong to base, not to the warped copy
    try { return model.applyIndices(baseIdx); } finally { vol.liveImg = live; }
  }

  /** Carve a swept bowl of displayed tissue into every displaced model; returns the models handled. */
  carveBowl(from: Vec3 | null, to: Vec3, axis: Vec3, r: number, peak: number): Set<VolumeResectionModel> {
    const done = new Set<VolumeResectionModel>();
    const set = this.bowlSet(from, to, axis, r, peak);
    if (!set) return done;
    const base = this.toBase(set);
    for (const m of this.states.keys()) { this.applyBase(m, base); done.add(m); }
    this.rewarp(this.pad(set.box));
    return done;
  }

  pad(b: DisplacementBox): DisplacementBox {
    const d = this.primary!.vol.dims;
    return {
      min: [Math.max(0, b.min[0] - 1), Math.max(0, b.min[1] - 1), Math.max(0, b.min[2] - 1)],
      max: [Math.min(d.nx - 1, b.max[0] + 1), Math.min(d.ny - 1, b.max[1] + 1), Math.min(d.nz - 1, b.max[2] + 1)],
    };
  }

  // ---- meshes --------------------------------------------------------------

  private affine(): void {
    const vol = this.primary!.vol;
    if (this.affineFor === vol) return;
    this.affineFor = vol;
    const { m2v, v2m } = voxelAffines(vol);
    this.m2v = m2v;
    this.v2m = v2m;
  }

  /**
   * Move every mesh point by the forward map of its ORIGINAL position. Points outside the field's bounding box
   * are the original. `final` false (mid-stroke) skips meshes with many displaced points; the stroke end does them.
   */
  moveMeshes(final: boolean): void {
    const f = this.field, nv = this.h.nv;
    if (!f || !this.primary) return;
    const list: any[] = Array.isArray(nv?.meshes) ? nv.meshes : [];
    const changed: any[] = [];
    for (const mesh of list) {
      const pts = mesh?.pts;
      if (!(pts instanceof Float32Array)) continue;
      let st = this.meshes.get(mesh);
      // A new array identity means someone else rebuilt the mesh (tract editor, reload): its points are the new originals.
      if (!st || st.pts !== pts) { st = { pts, orig: pts.slice(), version: -1, applied: false }; this.meshes.set(mesh, st); }
      if (st.version === this.version) continue;
      const wrote = this.displaceMesh(st, final);
      if (wrote === null) continue;
      st.version = this.version;
      if (wrote || st.applied) changed.push(mesh);
      st.applied = wrote;
    }
    this.forgetGone(list);
    this.refreshMeshes(changed);
  }

  /** Meshes added or rebuilt while displaced (glass surfaces loading late, tract reload) join the warp. */
  watchMeshes(): void {
    if (!this.active || this.strokeOpen) return;
    const list: any[] = Array.isArray(this.h.nv?.meshes) ? this.h.nv.meshes : [];
    for (const mesh of list) {
      const st = this.meshes.get(mesh);
      if ((mesh?.pts instanceof Float32Array) && (!st || st.pts !== mesh.pts || st.version !== this.version)) { this.moveMeshes(true); return; }
    }
  }

  /** @returns whether any point moved, or null when skipped as too heavy for a live update */
  private displaceMesh(st: MeshState, final: boolean): boolean | null {
    const b = this.field!.bounds;
    const { pts, orig } = st;
    if (!b) { pts.set(orig); return false; }
    this.affine();
    const A = this.m2v, B = this.v2m;
    const lo = b.min.map((v) => v - 1), hi = b.max.map((v) => v + 1);
    const inside = (i: number): boolean => {
      const x = orig[i], y = orig[i + 1], z = orig[i + 2];
      const vx = A[0] * x + A[1] * y + A[2] * z + A[3];
      const vy = A[4] * x + A[5] * y + A[6] * z + A[7];
      const vz = A[8] * x + A[9] * y + A[10] * z + A[11];
      return vx >= lo[0] && vx <= hi[0] && vy >= lo[1] && vy <= hi[1] && vz >= lo[2] && vz <= hi[2];
    };
    if (!final) {
      let n = 0;
      for (let i = 0; i + 2 < orig.length; i += 3) if (inside(i) && ++n > LIVE_MESH_POINTS) return null;
    }
    pts.set(orig);
    const v = [0, 0, 0], o = [0, 0, 0];
    let moved = false;
    for (let i = 0; i + 2 < orig.length; i += 3) {
      if (!inside(i)) continue;
      const x = orig[i], y = orig[i + 1], z = orig[i + 2];
      v[0] = A[0] * x + A[1] * y + A[2] * z + A[3];
      v[1] = A[4] * x + A[5] * y + A[6] * z + A[7];
      v[2] = A[8] * x + A[9] * y + A[10] * z + A[11];
      this.field!.forwardPointInto(v, o);
      pts[i] = B[0] * o[0] + B[1] * o[1] + B[2] * o[2] + B[3];
      pts[i + 1] = B[4] * o[0] + B[5] * o[1] + B[6] * o[2] + B[7];
      pts[i + 2] = B[8] * o[0] + B[9] * o[1] + B[10] * o[2] + B[11];
      moved = true;
    }
    return moved;
  }

  private forgetGone(list: any[]): void {
    const present = new Set(list);
    for (const m of [...this.meshes.keys()]) if (!present.has(m)) this.meshes.delete(m);
  }

  private refreshMeshes(meshes: any[]): void {
    if (meshes.length === 0) return;
    const nv = this.h.nv, gl = nv?.gl ?? nv?.canvas?.gl;
    for (const mesh of meshes) {
      try { if (gl) mesh.updateMesh(gl); } catch (e) { console.warn('[displacement] mesh update failed', e); }
    }
    try { nv?.drawScene?.(); } catch { /* non-critical */ }
  }

  private restoreMeshes(): void {
    const changed: any[] = [];
    for (const [mesh, st] of this.meshes) {
      if (mesh.pts === st.pts && st.applied) { st.pts.set(st.orig); changed.push(mesh); }
    }
    this.meshes.clear();
    this.refreshMeshes(changed);
  }

  dispose(): void { this.reset(); }
}
