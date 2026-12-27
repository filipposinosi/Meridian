// Per-layer 3D textures for the cinematic (recolour) ray caster, on texture units 12-15.
//
// NiiVue bakes every layer's colormap into the RGBA textures that 2D slices also sample, so a
// 3D-only transfer function needs its own data. This module owns it, and touches nothing NiiVue
// owns: no colormap, no baked texture, no 2D state. Units 12-15 are invisible to its slice shaders;
// NiiVue only uses them transiently inside grow-cut, so the textures are rebound every frame.
//
//   unit 12  TF atlas       256 x 4 RGBA8, one row per layer (the layer's own colormap)
//   unit 13  baked AO       half-res R8 blurred occupancy of the layers' TF alpha (also scratch while building)
//   unit 14  value pack     background-grid half floats, one channel per layer: (v - min) / range
//   unit 15  gradient       smoothed background gradient (normal xyz + surfaceness), GPU pass
//   unit 11  bricks         coarse RG8 occupancy of NiiVue's own baked background / overlay alpha (empty-space skipping)
//
// Orientation: raw `img` is permuted with img2RASstart/step into the volume's RAS grid, which is the
// layout of NiiVue's own texture, then (if its grid differs) resampled into the background grid with
// the same bg-fraction -> layer-fraction matrix NiiVue's overlay shader uses.
import { isDiscreteLayer } from '../../lib/viewerDepth';
import { classifyVolume } from './glassPlan';
import { DEFAULT_ROUGHNESS, DEFAULT_SSS } from './tissue';
import type { CarveBox } from '../../lib/glassCarve';

export const CINE_UNITS = { tf: 12, ao: 13, pack: 14, grad: 15, brick: 11 } as const;
/** Voxels per empty-space-skipping cell along each axis. */
export const BRICK_CELL = 8;
/**
 * Cells along an axis of d voxels: a power of two (at least d / BRICK_CELL), so every mip level halves the grid
 * exactly and a coarse cell is the union of its children (a grid of 25 cells would drop its last one).
 */
export const brickCells = (d: number): number => 2 ** Math.ceil(Math.log2(Math.max(1, Math.ceil(d / BRICK_CELL))));
/** Brick mip levels used (cells of about 8, 16 and 32 voxels). */
export const BRICK_LEVELS = 3;
/** Background + 3 overlays. Layers beyond the cap keep NiiVue's baked colour (unrecoloured). */
export const CINE_MAX_LAYERS = 4;
/** Extra GPU memory the cinematic textures may take; above this the look falls back. */
export const CINE_MAX_BYTES = 384 * 1024 * 1024;

export interface CineLayer {
  /** Index in nv.volumes. */
  index: number;
  volume: any;
  /** NiiVue's orient-shader window: u = (f - mn) / r, with f the scaled value. */
  mn: number;
  r: number;
  calMin: number;
  /** NiiVue colormapType: 0 min-to-max, 1 transparent below min (alpha ramp), 2 translucent. */
  type: number;
  opacity: number;
  /** Labels / binary masks: nearest-neighbour lookup so classes never blend. */
  discrete: boolean;
  /** 256 RGBA entries (nv.colormap, or the tissue preset's transfer function). */
  lut: ArrayLike<number>;
  /** Added to the scaled voxel values before windowing (-1024 for a 0-based CT); 0 otherwise. */
  shift?: number;
  /** Set when a tissue preset drives this layer (tissue.ts): its TF replaces the colormap and NiiVue's alpha gating. */
  tissue?: { key: string; specular: number; ao: number; roughness: number; sss: number };
  /**
   * Confines this layer to the brain (tissue presets with a gate). mode 1 = brain-mask texture (falls back to 2 while no
   * mask is bound), 2 = per-layer peel on the hull channel. `bypassT` is the layer's TF coordinate (the pack value u)
   * at and above which the layer is not gated (NO_BYPASS = never bypassed; the pack stores u clamped to -1..4, so 2 would be reachable by bright tissue).
   */
  gate?: { mode: 1 | 2; peelMm: number; bypassT: number; dilateMm: number };
}

/** The tissue preset of one volume, as tissue.ts resolves it (structural typing; tissue.ts is imported only for the material defaults). */
export interface TissueLayerInput {
  mn: number;
  r: number;
  shift: number;
  lut: ArrayLike<number>;
  material: { specular: number; ao: number; roughness?: number; sss?: number };
  key: string;
  /** The preset's gate; `bypassT` is already in the layer's TF coordinate (tissue.ts resolveTissueLayer). */
  gate?: { dilateMm: number; fallbackPeelMm: number; bypassT: number };
}

const RGBA32 = 2304;
const RGB24 = 128;

/** True when the cinematic program can recolour this volume (it has a usable grid; not RGB, negative-colormap or label-LUT). */
export function isCineSupportedVolume(v: any): boolean { return isSupportedVolume(v); }

function isSupportedVolume(v: any): boolean {
  if (!v?.img || !v.hdr || !v.dimsRAS || !v.img2RASstep || !v.img2RASstart) return false;
  if (v.hdr.datatypeCode === RGBA32 || v.hdr.datatypeCode === RGB24) return false;
  // Negative colormaps and label LUTs have their own lookup in NiiVue; not recoloured.
  if (v.colormapNegative && v.colormapNegative.length > 0) return false;
  if (v.colormapLabel && v.colormapLabel.lut && v.colormapLabel.lut.length > 7) return false;
  return true;
}

/** Integer-typed image that classifyVolume calls labels or a mask (a label map without a telling filename). */
export function isLabelLike(v: any): boolean {
  const img = v.img;
  return !!img && !(img instanceof Float32Array) && !(img instanceof Float64Array) && classifyVolume(v).kind !== 'continuous';
}

function windowOf(v: any): { mn: number; r: number; type: number } {
  const type = v.colormapType ?? 0;
  const mn0 = type !== 0 ? 0 : v.cal_min;
  const r = Math.max(0.00001, Math.abs(v.cal_max - mn0));
  return { mn: Math.min(mn0, v.cal_max), r, type };
}

/**
 * The layers the cinematic program recolours: the background and up to CINE_MAX_LAYERS-1 visible
 * (opacity > 0) supported overlays, in volume order. Null when the background itself is not
 * supported (the caller falls back to planning-safe).
 */
export function selectCineLayers(nv: any, tissueFor?: (volume: any) => TissueLayerInput | null): CineLayer[] | null {
  const volumes: any[] = nv.volumes ?? [];
  if (!volumes.length || !isSupportedVolume(volumes[0])) return null;
  const out: CineLayer[] = [];
  for (let i = 0; i < volumes.length && out.length < CINE_MAX_LAYERS; i++) {
    const v = volumes[i];
    if (i > 0 && (!(v.opacity > 0) || !isSupportedVolume(v))) continue;
    const tissue = tissueFor?.(v) ?? null;
    if (tissue) {
      // A tissue preset owns the layer's window and transfer function (plain, type 0); NiiVue's colormap rules do not apply.
      out.push({
        index: i, volume: v, mn: tissue.mn, r: Math.max(0.00001, tissue.r), calMin: 0, type: 0,
        opacity: v.opacity ?? 1, discrete: false, lut: tissue.lut, shift: tissue.shift,
        tissue: {
          key: tissue.key, specular: tissue.material.specular, ao: tissue.material.ao,
          roughness: tissue.material.roughness ?? DEFAULT_ROUGHNESS, sss: tissue.material.sss ?? DEFAULT_SSS,
        },
        ...(tissue.gate ? { gate: { mode: 1 as const, peelMm: tissue.gate.fallbackPeelMm, bypassT: tissue.gate.bypassT, dilateMm: tissue.gate.dilateMm } } : {}),
      });
      continue;
    }
    const { mn, r, type } = windowOf(v);
    out.push({
      index: i, volume: v, mn, r, calMin: v.cal_min, type,
      opacity: v.opacity ?? 1,
      // Overlays that are label-like are looked up nearest-neighbour so classes never blend colours.
      discrete: isDiscreteLayer(v) || (i > 0 && isLabelLike(v)),
      lut: nv.colormap(v.colormap, !!v.colormapInvert),
      shift: 0,
    });
  }
  return out;
}

/** Identity of everything the textures are built from (cheap; no colormap lookups); a change means a rebuild. */
export function volumesSignature(nv: any): string {
  const volumes: any[] = nv.volumes ?? [];
  return [
    (volumes[0]?.dimsRAS as number[] | undefined)?.join('x') ?? '',
    ...volumes.map(v => `${v.id}:${v.opacity}:${v.cal_min}:${v.cal_max}:${v.colormapType ?? 0}:${v.colormap}:${v.colormapInvert ? 1 : 0}:${v.img?.length}:${v.frame4D ?? 0}`),
  ].join('|');
}

/** What the layer's channel values depend on (opacity and colormap do not: those are uniforms / the atlas). */
export function layerKey(l: CineLayer, background?: any): string {
  const v = l.volume;
  // An overlay is resampled into the background's grid, so a different background invalidates it too.
  const grid = l.index > 0 && background ? `|${background.id}:${(background.dimsRAS ?? []).join('x')}:${Array.from(background.matRAS ?? []).join(',')}` : '';
  // Its own matrix too: a live-registration affine moves the layer without touching its voxels.
  return `${l.index}:${v.id}:${l.mn}:${l.r}:${l.discrete ? 1 : 0}:${v.img?.length}:${v.frame4D ?? 0}${l.shift ? `:s${l.shift}` : ''}:${Array.from(v.matRAS ?? []).join(',')}${grid}`;
}

/**
 * The layer's scaled, windowed values in its own RAS grid (the layout of NiiVue's texture), or only the inclusive
 * voxel `box` of it (then `dims` are the box's and the same mapping applies per voxel).
 */
export function permuteToRAS(layer: CineLayer, box?: CarveBox): { data: Float32Array; dims: [number, number, number] } {
  const v = layer.volume;
  const [nx, ny, nz] = (v.dimsRAS as number[]).slice(1, 4);
  const [sx, sy, sz] = v.img2RASstep as number[];
  const [ox, oy, oz] = v.img2RASstart as number[];
  const slope = !v.hdr.scl_slope || Number.isNaN(v.hdr.scl_slope) ? 1 : v.hdr.scl_slope;
  const inter = Number.isNaN(v.hdr.scl_inter) ? 0 : (v.hdr.scl_inter ?? 0);
  const img = v.img as ArrayLike<number>;
  const origImg = (v as any).__meridianOrigImg as ArrayLike<number> | undefined;
  const hasOrig = !!origImg && origImg.length === img.length;
  const frameOffset = (v.frame4D ?? 0) > 0 && v.frame4D < (v.nFrame4D ?? 1) ? v.frame4D * (v.nVox3D ?? nx * ny * nz) : 0;
  const [x0, y0, z0] = box ? box.min : [0, 0, 0];
  const [x1, y1, z1] = box ? box.max : [nx - 1, ny - 1, nz - 1];
  const bx = x1 - x0 + 1;
  const by = y1 - y0 + 1;
  const bz = z1 - z0 + 1;
  const dims: [number, number, number] = [bx, by, bz];
  const out = new Float32Array(bx * by * bz);
  const { mn, r } = layer;
  const shift = layer.shift ?? 0;
  const mask = (v as any).__meridianCarveMask as Uint8Array | undefined;
  const hasMask = !!mask && mask.length === nx * ny * nz;

  // For continuous anatomical volumes, apply a separable 7-tap 3D Gaussian filter (radius 3, sigma ~1.45 vox)
  // to the binary carve mask so the carved cavity surface in 3D raycasting is smooth and free of voxel steps.
  const px0 = Math.max(0, x0 - 3), px1 = Math.min(nx - 1, x1 + 3);
  const py0 = Math.max(0, y0 - 3), py1 = Math.min(ny - 1, y1 + 3);
  const pz0 = Math.max(0, z0 - 3), pz1 = Math.min(nz - 1, z1 + 3);
  let anyMaskedInBox = false;
  if (hasMask && !layer.discrete && nx >= 8 && ny >= 8 && nz >= 8) {
    outer: for (let z = pz0; z <= pz1; z++) {
      const zOff = ny * z;
      for (let y = py0; y <= py1; y++) {
        let idx = px0 + nx * (y + zOff);
        for (let x = px0; x <= px1; x++, idx++) {
          if (mask[idx] !== 0) {
            anyMaskedInBox = true;
            break outer;
          }
        }
      }
    }
  }

  if (anyMaskedInBox && mask) {
    const K0 = 0.015, K1 = 0.065, K2 = 0.24, K3 = 0.36;
    const K = [K0, K1, K2, K3, K2, K1, K0];
    const pyLen = py1 - py0 + 1;
    const pzLen = pz1 - pz0 + 1;
    const tmpX = new Float32Array(bx * pyLen * pzLen);
    for (let z = pz0; z <= pz1; z++) {
      const zOut = (z - pz0) * pyLen;
      for (let y = py0; y <= py1; y++) {
        const rowBase = nx * (y + ny * z);
        const outBase = bx * (y - py0 + zOut);
        for (let x = x0; x <= x1; x++) {
          let s = 0;
          for (let dx = -3; dx <= 3; dx++) {
            const xx = x + dx < 0 ? 0 : x + dx >= nx ? nx - 1 : x + dx;
            if (mask[rowBase + xx] !== 0) s += K[dx + 3];
          }
          tmpX[outBase + (x - x0)] = s;
        }
      }
    }
    const tmpXY = new Float32Array(bx * by * pzLen);
    for (let z = pz0; z <= pz1; z++) {
      const zIn = (z - pz0) * pyLen;
      const zOut = (z - pz0) * by;
      for (let y = y0; y <= y1; y++) {
        const outBase = bx * (y - y0 + zOut);
        for (let dx = 0; dx < bx; dx++) {
          let s = 0;
          for (let dy = -3; dy <= 3; dy++) {
            const yy = (y + dy < 0 ? 0 : y + dy >= ny ? ny - 1 : y + dy) - py0;
            s += tmpX[dx + bx * (yy + zIn)] * K[dy + 3];
          }
          tmpXY[outBase + dx] = s;
        }
      }
    }
    const xyStride = bx * by;
    let o = 0;
    for (let z = z0; z <= z1; z++) {
      const zi = oz + z * sz + frameOffset;
      for (let y = y0; y <= y1; y++) {
        const yi = zi + oy + y * sy;
        const xyRow = (y - y0) * bx;
        for (let x = x0; x <= x1; x++) {
          const xyOff = (x - x0) + xyRow;
          let b = 0;
          for (let dz = -3; dz <= 3; dz++) {
            const zz = (z + dz < 0 ? 0 : z + dz >= nz ? nz - 1 : z + dz) - pz0;
            b += tmpXY[xyOff + xyStride * zz] * K[dz + 3];
          }
          const imgIdx = yi + ox + x * sx;
          const rasIdx = x + nx * (y + ny * z);
          const rawVal = mask[rasIdx] !== 0 && hasOrig ? origImg[imgIdx] : img[imgIdx];
          const f = rawVal * slope + inter + shift;
          const u = (f - mn) / r;
          if (u < -100 || b >= 0.62) {
            out[o++] = -0.05;
          } else {
            const uClamped = u < -1 ? -1 : u > 4 ? 4 : u === u ? u : 0;
            if (b <= 0.08) {
              out[o++] = uClamped;
            } else {
              const t = (0.62 - b) / 0.54;
              const keep = t * t * (3 - 2 * t);
              out[o++] = uClamped * keep - 0.05 * (1 - keep);
            }
          }
        }
      }
    }
    return { data: out, dims };
  }

  let o = 0;
  for (let z = z0; z <= z1; z++) {
    const zi = oz + z * sz + frameOffset;
    for (let y = y0; y <= y1; y++) {
      const yi = zi + oy + y * sy;
      for (let x = x0; x <= x1; x++) {
        const f = img[yi + ox + x * sx] * slope + inter + shift;
        const u = (f - mn) / r;
        const rasIdx = x + nx * (y + ny * z);
        if ((hasMask && mask[rasIdx] !== 0) || u < -100) {
          out[o++] = -0.05;
        } else {
          out[o++] = u < -1 ? -1 : u > 4 ? 4 : u === u ? u : 0; // NaN -> 0
        }
      }
    }
  }
  return { data: out, dims };
}

/** `box` grown by `m` voxels per axis (a scalar or per axis), clamped to the grid. */
export function growBox(box: CarveBox, dims: [number, number, number], m: number | [number, number, number]): CarveBox {
  const g = (a: number) => (typeof m === 'number' ? m : m[a]);
  return {
    min: [0, 1, 2].map(a => Math.max(0, box.min[a] - g(a))) as CarveBox['min'],
    max: [0, 1, 2].map(a => Math.min(dims[a] - 1, box.max[a] + g(a))) as CarveBox['max'],
  };
}

/** A usable inclusive box inside the grid (integers, min <= max, within dims). */
const validBox = (b: CarveBox, dims: [number, number, number]): boolean =>
  [0, 1, 2].every(a => Number.isInteger(b.min[a]) && Number.isInteger(b.max[a]) && b.min[a] >= 0 && b.min[a] <= b.max[a] && b.max[a] < dims[a]);

type Mat3x4 = number[]; // row-major 3x4

/** World-mm coordinates of a volume's RAS unit-cube corner (matching `permuteToRAS`). */
function rasCornerMM(v: any, fx: number, fy: number, fz: number): ArrayLike<number> | null {
  if (typeof v?.convertFrac2MM === 'function') return v.convertFrac2MM([fx, fy, fz], true);
  // NiiVue stores `frac2mm` as a column-major 4x4 mapping RAS fraction -> world mm.
  const f = v?.frac2mm;
  if (f && f.length >= 15) {
    return [
      f[0] * fx + f[4] * fy + f[8] * fz + f[12],
      f[1] * fx + f[5] * fy + f[9] * fz + f[13],
      f[2] * fx + f[6] * fy + f[10] * fz + f[14],
    ];
  }
  return null;
}

/**
 * Background-fraction -> layer-RAS-fraction affine.
 *
 * `writeChannel` permutes & flips each layer into its own RAS grid (`permuteToRAS`) before
 * resampling into background space, so the corner coordinates must come from the RAS unit cube
 * (`convertFrac2MM(..., true)` / `frac2mm`), not `v.mm000..mm001` (which NiiVue computes from
 * raw disk voxel corners before `permRAS` permutation/flip). Falls back to `mm000..mm001`
 * only for synthetic test fixtures that omit RAS matrices.
 */
export function overlayAffine(nv: any, v: any): Mat3x4 | null {
  const c000 = rasCornerMM(v, 0, 0, 0) ?? v?.mm000;
  const c100 = rasCornerMM(v, 1, 0, 0) ?? v?.mm100;
  const c010 = rasCornerMM(v, 0, 1, 0) ?? v?.mm010;
  const c001 = rasCornerMM(v, 0, 0, 1) ?? v?.mm001;
  const f000 = nv.mm2frac(c000, 0, true);
  const f100 = nv.mm2frac(c100, 0, true);
  const f010 = nv.mm2frac(c010, 0, true);
  const f001 = nv.mm2frac(c001, 0, true);
  if (![f000, f100, f010, f001].every(f => f && f.length >= 3 && f.every((c: number) => Number.isFinite(c)))) return null;
  // M maps layer fraction -> background fraction: columns are the axis deltas, plus the origin.
  const a = [0, 1, 2].map(r => [f100[r] - f000[r], f010[r] - f000[r], f001[r] - f000[r]]);
  const det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
    - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
    + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = [
    [(a[1][1] * a[2][2] - a[1][2] * a[2][1]) / det, (a[0][2] * a[2][1] - a[0][1] * a[2][2]) / det, (a[0][1] * a[1][2] - a[0][2] * a[1][1]) / det],
    [(a[1][2] * a[2][0] - a[1][0] * a[2][2]) / det, (a[0][0] * a[2][2] - a[0][2] * a[2][0]) / det, (a[0][2] * a[1][0] - a[0][0] * a[1][2]) / det],
    [(a[1][0] * a[2][1] - a[1][1] * a[2][0]) / det, (a[0][1] * a[2][0] - a[0][0] * a[2][1]) / det, (a[0][0] * a[1][1] - a[0][1] * a[1][0]) / det],
  ];
  const t = [0, 1, 2].map(r => -(inv[r][0] * f000[0] + inv[r][1] * f000[1] + inv[r][2] * f000[2]));
  return [...inv[0], t[0], ...inv[1], t[1], ...inv[2], t[2]];
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
/** float32 -> IEEE half bits (round to nearest; inputs are windowed values, always finite and small). */
export function toHalf(x: number): number {
  f32[0] = x;
  const b = u32[0];
  const sign = (b >>> 16) & 0x8000;
  const e = ((b >>> 23) & 0xff) - 112;
  const m = b & 0x7fffff;
  if (e <= 0) {
    if (e < -10) return sign;
    const shift = 14 - e;
    return sign + (((m | 0x800000) + (1 << (shift - 1))) >>> shift);
  }
  if (e >= 31) return sign | 0x7bff;
  return sign + (e << 10) + ((m + 0x1000) >>> 13);
}

const strideFor = (channels: number) => (channels === 1 ? 1 : channels === 2 ? 2 : 4);

export function formatForChannels(gl: WebGL2RenderingContext, channels: number) {
  const stride = strideFor(channels);
  if (stride === 1) return { internal: gl.R16F, format: gl.RED, stride };
  if (stride === 2) return { internal: gl.RG16F, format: gl.RG, stride };
  return { internal: gl.RGBA16F, format: gl.RGBA, stride };
}

/** Half-resolution grid of the baked AO texture. */
export const aoDims = (dims: [number, number, number]): [number, number, number] =>
  dims.map(d => Math.max(1, Math.ceil(d / 2))) as [number, number, number];

/** Steady-state GPU bytes: the value pack (half floats), the gradient (RGBA8), the half-res AO (RGBA8: occupancy, hull, brain mask) and the TF atlas. */
export function steadyBytes(dims: [number, number, number], channels: number): number {
  const n = dims[0] * dims[1] * dims[2];
  const [ax, ay, az] = aoDims(dims);
  return n * 2 * strideFor(channels) + n * 4 + ax * ay * az * 4 + CINE_MAX_LAYERS * 256 * 4;
}

/**
 * Budgeted bytes: steady state plus the largest transient (blur ping/pong, or one layer's upload). `gateVoxels`: voxels of
 * the brain-mask source (a transient R16F texture, resident next to the blur ping/pong while the mask is written).
 */
export function estimateBytes(dims: [number, number, number], channels: number, gateVoxels = 0): number {
  const n = dims[0] * dims[1] * dims[2];
  return steadyBytes(dims, channels) + n * 2 * 2 + gateVoxels * 2;
}

/**
 * The grid the pack and gradient are built on: the background's own when it fits CINE_MAX_BYTES, else the largest
 * uniformly shrunk grid that does (sub-mm T1s: 512x576x240 at 0.5 mm needs ~683 MiB at full resolution). The ray caster
 * samples by normalized coordinates, so a coarser pack only softens detail. `srcVoxels` is the biggest layer's own
 * grid, uploaded once at full size (R16F) while its channel is resampled. Null when even a tiny grid cannot fit.
 */
export function cineGrid(dims: [number, number, number], channels: number, srcVoxels = 0): [number, number, number] | null {
  const fits = (d: [number, number, number]) => steadyBytes(d, channels) + Math.max(d[0] * d[1] * d[2] * 4, srcVoxels * 2) <= CINE_MAX_BYTES;
  // ponytail: geometric search in 5% steps, ~10 iterations for any realistic volume
  for (let f = 1; f > 0.05; f *= 0.95) {
    const d = dims.map(x => Math.max(1, Math.ceil(x * f))) as [number, number, number];
    if (fits(d)) return d;
  }
  return null;
}

export interface GateMaskInput {
  data: Uint8Array | Float32Array;
  /** RAS-ordered voxel dimensions of `data` (x fastest). */
  dims: [number, number, number];
  /**
   * Background (pack) fraction -> mask fraction, 3x4 row-major (overlayAffine). A function is evaluated each time the mask
   * is written (against the then-current background), so a background swap or rebuild re-maps it; null = unusable now.
   */
  affine: number[] | (() => number[] | null);
  /** Voxel size of `data` in mm along each axis; default 1. */
  spacing?: [number, number, number];
}

/** Distance (mm) outside the brain mask that the gate channel encodes; per-layer dilations are clamped to it. */
export const GATE_RANGE_MM = 16;
/** Soft gate edge, in gate-channel units, just outside each layer's dilation radius (0.8 mm). */
export const GATE_EDGE = 0.8 / GATE_RANGE_MM;

/** Exact 1D squared distance transform (Felzenszwalb-Huttenlocher) of `f` along one line, sample spacing `s`, in place. */
function edt1d(f: Float64Array, n: number, s: number, v: Int32Array, zb: Float64Array, d: Float64Array): void {
  // Lower envelope of the parabolas rooted at the finite samples only (an infinite sample roots none).
  let k = -1;
  for (let q = 0; q < n; q++) {
    if (f[q] === Infinity) continue;
    const fq = f[q] + (q * s) ** 2;
    let x = -Infinity;
    while (k >= 0) {
      const p = v[k];
      x = (fq - (f[p] + (p * s) ** 2)) / (2 * s * (q - p));
      if (x > zb[k]) break;
      k--;
    }
    k++;
    v[k] = q; zb[k] = k === 0 ? -Infinity : x; zb[k + 1] = Infinity;
  }
  if (k < 0) return; // no finite sample on this line: stays infinite
  k = 0;
  for (let q = 0; q < n; q++) {
    while (zb[k + 1] < q * s) k++;
    d[q] = ((q - v[k]) * s) ** 2 + f[v[k]];
  }
  for (let q = 0; q < n; q++) f[q] = d[q];
}

/**
 * The gate channel: 1 inside the mask, falling linearly to 0 at GATE_RANGE_MM outside it (exact Euclidean distance, voxel
 * spacing aware). One field serves every gated layer: each cuts at its own radius (layerGates w), so a background brain
 * preset at 0 mm and a vessel overlay at 5 mm share the one texture channel.
 */
export function gateDistanceField(data: ArrayLike<number>, dims: [number, number, number], spacing: [number, number, number]): Float32Array {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const sq = new Float64Array(n);
  for (let i = 0; i < n; i++) sq[i] = data[i] > 0 ? 0 : Infinity;
  const m = Math.max(nx, ny, nz);
  const f = new Float64Array(m), d = new Float64Array(m), zb = new Float64Array(m + 1);
  const v = new Int32Array(m);
  const strides = [1, nx, nx * ny];
  for (let axis = 0; axis < 3; axis++) {
    const len = dims[axis], st = strides[axis];
    const [a, b] = axis === 0 ? [ny, nz] : axis === 1 ? [nx, nz] : [nx, ny];
    for (let j = 0; j < b; j++) for (let i = 0; i < a; i++) {
      const base = axis === 0 ? nx * (i + ny * j) : axis === 1 ? i + nx * ny * j : i + nx * j;
      for (let q = 0; q < len; q++) f[q] = sq[base + q * st];
      edt1d(f, len, spacing[axis], v, zb, d);
      for (let q = 0; q < len; q++) sq[base + q * st] = f[q];
    }
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.max(0, 1 - Math.sqrt(sq[i]) / GATE_RANGE_MM);
  return out;
}

/**
 * Per-layer window / opacity uniforms (meridianLayerMap, meridianLayerOpt), shared by the ray caster and the AO bake.
 * `glass`: volumes drawn as glass surfaces instead; their opt.w = 1 and meridianLayerColor returns zero alpha, so the
 * recolour skips them while the other layers keep rendering. Only the per-frame ray caster passes it: the AO and
 * brick bakes stay conservative (they may count a glass layer as occupied, never the reverse).
 */
export function layerUniforms(layers: CineLayer[], glass?: ReadonlySet<any> | null): { map: Float32Array; opt: Float32Array } {
  const map = new Float32Array(CINE_MAX_LAYERS * 4);
  const opt = new Float32Array(CINE_MAX_LAYERS * 4);
  layers.forEach((l, i) => {
    map.set([l.mn, l.r, l.calMin, l.type], i * 4);
    opt.set([l.opacity, l.discrete ? 1 : 0, l.tissue ? 1 : 0, glass?.has(l.volume) ? 1 : 0], i * 4);
  });
  return { map, opt };
}

/**
 * Per-layer tissue material (meridianLayerMat, vec4 per layer): [specular, ao, roughness, sss].
 * A layer without a preset gets [0, 1, DEFAULT_ROUGHNESS, DEFAULT_SSS]; the shader reads only .x (specular) and .y (ao).
 */
export function layerMaterials(layers: readonly CineLayer[]): Float32Array {
  const out = new Float32Array(CINE_MAX_LAYERS * 4);
  for (let i = 0; i < CINE_MAX_LAYERS; i++) {
    const t = layers[i]?.tissue;
    out.set([t?.specular ?? 0, t?.ao ?? 1, t?.roughness ?? DEFAULT_ROUGHNESS, t?.sss ?? DEFAULT_SSS], i * 4);
  }
  return out;
}

/**
 * Per-layer gate (meridianLayerGate, vec4 per layer): x mode (0 none, 1 brain-mask texture, 2 hull peel), y peel fraction
 * (peelMm / 35, the same clamp as the global peel), z bypassT, w this layer's cut on the gate distance field
 * (1 - dilateMm / GATE_RANGE_MM). `maskBound`: the mask is in the AO texture's
 * B channel; without it a mode-1 layer peels (mode 2). `hullReady`: the AO bake exists; without it nothing can gate,
 * so every layer is left ungated (mode 0) rather than hidden by an empty channel.
 */
export function layerGates(layers: readonly CineLayer[], maskBound: boolean, hullReady: boolean): Float32Array {
  const out = new Float32Array(CINE_MAX_LAYERS * 4);
  for (let i = 0; i < CINE_MAX_LAYERS; i++) {
    const g = layers[i]?.gate;
    if (!g || !hullReady) continue;
    const cut = 1 - Math.min(GATE_RANGE_MM, Math.max(0, g.dilateMm ?? 0)) / GATE_RANGE_MM;
    out.set([g.mode === 1 && maskBound ? 1 : 2, Math.min(0.96, Math.max(0, g.peelMm / 35)), g.bypassT, cut], i * 4);
  }
  return out;
}

/** A volumetric overlay is an overlay layer with a tissue preset: it is marched with the background (one accumulator). */
export function hasVolumetricOverlay(layers: readonly CineLayer[]): boolean {
  return layers.some((l, i) => i > 0 && !!l.tissue);
}

/**
 * The layer's colormap as a transfer function: the same lookup NiiVue's orient shader performs when it
 * bakes the layer (window, alpha-threshold rules, binary overlay alpha), kept in 3D only. Shared by the
 * ray caster and the AO bake so the occupancy that darkens a crease is exactly the opacity that is drawn.
 */
export const LAYER_TF_GLSL = `
uniform vec4 meridianLayerMap[${CINE_MAX_LAYERS}];
uniform vec4 meridianLayerOpt[${CINE_MAX_LAYERS}];
uniform highp sampler2D meridianTF;
vec4 meridianLayerColor(int i, float u) {
  if (u < -0.005) return vec4(0.0);
  vec4 m = meridianLayerMap[i];
  float txl = clamp(u, 0.0, 1.0);
  if (u > 0.0) txl = max(txl, 2.0 / 256.0);
  vec4 c = texture(meridianTF, vec2(txl, (float(i) + 0.5) / ${CINE_MAX_LAYERS}.0));
  if (i > 0 && meridianLayerOpt[i].z < 0.5) c.a = step(0.00001, c.a);
  float f = u * m.y + m.x;
  if (m.w > 0.5 && m.w < 1.5) {
    if (f > 0.0 && m.z > 0.0) c.a *= pow(f / m.z, 2.0);
  } else if (m.w > 1.5) {
    if (f > 0.0 && m.z > 0.0 && f < m.z) c.a = 0.0;
  }
  c.a = clamp(c.a, 0.0, 1.0) * meridianLayerOpt[i].x;
  if (meridianLayerOpt[i].w > 0.5) c.a = 0.0; // glass-replaced layer: drawn as surfaces, no raycast colour
  return c;
}
`;

/**
 * Tricubic B-spline lookup of a 3D texture in eight trilinear taps (Sigg and Hadwiger): the cubic weights
 * of the 4 texels along an axis are folded into two linear taps. All weights are positive and sum to 1, so
 * values never over- or undershoot the data, and a linear function is reproduced exactly (the reference
 * test). The texture must clamp to its edge and filter linearly.
 */
export const CUBIC_GLSL = `
vec4 meridianCubic(highp sampler3D t, vec3 p) {
  vec3 sz = vec3(textureSize(t, 0));
  vec3 c = p * sz - 0.5;
  vec3 i = floor(c);
  vec3 f = c - i;
  vec3 f2 = f * f;
  vec3 f3 = f2 * f;
  vec3 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec3 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec3 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec3 w3 = f3 / 6.0;
  vec3 g0 = w0 + w1;
  vec3 g1 = w2 + w3;
  vec3 h0 = (i - 0.5 + w1 / g0) / sz;
  vec3 h1 = (i + 1.5 + w3 / g1) / sz;
  vec4 t00 = mix(texture(t, vec3(h1.x, h0.y, h0.z)), texture(t, vec3(h0.x, h0.y, h0.z)), g0.x);
  vec4 t10 = mix(texture(t, vec3(h1.x, h1.y, h0.z)), texture(t, vec3(h0.x, h1.y, h0.z)), g0.x);
  vec4 t01 = mix(texture(t, vec3(h1.x, h0.y, h1.z)), texture(t, vec3(h0.x, h0.y, h1.z)), g0.x);
  vec4 t11 = mix(texture(t, vec3(h1.x, h1.y, h1.z)), texture(t, vec3(h0.x, h1.y, h1.z)), g0.x);
  return mix(mix(t11, t01, g0.y), mix(t10, t00, g0.y), g0.z);
}`;

export const BLUR_MAX_RADIUS = 16;

/**
 * Gradient pre-blur for anisotropic grids: sigma isotropic in mm, so thick slices lose their stair-step
 * treads in the normals. Per-axis sigma in voxels; null (the fixed 1.5-voxel kernel, unchanged) when the
 * voxels are near-isotropic (max/min spacing < 1.25).
 */
export const BLUR_K = 1.25;
export function gradientBlurPlan(spacing: number[]): { sigma: number[]; radius: number[] } | null {
  const sp = spacing.map(s => (s > 0 ? s : 1));
  const lo = Math.min(...sp), hi = Math.max(...sp);
  if (hi / lo < 1.25) return null;
  const sigmaMm = Math.max(1.5 * lo, BLUR_K * hi);
  const sigma = sp.map(s => sigmaMm / s);
  return { sigma, radius: sigma.map(g => Math.min(Math.ceil(3 * g), BLUR_MAX_RADIUS)) };
}

const GRAD_VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// The background channel is blurred with a separable Gaussian (sigma 2.1 voxels, radius 6) before
// the gradient is taken: MRI noise otherwise makes per-voxel normals that sparkle on skin. The
// blur ping-pongs through targets, then a central-difference pass writes the normal (physical
// axes, via the voxel spacing) and a surfaceness magnitude.
const BLUR_FRAG = `#version 300 es
precision highp float;
#define BLUR_MAX_RADIUS ${BLUR_MAX_RADIUS}
precision highp int;
precision highp sampler3D;
uniform sampler3D src;
uniform int slice;
uniform ivec3 axis;
uniform bool clampInput;
uniform float sigma; // voxels along this pass's axis; 0 = the fixed 2.1-voxel kernel below
uniform float sigmaG; // voxels along this pass's axis for channel .g; 0 = same as .r
out vec4 o;
const float W[7] = float[7](0.1906, 0.1698, 0.1210, 0.0690, 0.0315, 0.0115, 0.0034);
void main() {
  ivec3 sz = textureSize(src, 0);
  ivec3 c = ivec3(ivec2(gl_FragCoord.xy), slice);

  float resR = 0.0;
  if (sigma > 0.0) {
    float sum = 0.0;
    float wsum = 0.0;
    int step = max(1, int(ceil(3.0 * sigma / float(BLUR_MAX_RADIUS))));
    int r = int(ceil(3.0 * sigma / float(step)));
    for (int i = -BLUR_MAX_RADIUS; i <= BLUR_MAX_RADIUS; i++) {
      if (abs(i) > r) continue;
      float v = max(0.0, texelFetch(src, clamp(c + axis * (i * step), ivec3(0), sz - 1), 0).r);
      if (clampInput) v = clamp(v, 0.0, 1.0);
      float x = float(i * step);
      float w = exp(-0.5 * x * x / (sigma * sigma));
      sum += w * v;
      wsum += w;
    }
    resR = sum / wsum;
  } else {
    float sum = 0.0;
    float wsum = 0.0;
    for (int i = -6; i <= 6; i++) {
      float v = max(0.0, texelFetch(src, clamp(c + axis * i, ivec3(0), sz - 1), 0).r);
      if (clampInput) v = clamp(v, 0.0, 1.0);
      float w = W[abs(i)];
      sum += w * v;
      wsum += w;
    }
    resR = sum / wsum;
  }

  float resG = 0.0;
  float effSigmaG = sigmaG > 0.0 ? sigmaG : sigma;
  if (effSigmaG > 0.0) {
    float sum = 0.0;
    float wsum = 0.0;
    int step = max(1, int(ceil(3.0 * effSigmaG / float(BLUR_MAX_RADIUS))));
    int r = int(ceil(3.0 * effSigmaG / float(step)));
    for (int i = -BLUR_MAX_RADIUS; i <= BLUR_MAX_RADIUS; i++) {
      if (abs(i) > r) continue;
      float v = max(0.0, texelFetch(src, clamp(c + axis * (i * step), ivec3(0), sz - 1), 0).g);
      if (clampInput) v = clamp(v, 0.0, 1.0);
      float x = float(i * step);
      float w = exp(-0.5 * x * x / (effSigmaG * effSigmaG));
      sum += w * v;
      wsum += w;
    }
    resG = sum / wsum;
  } else {
    float sum = 0.0;
    float wsum = 0.0;
    for (int i = -6; i <= 6; i++) {
      float v = max(0.0, texelFetch(src, clamp(c + axis * i, ivec3(0), sz - 1), 0).g);
      if (clampInput) v = clamp(v, 0.0, 1.0);
      float w = W[abs(i)];
      sum += w * v;
      wsum += w;
    }
    resG = sum / wsum;
  }

  o = vec4(resR, resG, 0.0, 1.0);
}`;

const GRAD_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
uniform sampler3D src;
uniform int slice;
uniform vec3 invSpacing;
out vec4 o;
float f(ivec3 c, ivec3 sz) {
  return texelFetch(src, clamp(c, ivec3(0), sz - 1), 0).r;
}
void main() {
  ivec3 sz = textureSize(src, 0);
  ivec3 c = ivec3(ivec2(gl_FragCoord.xy), slice);
  vec3 g = 0.5 * vec3(
    f(c + ivec3(1, 0, 0), sz) - f(c - ivec3(1, 0, 0), sz),
    f(c + ivec3(0, 1, 0), sz) - f(c - ivec3(0, 1, 0), sz),
    f(c + ivec3(0, 0, 1), sz) - f(c - ivec3(0, 0, 1), sz));
  float mag = length(g);
  vec3 gp = g * invSpacing;
  float glen = length(gp);
  vec3 n = glen > 1e-7 ? gp / glen : vec3(0.0, 0.0, 1.0);
  o = vec4(n * 0.5 + 0.5, clamp(mag * 5.0, 0.0, 1.0));
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`cine gradient shader: ${log}`);
  }
  return s;
}

// GPU resample: one layer (uploaded in its own RAS grid) into one channel of the pack, through the
// bg-fraction -> layer-fraction affine NiiVue's overlay shader uses. Zero outside the layer's field of view.
const RESAMPLE_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
uniform sampler3D src;
uniform int slice;
uniform vec3 invBg;
uniform vec4 row0;
uniform vec4 row1;
uniform vec4 row2;
uniform bool discrete;
out vec4 o;
void main() {
  vec3 f = (vec3(gl_FragCoord.xy, float(slice) + 0.5)) * invBg;
  vec4 h = vec4(f, 1.0);
  vec3 lf = vec3(dot(row0, h), dot(row1, h), dot(row2, h));
  float v = 0.0;
  if (all(greaterThanEqual(lf, vec3(0.0))) && all(lessThanEqual(lf, vec3(1.0)))) {
    ivec3 sz = textureSize(src, 0);
    v = discrete
      ? texelFetch(src, clamp(ivec3(floor(lf * vec3(sz))), ivec3(0), sz - 1), 0).r
      : texture(src, lf).r;
  }
  o = vec4(v, v, v, 1.0);
}`;


// AO bake, pass 1: the layers' combined TF alpha (what is drawn, per the shared transfer function) at
// half resolution, averaged over the 8 fine voxels each AO voxel covers. Blurred afterwards by the
// same separable Gaussian the gradient uses; the ray caster turns the blurred occupancy into AO and
// the soft shadow, so strength changes never rebake.
const AO_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
uniform highp sampler3D meridianPack;
uniform int slice;
uniform int meridianLayers;
uniform vec3 invAo;
${LAYER_TF_GLSL}
out vec4 o;
void main() {
  vec3 f = vec3(gl_FragCoord.xy, float(slice) + 0.5) * invAo;
  float occ = 0.0;
  float hull = 0.0;
  for (int k = 0; k < 8; k++) {
    vec3 d = vec3(float(k & 1), float((k >> 1) & 1), float((k >> 2) & 1)) - 0.5;
    vec4 pk = texture(meridianPack, f + d * 0.5 * invAo);
    float a = 0.0;
    // Only the layers' own channels: a 1-3 channel pack is sampled with .a = 1 (and .b = 0), which is not data.
    float maxVal = -1.0;
    for (int i = 0; i < ${CINE_MAX_LAYERS}; i++) {
      if (i >= meridianLayers) break;
      float c = meridianLayerColor(i, pk[i]).a;
      a += c * (1.0 - a);
      maxVal = max(maxVal, pk[i]);
    }
    // Colormap alphas are ramps (a gray T1 tops out near 0.5): anything clearly drawn counts as solid.
    occ += smoothstep(0.03, 0.2, a);
    float h = max(smoothstep(0.015, 0.08, pk.r), maxVal > 0.02 ? 1.0 : 0.0);
    hull += h;
  }
  o = vec4(occ * 0.125, hull * 0.125, 0.0, 1.0);
}`;

// Empty-space skipping: per coarse cell (BRICK_CELL voxels, plus a one-voxel margin so a trilinear sample at
// the cell edge is covered), is any of NiiVue's baked texels above the thresholds its raycaster tests?
// R: overlay alpha > 0.001 (its overlay fast pass), G: background alpha > 0.01 (its first-hit test).
// Reads NiiVue's own textures, so what is skipped is exactly what its loops would have stepped over.
// B: the background's tissue transfer function is non-zero somewhere in the cell (only with a tissue preset).
// A: the same for the overlays that have a tissue preset (volumetric overlays).
// A TF band can be non-zero between two voxels that are both outside it, so the test runs over the whole
// value range of the cell's neighbourhood, not its voxels. The cinematic march skips with B; NiiVue's own
// loops (and so the depth tracts are tested against) keep skipping with G.
const BRICK_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
uniform sampler3D bg;
uniform sampler3D ov;
uniform highp sampler3D meridianPack;
uniform bool tissueBg;
uniform int slice;
uniform ivec3 bd;
${LAYER_TF_GLSL}
out vec4 o;
void cellBounds(sampler3D t, ivec3 cell, ivec3 bd, int margin, out ivec3 lo, out ivec3 hi) {
  ivec3 sz = textureSize(t, 0);
  lo = max(ivec3(floor(vec3(cell) / vec3(bd) * vec3(sz))) - margin, ivec3(0));
  hi = min(ivec3(ceil(vec3(cell + 1) / vec3(bd) * vec3(sz))) + margin, sz);
}
float cellMax(sampler3D t, ivec3 cell, ivec3 bd) {
  ivec3 lo, hi;
  cellBounds(t, cell, bd, 1, lo, hi);
  float m = 0.0;
  for (int z = lo.z; z < hi.z; z++)
    for (int y = lo.y; y < hi.y; y++)
      for (int x = lo.x; x < hi.x; x++)
        m = max(m, texelFetch(t, ivec3(x, y, z), 0).a);
  return m;
}
bool tfOccupied(ivec3 cell, ivec3 bd, int layer) {
  ivec3 lo, hi;
  cellBounds(meridianPack, cell, bd, 2, lo, hi); // the tricubic gate reaches two voxels
  float vmin = 1e9;
  float vmax = -1e9;
  for (int z = lo.z; z < hi.z; z++)
    for (int y = lo.y; y < hi.y; y++)
      for (int x = lo.x; x < hi.x; x++) {
        float u = texelFetch(meridianPack, ivec3(x, y, z), 0)[layer];
        vmin = min(vmin, u);
        vmax = max(vmax, u);
      }
  if (meridianLayerColor(layer, vmin).a > 0.0 || meridianLayerColor(layer, vmax).a > 0.0) return true;
  float a = clamp(vmin, 0.0, 1.0);
  float b = clamp(vmax, 0.0, 1.0);
  for (int k = 0; k < 256; k++) {
    if (meridianLayerColor(layer, mix(a, b, float(k) / 255.0)).a > 0.0) return true;
  }
  return false;
}
void main() {
  ivec3 c = ivec3(ivec2(gl_FragCoord.xy), slice);
  // A: some volumetric overlay's transfer function is non-zero somewhere in the cell (conservative: the baked overlay
  // alpha in R also counts them, so a cell is never skipped where a volumetric overlay is visible).
  float vol = 0.0;
  for (int i = 1; i < ${CINE_MAX_LAYERS}; i++) {
    if (meridianLayerOpt[i].z > 0.5 && tfOccupied(c, bd, i)) { vol = 1.0; break; }
  }
  o = vec4(cellMax(ov, c, bd) > 0.001 ? 1.0 : 0.0, cellMax(bg, c, bd) > 0.01 ? 1.0 : 0.0, tissueBg && tfOccupied(c, bd, 0) ? 1.0 : 0.0, vol);
}`;

type Programs = { blur: WebGLProgram; grad: WebGLProgram; resample: WebGLProgram; ao: WebGLProgram; brick: WebGLProgram };

/** Owns the cinematic textures for one WebGL context. */
export class LayerTextures {
  tf: WebGLTexture | null = null;
  pack: WebGLTexture | null = null;
  grad: WebGLTexture | null = null;
  /** Half-resolution blurred occupancy (R8), baked lazily by ensureAO. */
  ao: WebGLTexture | null = null;
  /** Coarse RG8 occupancy of NiiVue's baked overlay (R) and background (G) alpha: empty-space skipping. */
  brick: WebGLTexture | null = null;
  /** Highest brick mip level that exists (the grid shrinks to one cell). */
  brickLevels = 0;
  private brickBytes = 0;
  /** Blur ping/pong kept between partial gradients (a stroke would otherwise allocate them per frame); null until needed. */
  private tmp: [WebGLTexture, WebGLTexture] | null = null;
  private tmpBytes = 0;
  /** Steady-state GPU bytes held by the textures above (the memory accounting). */
  bytes = 0;
  /** What was built (dims + channel count); a mismatch means a full rebuild. */
  structure = '';
  /** Per-channel value keys: only a channel whose key changed (or whose volume was edited) is rewritten. */
  keys: string[] = [];
  /** Work counters (tests and diagnostics). */
  stats = { channelWrites: [] as number[], gradientPasses: 0, fullBuilds: 0, aoBakes: 0, aoBakeMs: [] as number[], brickBuilds: 0, brickMs: [] as number[], partialWrites: 0, partialGradients: 0, gateWrites: 0 };
  /** The AO no longer matches the pack / transfer function (rebaked on demand, never per frame). */
  private aoStale = true;
  /** Trailing debounce of a re-bake while a bake already exists (opacity slider drags); 0 = immediate. */
  aoDelayMs = 0;
  /** Called when a deferred bake becomes due (redraw). */
  onAoDue: (() => void) | null = null;
  private aoTouched = 0;
  private aoTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while a deferred AO rebake timer is pending. */
  get aoPending(): boolean { return this.aoTimer !== null; }
  /** NiiVue's baked textures changed since the bricks were built. */
  private brickStale = true;
  private alphaKey = '';
  private shapeKey = '';
  private tissueKey = '';
  private programs: Programs | null = null;
  /**
   * The brain mask, CPU-prepared (dilated + smoothed) in its own grid. It lives in the AO texture's B channel (half-res,
   * linear) rather than a texture of its own: the cinematic fragment shader already uses all 16 sampler units the
   * common GL implementations offer (NiiVue's 8 + our 8), so a 17th sampler would fail to link.
   */
  /** The last prepared (dilated + smoothed) mask, keyed on the input data identity + dims + spacing + dilation. */
  private gatePrep: { data: ArrayLike<number>; dims: [number, number, number]; spacing: [number, number, number] | undefined; out: Float32Array } | null = null;
  private gateSrc: { data: Float32Array; dims: [number, number, number]; affine: number[] | (() => number[] | null) } | null = null;
  /** True while the AO texture's B channel holds the mask (the shader then gates with it). */
  gateBound = false;

  constructor(private gl: WebGL2RenderingContext) {}

  get ready(): boolean { return !!this.pack; }

  /**
   * Brings the textures in line with `layers`. A change of grid or layer count rebuilds everything;
   * otherwise only layers whose values changed (or that are in `dirty`, the volumes edited in place)
   * are re-permuted and re-sampled into their channel, and the gradient is redone only if the
   * background channel changed. A dirty entry with a known box (a Map value) on the background repacks and re-gradients
   * only that region; anything else, or any failure of that path, takes the full route. Throws (nothing left allocated) if unsupported or over budget.
   */
  sync(nv: any, layers: CineLayer[], dirty: ReadonlySet<unknown> | ReadonlyMap<unknown, CarveBox | null>): void {
    const gl = this.gl;
    const bgDims = (nv.volumes[0].dimsRAS as number[]).slice(1, 4) as [number, number, number];
    const channels = layers.length;
    const srcVoxels = Math.max(0, ...layers.map(l => ((l.volume.dimsRAS as number[] | undefined) ?? [0, 0, 0, 0]).slice(1, 4).reduce((a, b) => a * b, 1)));
    const gateVoxels = this.gateSrc ? this.gateSrc.dims[0] * this.gateSrc.dims[1] * this.gateSrc.dims[2] : 0;
    const dims = cineGrid(bgDims, channels, Math.max(srcVoxels, gateVoxels));
    if (!dims) throw new Error(`cinematic textures need ${Math.round(estimateBytes(bgDims, channels, gateVoxels) / 2 ** 20)} MiB (limit ${CINE_MAX_BYTES / 2 ** 20} MiB)`);
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
      throw new Error('float render targets are not supported (EXT_color_buffer_float)');
    }
    const structure = `${dims.join('x')}|${channels}`;
    const full = structure !== this.structure || !this.pack;
    const keys = layers.map(l => layerKey(l, nv.volumes[0]));
    const changed = layers.map((l, i) => i).filter(i => full || keys[i] !== this.keys[i] || dirty.has(layers[i].volume));
    const saved = this.saveState();
    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      if (full) {
        this.release();
        this.stats.fullBuilds++;
        const fmt = formatForChannels(gl, channels);
        this.pack = this.texture3D(CINE_UNITS.pack, fmt.internal, dims, fmt.format, gl.HALF_FLOAT, null, gl.LINEAR);
        this.grad = this.texture3D(CINE_UNITS.grad, gl.RGBA8, dims, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
      }
      // Box-only edits of the background (key unchanged) are repacked in place; everything else takes the full route.
      let boxOnly = changed.length > 0 && !full;
      let bgBox: CarveBox | null = null;
      for (const c of changed) {
        const box = !full && c === 0 && layers[0].index === 0 && keys[0] === this.keys[0] && dirty instanceof Map ? dirty.get(layers[0].volume) ?? null : null;
        const done = box ? this.writeChannelBox(layers[0], box, dims) : null;
        if (done) {
          bgBox = done;
          this.stats.partialWrites++;
        } else {
          boxOnly = false;
          this.writeChannel(nv, layers[c], c, dims);
        }
        this.stats.channelWrites.push(c);
      }
      if (changed.includes(0)) {
        // Physical size of a pack voxel (larger than the background's when the grid was shrunk to fit).
        const spacing = (nv.volumes[0].pixDimsRAS ? (nv.volumes[0].pixDimsRAS as number[]).slice(1, 4) : [1, 1, 1]).map((s, a) => s * bgDims[a] / dims[a]);
        if (bgBox && this.gradientBox(dims, spacing, bgBox)) this.stats.partialGradients++;
        else this.gradient(dims, spacing);
        this.stats.gradientPasses++;
      }
      if (this.tf) gl.deleteTexture(this.tf);
      this.tf = this.atlas(layers);
      // Everything the combined TF alpha depends on: channel values, windows, colormaps, opacities.
      // A tissue preset's transfer function is part of it (its key covers preset, window and shift).
      const alphaKey = layers.map(l => `${l.calMin}|${l.type}|${l.opacity}|${l.volume.colormap}|${l.volume.colormapInvert ? 1 : 0}|${l.tissue?.key ?? ''}`).join(';');
      // Only an opacity change (slider drag) is debounced; every other change rebakes at once.
      const shapeKey = layers.map(l => `${l.calMin}|${l.type}|${l.volume.colormap}|${l.volume.colormapInvert ? 1 : 0}|${l.tissue?.key ?? ''}`).join(';');
      if (full || changed.length > 0 || alphaKey !== this.alphaKey) {
        this.aoStale = true;
        // A box-only edit (carve stroke) debounces like an opacity drag: one rebake once strokes pause.
        const hasDirty = dirty instanceof Map && [...dirty.values()].some(b => b !== null);
        this.aoTouched = !full && (changed.length === 0 || boxOnly || hasDirty) && shapeKey === this.shapeKey ? performance.now() : 0;
        if (this.aoTimer) { clearTimeout(this.aoTimer); this.aoTimer = null; }
      }
      this.alphaKey = alphaKey;
      this.shapeKey = shapeKey;
      // The bricks' tissue occupancy (the background's own TF) follows the preset, not NiiVue's baked alpha.
      const tissueKey = layers.map(l => (l.tissue ? `${l.tissue.key}|${l.opacity}` : '')).join(';');
      if (tissueKey !== this.tissueKey || changed.some(c => c === 0 || !!layers[c].tissue)) this.brickStale = true;
      this.tissueKey = tissueKey;
    } catch (e) {
      this.release();
      throw e;
    } finally {
      this.restoreState(saved);
    }
    this.structure = structure;
    this.keys = keys;
    this.bytes = steadyBytes(dims, channels) + this.brickBytes + this.tmpBytes;
  }

  /** Binds the textures to their units; leaves the active unit as it found it. */
  bind(): void {
    const gl = this.gl;
    const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.tf);
    gl.bindTexture(gl.TEXTURE_2D, this.tf);
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.pack);
    gl.bindTexture(gl.TEXTURE_3D, this.pack);
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.grad);
    gl.bindTexture(gl.TEXTURE_3D, this.grad);
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
    gl.bindTexture(gl.TEXTURE_3D, this.ao);
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.brick);
    gl.bindTexture(gl.TEXTURE_3D, this.brick);
    gl.activeTexture(active);
  }

  /** NiiVue re-baked its background / overlay texture: the bricks are rebuilt before the next draw. */
  invalidateBricks(): void { this.brickStale = true; }

  /**
   * Builds the coarse occupancy bricks from NiiVue's baked volume / overlay textures when they changed.
   * Throws on a GL problem (bricks freed); the caller then just renders without skipping.
   */
  ensureBricks(nv: any, layers: readonly CineLayer[] = []): void {
    if (this.brick && !this.brickStale) return;
    const gl = this.gl;
    const bg = nv.volumeTexture as WebGLTexture | null;
    const ov = nv.overlayTexture as WebGLTexture | null;
    const dims = nv.volumes?.[0]?.dimsRAS as number[] | undefined;
    if (!bg || !ov || !dims) throw new Error('no baked NiiVue textures to brick');
    const bd = dims.slice(1, 4).map(brickCells) as [number, number, number];
    const saved = this.saveState();
    let fb: WebGLFramebuffer | null = null;
    const t0 = performance.now();
    try {
      const { brick } = this.compiled();
      const out = this.texture3D(CINE_UNITS.brick, gl.RGBA8, bd, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.NEAREST);
      if (this.brick) gl.deleteTexture(this.brick);
      this.brick = out;
      fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      this.passState(bd);
      gl.colorMask(true, true, true, true);
      gl.useProgram(brick);
      // The real pack and TF atlas stay on their units (the tissue occupancy reads them); NiiVue's textures
      // go on the scratch units 13 and 15 for the pass, and restoreState puts those back.
      this.bind();
      const tissueBg = !!layers[0]?.tissue && !!this.pack && !!this.tf;
      gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
      gl.bindTexture(gl.TEXTURE_3D, bg);
      gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.grad);
      gl.bindTexture(gl.TEXTURE_3D, ov);
      gl.uniform1i(gl.getUniformLocation(brick, 'bg'), CINE_UNITS.ao);
      gl.uniform1i(gl.getUniformLocation(brick, 'ov'), CINE_UNITS.grad);
      gl.uniform1i(gl.getUniformLocation(brick, 'meridianPack'), CINE_UNITS.pack);
      gl.uniform1i(gl.getUniformLocation(brick, 'meridianTF'), CINE_UNITS.tf);
      gl.uniform1i(gl.getUniformLocation(brick, 'tissueBg'), tissueBg ? 1 : 0);
      const { map, opt } = layerUniforms([...layers]);
      gl.uniform4fv(gl.getUniformLocation(brick, 'meridianLayerMap[0]'), map);
      gl.uniform4fv(gl.getUniformLocation(brick, 'meridianLayerOpt[0]'), opt);
      gl.uniform3i(gl.getUniformLocation(brick, 'bd'), bd[0], bd[1], bd[2]);
      this.drawSlices(brick, out, bd[2]);
      // Coarser levels by box filtering: a cell averages its children, so it is non-zero iff any child is.
      gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.brick);
      gl.bindTexture(gl.TEXTURE_3D, out);
      gl.generateMipmap(gl.TEXTURE_3D);
      this.brickLevels = Math.min(BRICK_LEVELS - 1, Math.floor(Math.log2(Math.max(...bd))));
      this.brickStale = false;
      // RGBA8 plus its mip chain, counted in the steady-state bytes.
      const brickBytes = Math.ceil(bd[0] * bd[1] * bd[2] * 4 * 8 / 7);
      this.bytes += brickBytes - this.brickBytes;
      this.brickBytes = brickBytes;
      this.stats.brickBuilds++;
      this.stats.brickMs.push(performance.now() - t0);
    } catch (e) {
      if (this.brick) gl.deleteTexture(this.brick);
      this.brick = null;
      this.bytes -= this.brickBytes;
      this.brickBytes = 0;
      throw e;
    } finally {
      if (fb) gl.deleteFramebuffer(fb);
      this.restoreState(saved);
    }
  }

  /**
   * Bakes the half-res blurred occupancy of the layers' TF alpha (R8, unit 13) if the pack or transfer
   * function changed since the last bake. Cheap no-op otherwise, so it can be called every frame.
   * Throws (AO freed) on a GL problem; the caller falls back like any other texture failure.
   */
  ensureAO(layers: CineLayer[]): void {
    if (!this.pack || (this.ao && !this.aoStale)) return;
    const wait = this.aoTouched + this.aoDelayMs - performance.now();
    if (this.ao && this.aoDelayMs > 0 && wait > 0) {
      if (!this.aoTimer) {
        this.aoTimer = setTimeout(() => { this.aoTimer = null; this.onAoDue?.(); }, Math.max(1, Math.ceil(wait)));
      }
      return;
    }
    if (this.aoTimer) { clearTimeout(this.aoTimer); this.aoTimer = null; }
    const gl = this.gl;
    const dims = this.dims();
    const half = aoDims(dims);
    const saved = this.saveState();
    const made: WebGLTexture[] = [];
    let fb: WebGLFramebuffer | null = null;
    const t0 = performance.now();
    try {
      this.bind();
      const { blur, ao } = this.compiled();
      const ping = this.texture3D(CINE_UNITS.ao, gl.RG16F, half, gl.RG, gl.HALF_FLOAT, null, gl.NEAREST);
      made.push(ping);
      const pong = this.texture3D(CINE_UNITS.ao, gl.RG16F, half, gl.RG, gl.HALF_FLOAT, null, gl.NEAREST);
      made.push(pong);
      // RGBA8 (RGB8 is not renderable): R occupancy, G hull, B brain mask (writeGate), A unused.
      const out = this.texture3D(CINE_UNITS.ao, gl.RGBA8, half, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
      made.push(out);
      fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      this.passState(half);
      gl.colorMask(true, true, true, true);
      // Pass 1 reads the pack (unit 14) and the TF atlas (unit 12).
      const { map, opt } = layerUniforms(layers);
      gl.useProgram(ao);
      gl.uniform1i(gl.getUniformLocation(ao, 'meridianPack'), CINE_UNITS.pack);
      gl.uniform1i(gl.getUniformLocation(ao, 'meridianTF'), CINE_UNITS.tf);
      gl.uniform1i(gl.getUniformLocation(ao, 'meridianLayers'), layers.length);
      gl.uniform4fv(gl.getUniformLocation(ao, 'meridianLayerMap[0]'), map);
      gl.uniform4fv(gl.getUniformLocation(ao, 'meridianLayerOpt[0]'), opt);
      gl.uniform3f(gl.getUniformLocation(ao, 'invAo'), 1 / half[0], 1 / half[1], 1 / half[2]);
      this.drawSlices(ao, ping, half[2]);
      // Three separable blur passes, ping-ponging through RG16F, the last one into the RG8 result.
      const blurPass = (input: WebGLTexture, output: WebGLTexture, axis: [number, number, number], clampInput: boolean) => {
        gl.useProgram(blur);
        gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
        gl.bindTexture(gl.TEXTURE_3D, input);
        gl.uniform1i(gl.getUniformLocation(blur, 'src'), CINE_UNITS.ao);
        gl.uniform1f(gl.getUniformLocation(blur, 'sigma'), 0); // program state is shared with the gradient bake
        gl.uniform1f(gl.getUniformLocation(blur, 'sigmaG'), 5.5);
        gl.uniform3i(gl.getUniformLocation(blur, 'axis'), ...axis);
        gl.uniform1i(gl.getUniformLocation(blur, 'clampInput'), clampInput ? 1 : 0);
        this.drawSlices(blur, output, half[2]);
      };
      blurPass(ping, pong, [1, 0, 0], true);
      blurPass(pong, ping, [0, 1, 0], false);
      blurPass(ping, out, [0, 0, 1], false);
      gl.finish();
      made.pop(); // `out` is kept
      if (this.ao) gl.deleteTexture(this.ao);
      this.ao = out;
      this.gateBound = false;
      this.writeGate(out, half);
      this.aoStale = false;
      this.stats.aoBakes++;
      this.stats.aoBakeMs.push(performance.now() - t0);
    } catch (e) {
      if (this.ao) gl.deleteTexture(this.ao);
      this.ao = null;
      throw e;
    } finally {
      if (fb) gl.deleteFramebuffer(fb);
      for (const t of made) gl.deleteTexture(t);
      this.restoreState(saved);
      this.bind();
    }
  }

  /** Frees the textures (pack, gradient, atlas); the compiled programs are kept for the next build. */
  release(): void {
    const gl = this.gl;
    if (!gl.isContextLost()) for (const t of [this.tf, this.pack, this.grad, this.ao, this.brick]) if (t) gl.deleteTexture(t);
    this.tf = this.pack = this.grad = this.ao = this.brick = null;
    this.gateBound = false; // the mask source is kept; the next AO bake writes it again
    this.freeTmp();
    this.aoStale = true;
    if (this.aoTimer) { clearTimeout(this.aoTimer); this.aoTimer = null; }
    this.brickStale = true;
    this.alphaKey = '';
    this.tissueKey = '';
    this.bytes = 0;
    this.brickBytes = 0;
    this.structure = '';
    this.keys = [];
  }

  /**
   * Sets (or clears, with null) the brain mask that gates tissue layers. The mask becomes a distance field
   * (gateDistanceField) on the CPU, then resampled on the GPU (the same `resampleInto` pass, affine = pack fraction -> mask fraction) into the
   * AO texture's B channel; it is written immediately when the AO exists, else by the next AO bake. Kept across
   * texture rebuilds until replaced or cleared.
   */
  setGateMask(mask: GateMaskInput | null): void {
    this.gateSrc = null;
    this.gateBound = false;
    if (mask && mask.dims.every(d => d >= 1) && mask.data.length >= mask.dims[0] * mask.dims[1] * mask.dims[2]) {
      const p = this.gatePrep;
      const same = p && p.data === mask.data && p.dims.every((d, i) => d === mask.dims[i])
        && (p.spacing === mask.spacing || (!!p.spacing && !!mask.spacing && p.spacing.every((v, i) => v === mask.spacing![i])));
      if (!same) {
        this.gatePrep = { data: mask.data, dims: mask.dims, spacing: mask.spacing, out: gateDistanceField(mask.data, mask.dims, mask.spacing ?? [1, 1, 1]) };
      }
      this.gateSrc = { data: this.gatePrep!.out, dims: mask.dims, affine: mask.affine };
    }
    if (!this.ao || this.gl.isContextLost()) return;
    if (!this.gateSrc) return; // B is unused without a mask (the shader peels instead)
    const gl = this.gl;
    const saved = this.saveState();
    try {
      this.writeGate(this.ao, aoDims(this.dims()));
    } finally {
      this.restoreState(saved);
      this.bind();
    }
  }

  /** Resamples the prepared mask into `target`'s B channel (an RGBA8 half-res AO texture). A GL failure only costs the mask. */
  private writeGate(target: WebGLTexture, half: [number, number, number]): void {
    const g = this.gateSrc;
    if (!g) return;
    try {
      const affine = typeof g.affine === 'function' ? g.affine() : g.affine;
      if (!affine) { this.gateBound = false; return; }
      this.gl.pixelStorei(this.gl.UNPACK_ALIGNMENT, 1);
      this.resampleTo(target, [false, false, true, false], g.data, g.dims, affine, false, half);
      this.gateBound = true;
      this.stats.gateWrites++;
    } catch (e) {
      console.error('[cine] brain-mask gate unavailable, gating by peel instead:', e);
      this.gateBound = false;
    }
  }

  /** release() plus the programs; the host is done with this context. */
  destroy(): void {
    this.gateSrc = null;
    this.gatePrep = null;
    this.release();
    if (this.programs && !this.gl.isContextLost()) {
      for (const p of Object.values(this.programs)) this.gl.deleteProgram(p);
    }
    this.programs = null;
  }

  private dims(): [number, number, number] {
    const [x, y, z] = this.structure.split('|')[0].split('x').map(Number);
    return [x, y, z];
  }

  /** Permutes the layer on the CPU, uploads it in its own grid and resamples it into pack channel `c` on the GPU. */
  private writeChannel(nv: any, layer: CineLayer, c: number, dims: [number, number, number]): void {
    const gl = this.gl;
    const own = permuteToRAS(layer);
    const affine = layer.index === 0 ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] : (overlayAffine(nv, layer.volume) ?? [0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5]);
    this.resampleInto(c, own.data, own.dims, affine, layer.discrete, dims);
  }

  /**
   * Background layer only (its grid is the pack's): repacks the voxels of `box` (grown by one) and nothing else.
   * Returns the region written, or null (caller does the full write) when the box is unusable or the GL work failed.
   */
  private writeChannelBox(layer: CineLayer, box: CarveBox, dims: [number, number, number]): CarveBox | null {
    try {
      const vd = (layer.volume.dimsRAS as number[]).slice(1, 4);
      if (vd[0] !== dims[0] || vd[1] !== dims[1] || vd[2] !== dims[2] || !validBox(box, dims)) return null;
      const e = growBox(box, dims, 4);
      const own = permuteToRAS(layer, e);
      this.resampleInto(0, own.data, own.dims, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], layer.discrete, dims, e);
      return e;
    } catch {
      return null;
    }
  }

  /**
   * GPU resample of `data` (a layer in its own grid) into one pack channel. Exposed for the oracle test.
   * With `box` (inclusive, in the pack grid) `data` is that sub-box of an identity-mapped layer: only its pixels are drawn.
   */
  resampleInto(c: number, data: Float32Array, srcDims: [number, number, number], m: number[], discrete: boolean, dims: [number, number, number], box?: CarveBox): void {
    this.resampleTo(this.pack!, [c === 0, c === 1, c === 2, c === 3], data, srcDims, m, discrete, dims, box);
  }

  /** resampleInto's pass with the target texture and channel mask chosen by the caller. */
  private resampleTo(target: WebGLTexture, mask: [boolean, boolean, boolean, boolean], data: Float32Array, srcDims: [number, number, number], m: number[], discrete: boolean, dims: [number, number, number], box?: CarveBox): void {
    if (box) {
      // pack fraction -> sub-box fraction: texel centres line up, so linear and nearest give the full pass's values
      const [bx, by, bz] = srcDims;
      m = [dims[0] / bx, 0, 0, -box.min[0] / bx, 0, dims[1] / by, 0, -box.min[1] / by, 0, 0, dims[2] / bz, -box.min[2] / bz];
    }
    const gl = this.gl;
    const { resample } = this.compiled();
    const src = this.texture3D(CINE_UNITS.ao, gl.R16F, srcDims, gl.RED, gl.FLOAT, data, discrete ? gl.NEAREST : gl.LINEAR);
    const fb = gl.createFramebuffer()!;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      this.passState(dims);
      gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
      gl.useProgram(resample);
      gl.uniform1i(gl.getUniformLocation(resample, 'src'), CINE_UNITS.ao);
      gl.uniform1i(gl.getUniformLocation(resample, 'discrete'), discrete ? 1 : 0);
      gl.uniform3f(gl.getUniformLocation(resample, 'invBg'), 1 / dims[0], 1 / dims[1], 1 / dims[2]);
      gl.uniform4f(gl.getUniformLocation(resample, 'row0'), m[0], m[1], m[2], m[3]);
      gl.uniform4f(gl.getUniformLocation(resample, 'row1'), m[4], m[5], m[6], m[7]);
      gl.uniform4f(gl.getUniformLocation(resample, 'row2'), m[8], m[9], m[10], m[11]);
      this.drawSlices(resample, target, dims[2], box);
    } finally {
      gl.colorMask(true, true, true, true);
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(src);
    }
  }

  private compiled(): Programs {
    if (!this.programs) {
      const made: Partial<Programs> = {};
      try {
        made.blur = this.program(BLUR_FRAG);
        made.grad = this.program(GRAD_FRAG);
        made.resample = this.program(RESAMPLE_FRAG);
        made.ao = this.program(AO_FRAG);
        made.brick = this.program(BRICK_FRAG);
      } catch (e) {
        for (const p of Object.values(made)) this.gl.deleteProgram(p as WebGLProgram);
        throw e;
      }
      this.programs = made as Programs;
    }
    return this.programs;
  }

  private passState(dims: [number, number, number]): void {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, dims[0], dims[1]);
    gl.bindVertexArray(null);
  }

  /** Draws one full-screen triangle per slice of `target` with the program already set up (only `box` of it when given). */
  private drawSlices(program: WebGLProgram, target: WebGLTexture, depth: number, box?: CarveBox): void {
    const gl = this.gl;
    const slice = gl.getUniformLocation(program, 'slice');
    if (box) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(box.min[0], box.min[1], box.max[0] - box.min[0] + 1, box.max[1] - box.min[1] + 1);
    } else gl.disable(gl.SCISSOR_TEST);
    const z0 = box ? box.min[2] : 0, z1 = box ? box.max[2] : depth - 1;
    for (let z = z0; z <= z1; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, target, 0, z);
      if (z === z0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('cine framebuffer incomplete');
      gl.uniform1i(slice, z);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  private texture3D(unit: number, internal: number, dims: number[], format: number, type: number, data: ArrayBufferView | null, filter: number): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texImage3D(gl.TEXTURE_3D, 0, internal, dims[0], dims[1], dims[2], 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, filter);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    return t;
  }

  private atlas(layers: CineLayer[]): WebGLTexture {
    const gl = this.gl;
    const rows = new Uint8Array(256 * CINE_MAX_LAYERS * 4);
    layers.forEach((l, i) => rows.set(Array.prototype.slice.call(l.lut, 0, 1024), i * 1024));
    const t = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.tf);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, CINE_MAX_LAYERS, 0, gl.RGBA, gl.UNSIGNED_BYTE, rows);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  private freeTmp(): void {
    if (this.tmp && !this.gl.isContextLost()) for (const t of this.tmp) this.gl.deleteTexture(t);
    this.tmp = null;
    this.tmpBytes = 0;
  }

  /**
   * Partial gradient after a box edit of the background. Each pass is recomputed over the region the next one reads
   * (blur radius 4 per axis, central difference 1), so nothing outside it is written and the rest stays valid.
   * Falls back (false) on any failure; the caller then redoes the whole gradient.
   */
  private gradientBox(dims: [number, number, number], spacing: number[], box: CarveBox): boolean {
    try {
      if (!validBox(box, dims)) return false;
      if (gradientBlurPlan(spacing)) return false; // wide anisotropic kernel: margins differ per axis, redo it all
      if (!this.tmp) {
        const gl = this.gl;
        const mk = () => this.texture3D(CINE_UNITS.ao, gl.R16F, dims, gl.RED, gl.HALF_FLOAT, null, gl.NEAREST);
        const ping = mk();
        this.tmp = [ping, mk()];
        this.tmpBytes = dims[0] * dims[1] * dims[2] * 2 * 2;
      }
      const g = (b: CarveBox, m: [number, number, number]) => growBox(b, dims, m);
      const out = g(box, [7, 7, 7]); // grad voxels depending on the box (blur radius 6 + central diff 1)
      const r3 = g(out, [1, 1, 1]); // z-blurred values the gradient reads
      const r2 = g(r3, [0, 0, 6]); // y-blurred values the z blur reads
      const r1 = g(r2, [0, 6, 0]); // x-blurred values the y blur reads
      this.gradient(dims, spacing, [r1, r2, r3, out]);
      return true;
    } catch {
      this.freeTmp();
      return false;
    }
  }

  /** Smoothed gradient of the background channel into the existing RGBA8 gradient texture (`regions`: per-pass boxes, see gradientBox). */
  private gradient(dims: [number, number, number], spacing: number[], regions?: CarveBox[]): void {
    const gl = this.gl;
    const { blur, grad } = this.compiled();
    const made: WebGLTexture[] = [];
    let fb: WebGLFramebuffer | null = null;
    // Source on unit 13; the previous pass's output is bound as a plain texture.
    const run = (program: WebGLProgram, input: WebGLTexture | null, output: WebGLTexture, pass: number, set: () => void) => {
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
      gl.bindTexture(gl.TEXTURE_3D, input);
      gl.uniform1i(gl.getUniformLocation(program, 'src'), CINE_UNITS.ao);
      set();
      this.drawSlices(program, output, dims[2], regions?.[pass]);
    };
    try {
      let ping: WebGLTexture, pong: WebGLTexture;
      if (regions && this.tmp) [ping, pong] = this.tmp;
      else {
        ping = this.texture3D(CINE_UNITS.ao, gl.R16F, dims, gl.RED, gl.HALF_FLOAT, null, gl.NEAREST);
        made.push(ping);
        pong = this.texture3D(CINE_UNITS.ao, gl.R16F, dims, gl.RED, gl.HALF_FLOAT, null, gl.NEAREST);
        made.push(pong);
      }
      fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      this.passState(dims);
      gl.colorMask(true, true, true, true);
      const plan = gradientBlurPlan(spacing);
      const axisOf = (a: [number, number, number], clampInput: boolean) => () => {
        gl.uniform1f(gl.getUniformLocation(blur, 'sigma'), plan ? plan.sigma[a.indexOf(1)] : 0);
        gl.uniform1f(gl.getUniformLocation(blur, 'sigmaG'), 0);
        gl.uniform3i(gl.getUniformLocation(blur, 'axis'), ...a);
        gl.uniform1i(gl.getUniformLocation(blur, 'clampInput'), clampInput ? 1 : 0);
      };
      run(blur, this.pack, ping, 0, axisOf([1, 0, 0], true));
      run(blur, ping, pong, 1, axisOf([0, 1, 0], false));
      run(blur, pong, ping, 2, axisOf([0, 0, 1], false));
      // Relative to the smallest voxel so the normal is physical on anisotropic grids.
      const smallest = Math.min(...spacing.map(s => (s > 0 ? s : 1)));
      const inv = spacing.map(s => smallest / (s > 0 ? s : 1)) as [number, number, number];
      run(grad, ping, this.grad!, 3, () => gl.uniform3f(gl.getUniformLocation(grad, 'invSpacing'), ...inv));
    } finally {
      if (fb) gl.deleteFramebuffer(fb);
      for (const t of made) gl.deleteTexture(t);
      gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
      gl.bindTexture(gl.TEXTURE_3D, null);
    }
  }

  private program(fragment: string): WebGLProgram {
    const gl = this.gl;
    const vs = compile(gl, gl.VERTEX_SHADER, GRAD_VERT);
    let fs: WebGLShader | null = null;
    try {
      fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
    } catch (e) {
      gl.deleteShader(vs);
      throw e;
    }
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`cine program: ${log}`);
    }
    return program;
  }

  /** GL state the build touches, so NiiVue finds everything as it left it. */
  private saveState() {
    const gl = this.gl;
    return {
      active: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
      fb: gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      viewport: gl.getParameter(gl.VIEWPORT) as Int32Array,
      program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
      unpack: gl.getParameter(gl.UNPACK_ALIGNMENT) as number,
      flipY: gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean,
      blend: gl.isEnabled(gl.BLEND), depth: gl.isEnabled(gl.DEPTH_TEST), cull: gl.isEnabled(gl.CULL_FACE), scissor: gl.isEnabled(gl.SCISSOR_TEST),
      scissorBox: gl.getParameter(gl.SCISSOR_BOX) as Int32Array | null,
      colorMask: gl.getParameter(gl.COLOR_WRITEMASK) as boolean[],
      tex2d: [CINE_UNITS.tf].map(u => (gl.activeTexture(gl.TEXTURE0 + u), gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null)),
      tex3d: [CINE_UNITS.pack, CINE_UNITS.grad, CINE_UNITS.ao, CINE_UNITS.brick].map(u => (gl.activeTexture(gl.TEXTURE0 + u), gl.getParameter(gl.TEXTURE_BINDING_3D) as WebGLTexture | null)),
    };
  }

  private restoreState(s: ReturnType<LayerTextures['saveState']>) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
    gl.useProgram(s.program);
    gl.bindVertexArray(s.vao);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, s.unpack);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, s.flipY);
    for (const [cap, on] of [[gl.BLEND, s.blend], [gl.DEPTH_TEST, s.depth], [gl.CULL_FACE, s.cull], [gl.SCISSOR_TEST, s.scissor]] as const) {
      if (on) gl.enable(cap); else gl.disable(cap);
    }
    if (s.scissorBox) gl.scissor(s.scissorBox[0], s.scissorBox[1], s.scissorBox[2], s.scissorBox[3]);
    gl.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3]);
    // A texture this pass replaced (and deleted) is not rebound; bind() puts the new one back.
    const live = (t: WebGLTexture | null) => (t && gl.isTexture(t) ? t : null);
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.tf);
    gl.bindTexture(gl.TEXTURE_2D, live(s.tex2d[0]));
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.pack);
    gl.bindTexture(gl.TEXTURE_3D, live(s.tex3d[0]));
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.grad);
    gl.bindTexture(gl.TEXTURE_3D, live(s.tex3d[1]));
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.ao);
    gl.bindTexture(gl.TEXTURE_3D, live(s.tex3d[2]));
    gl.activeTexture(gl.TEXTURE0 + CINE_UNITS.brick);
    gl.bindTexture(gl.TEXTURE_3D, live(s.tex3d[3]));
    gl.activeTexture(s.active);
  }
}
