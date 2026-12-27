// Thin shim between our typed code and NiiVue's `any`-typed surface.
//
// Everything we touch on the Niivue / NVImage objects is named here so we can
// see at a glance which APIs we depend on. If a name is undocumented or fragile
// it's flagged in the comment.

import type { Vec3, VolumeDims, VolumeRef } from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NiivueLike = any;

export interface Pane3D {
  /** CSS-pixel rect of the 3D pane. */
  cssRect: { left: number; top: number; width: number; height: number };
  /** Device-pixel [left, top, width, height] as NiiVue stores it. */
  devLtwh: [number, number, number, number];
}

/**
 * Locate the 3D render pane (axCorSag === 4) in NiiVue's screenSlices array.
 * Returns null if the layout has no 3D pane (e.g. pure multiplanar).
 */
export function find3DPane(nv: NiivueLike): Pane3D | null {
  const slices = nv?.screenSlices;
  if (!Array.isArray(slices)) return null;
  // Use actual canvas-to-CSS ratio so this stays correct regardless of
  // forceDevicePixelRatio or window.devicePixelRatio. Divide by the
  // *fractional* CSS width (getBoundingClientRect), not the integer
  // clientWidth — mouse coordinates (cssCoords) are also derived from
  // getBoundingClientRect, so using clientWidth here introduces a
  // sub-pixel rounding mismatch that compounds into a visible rightward
  // drift on displays with fractional OS scale factors.
  const canvas = nv?.canvas as HTMLCanvasElement | undefined;
  const rectWidth = canvas?.getBoundingClientRect().width ?? 0;
  const dpr = (canvas && rectWidth > 0)
    ? canvas.width / rectWidth
    : (window.devicePixelRatio || 1);
  for (const s of slices) {
    if (!s || !s.leftTopWidthHeight) continue;
    const orientation = s.axCorSag ?? s.sliceType;
    if (orientation !== 4) continue;
    const ltwh = s.leftTopWidthHeight as [number, number, number, number];
    return {
      cssRect: { left: ltwh[0] / dpr, top: ltwh[1] / dpr, width: ltwh[2] / dpr, height: ltwh[3] / dpr },
      devLtwh: [ltwh[0], ltwh[1], ltwh[2], ltwh[3]],
    };
  }
  return null;
}

/**
 * Get the MVP matrix used by NiiVue when rendering the 3D pane. NiiVue's
 * calculateMvpMatrix signature is undocumented in its public types but its
 * shape is stable across 0.6x: (clip, leftTopWidthHeight, azimuth, elevation)
 * returning either `[mvp, modelMtx, normalMtx]` or just the MVP itself.
 */
export function getMvpFor3DPane(nv: NiivueLike, pane: Pane3D): Float32Array | Float64Array | null {
  // viewerDepth's endoscope wrapper widens the far plane; picking wants NiiVue's own matrix.
  const calc = (nv as any).__meridianRawMvp ?? nv.calculateMvpMatrix?.bind(nv);
  if (typeof calc !== 'function') return null;
  const az = nv.scene?.renderAzimuth ?? 220;
  const el = nv.scene?.renderElevation ?? 15;
  const r = calc(null, pane.devLtwh, az, el);
  if (Array.isArray(r) && r[0]) return r[0];
  if (r && (r as Float32Array).length >= 16) return r as Float32Array;
  return null;
}

/**
 * Wrap a NiiVue NVImage in our VolumeRef contract. We keep references to
 * both the original buffer (deep-copied once) and the live render buffer
 * that NiiVue owns; carving mutates the live buffer and calls
 * `nv.updateGLVolume()` so the texture is re-uploaded.
 */
export function wrapVolume(nv: NiivueLike, volIndex = 0): VolumeRef | null {
  const v = nv?.volumes?.[volIndex];
  if (!v) return null;
  const hdr = v.hdr ?? {};
  const nativeDim: [number, number, number] = [
    (hdr.dims?.[1] ?? hdr.dim?.[1] ?? 1) | 0,
    (hdr.dims?.[2] ?? hdr.dim?.[2] ?? 1) | 0,
    (hdr.dims?.[3] ?? hdr.dim?.[3] ?? 1) | 0,
  ];
  const nativePix: Vec3 = [
    Math.abs(hdr.pixDims?.[1] ?? hdr.pixdim?.[1] ?? 1) || 1,
    Math.abs(hdr.pixDims?.[2] ?? hdr.pixdim?.[2] ?? 1) || 1,
    Math.abs(hdr.pixDims?.[3] ?? hdr.pixdim?.[3] ?? 1) || 1,
  ];

  // RAS dims — what convertMM2Frac and drawBitmap use. Fall back to native.
  const rasDimArr: number[] = Array.isArray(v.dimsRAS) && v.dimsRAS.length >= 4
    ? [v.dimsRAS[1] | 0, v.dimsRAS[2] | 0, v.dimsRAS[3] | 0]
    : [...nativeDim];
  const dims: VolumeDims = { nx: rasDimArr[0], ny: rasDimArr[1], nz: rasDimArr[2] };

  // permRAS: which native axis (signed; sign = flip) maps to each RAS axis.
  // Identity = [1, 2, 3]. Some volumes have flips or permutations.
  const perm: [number, number, number] = Array.isArray(v.permRAS) && v.permRAS.length === 3
    ? [v.permRAS[0] | 0, v.permRAS[1] | 0, v.permRAS[2] | 0]
    : [1, 2, 3];

  const rasToNativeIndex = buildRasToNativeIndex(rasDimArr, nativeDim, perm);

  // RAS-axis spacing: pick the native pixDim for the axis that contributes
  // to each RAS axis, so the brush radius stays isotropic in mm.
  const pixDimsMm: Vec3 = [
    nativePix[Math.abs(perm[0]) - 1],
    nativePix[Math.abs(perm[1]) - 1],
    nativePix[Math.abs(perm[2]) - 1],
  ];

  const live: ArrayBufferView = v.img;
  const Ctor = (live as any).constructor as new (n: number) => ArrayBufferView;
  const original = new Ctor(live.byteLength / (live as any).BYTES_PER_ELEMENT);
  (original as any).set(live as any);

  return {
    id: v.id ?? v.name ?? `vol${volIndex}`,
    dims,
    pixDimsMm,
    originalImg: original,
    liveImg: live,
    backgroundValue: pickBackgroundValue(v, live),
    rasToNativeIndex,
    mm2frac: pickMm2Frac(v, dims, pixDimsMm, hdr),
    frac2mm: pickFrac2Mm(v, dims, pixDimsMm, hdr),
  };
}

/**
 * Pre-compute the flat-index permutation so writing a "deleted" voxel into
 * `liveImg` actually lands at the same physical location as the same
 * coordinate in the mask / drawing bitmap.
 *
 * For each RAS voxel (iR, jR, kR) we resolve the corresponding native
 * (iN, jN, kN) using `permRAS` (signed: negative entries flip the axis).
 */
function buildRasToNativeIndex(
  rasDim: number[], nativeDim: [number, number, number], perm: [number, number, number],
): Uint32Array {
  const [nxR, nyR, nzR] = rasDim;
  const total = nxR * nyR * nzR;
  const out = new Uint32Array(total);

  // axisR -> native axis index (0/1/2) and whether to flip
  const axN: [number, number, number] = [Math.abs(perm[0]) - 1, Math.abs(perm[1]) - 1, Math.abs(perm[2]) - 1];
  const flip: [boolean, boolean, boolean] = [perm[0] < 0, perm[1] < 0, perm[2] < 0];
  const [nxN, nyN, nzN] = nativeDim;
  const strideN = [1, nxN, nxN * nyN];

  const ras = [0, 0, 0];
  const nat = [0, 0, 0];
  let idxR = 0;
  for (let kR = 0; kR < nzR; kR++) {
    ras[2] = kR;
    for (let jR = 0; jR < nyR; jR++) {
      ras[1] = jR;
      for (let iR = 0; iR < nxR; iR++) {
        ras[0] = iR;
        // Place each RAS coord into the native axis it maps to.
        for (let r = 0; r < 3; r++) {
          const a = axN[r];
          const dimA = [nxN, nyN, nzN][a];
          nat[a] = flip[r] ? (dimA - 1 - ras[r]) : ras[r];
        }
        out[idxR++] = nat[0] * strideN[0] + nat[1] * strideN[1] + nat[2] * strideN[2];
      }
    }
  }
  return out;
}

/**
 * Pick a sentinel voxel value that NiiVue's stock volume-render shader will
 * clip to alpha=0 under `isAlphaClipDark: true`.
 *
 * IMPORTANT — we deliberately do NOT use NaN here. NaN propagates through
 * the shader's `clamp((v - cal_min) / (cal_max - cal_min), 0, 1)` and most
 * GPUs return 1.0 from `clamp(NaN, …)`, which renders the carved voxel as
 * the **brightest** value in the colormap (i.e. solid white), not a void.
 *
 * Strategy:
 *   - Float / signed-int: use a finite value far below cal_min so the
 *     shader's normalization clamps to 0 and alphaClipDark fully clips it.
 *   - Unsigned-int: clamp to 0 and hope alphaClipDark clips at the lowest
 *     value. If your dataset shows a dark blob instead of a hole, the only
 *     fix without a custom shader is to raise cal_min in the viewer.
 */
/**
 * `value` as `img` would hold it after a write: Float32 rounds, integer arrays wrap or clamp exactly as the
 * assignment does, Float64 is exact. The watchdog's "canary reverted" test must compare against this, never the
 * raw sentinel (calMin - range * 1e6 is not a float32).
 */
export function storedValueOf(img: ArrayBufferView | { constructor: unknown }, value: number): number {
  const Ctor = (img as { constructor: new (n: number) => { [k: number]: number } }).constructor;
  try {
    const t = new Ctor(1);
    t[0] = value;
    return t[0];
  } catch {
    return value;
  }
}

function pickBackgroundValue(v: any, live: ArrayBufferView): number {
  return storedValueOf(live, pickRawBackgroundValue(v, live));
}

function pickRawBackgroundValue(v: any, live: ArrayBufferView): number {
  const calMin = Number.isFinite(v?.cal_min) ? Number(v.cal_min) : 0;
  const calMax = Number.isFinite(v?.cal_max) ? Number(v.cal_max) : 255;
  const range = Math.max(1, calMax - calMin);
  const ctor = (live as any).constructor;

  if (ctor === Float32Array || ctor === Float64Array) {
    // Far below cal_min — large finite negative, never NaN/Inf.
    return calMin - range * 1e6;
  }
  if (ctor === Int16Array) return -32768;
  if (ctor === Int8Array) return -128;
  if (ctor === Int32Array) return -2147483648;
  // Unsigned types: 0 is the floor.
  return 0;
}

/**
 * Best-effort: ensure the renderer is configured to clip dark voxels so our
 * sentinel actually disappears. Called once per controller attach.
 */
export function configureAlphaClip(nv: NiivueLike): void {
  try {
    if (nv?.opts && nv.opts.isAlphaClipDark !== true) {
      nv.opts.isAlphaClipDark = true;
    }
  } catch {
    // Non-fatal; the project init already sets this flag.
  }
}

/**
 * Push our voxel mask into NiiVue's drawing layer so 2D slices show the
 * resection region and the user gets save/undo from NiiVue's drawing pipeline.
 *
 * NOTE: NiiVue's drawBitmap is a Uint8Array of size nx*ny*nz. createEmptyDrawing
 * allocates it lazily. refreshDrawing(true) re-uploads the texture.
 */
export function mirrorMaskToDrawing(
  nv: NiivueLike,
  mask: Uint8Array,
  penValue = 1,
  edgeWrites?: Iterable<[number, unknown]>,
): void {
  if (!nv) return;
  try {
    if (typeof nv.createEmptyDrawing === 'function' && !nv.drawBitmap) {
      nv.createEmptyDrawing();
    }
    const dst: Uint8Array | undefined = nv.drawBitmap;
    if (!dst || dst.length !== mask.length) return;
    // Binary mask (solid core).
    for (let i = 0; i < mask.length; i++) dst[i] = mask[i] ? penValue : 0;
    // Feathered-edge voxels are tracked in a separate map, not in `mask`.
    // Include them here so "mark-only" mode paints the *same* region that
    // "carve" mode would visually remove — otherwise the marks read smaller
    // than the carved volume because the soft band is missing.
    if (edgeWrites) {
      for (const entry of edgeWrites) {
        const idx = entry[0] | 0;
        if (idx >= 0 && idx < dst.length) dst[idx] = penValue;
      }
    }
    if (typeof nv.refreshDrawing === 'function') nv.refreshDrawing(true);
  } catch {
    // Drawing layer is a "nice-to-have" — never let it break the main carve path.
  }
}

export function redraw(nv: NiivueLike): void {
  nv?.updateGLVolume?.();
  nv?.drawScene?.();
}

// ---------------------------------------------------------------------------
// Coordinate adapters
//
// NiiVue's NVImage API has shifted across releases; depending on version we
// see `mm2frac` / `frac2mm`, or `convertMM2Frac` / `convertFrac2MM`, or only
// `vox2mm` / `mm2vox`. We probe in order of preference, then fall back to a
// direct affine using the NIfTI sform/qform stored on `hdr`. The fallback is
// matrix-based (not axis-aligned), so oblique acquisitions still map correctly.
// ---------------------------------------------------------------------------

type Mat4 = number[]; // row-major 4x4

function pickMm2Frac(v: any, dims: VolumeDims, pix: Vec3, hdr: any): (mm: Vec3) => Vec3 {
  // `isForceSliceMM=true` is REQUIRED here. NiiVue's mm2frac/convertMM2Frac
  // default to `false`, which resolves through `frac2mmOrtho` — an
  // axis-aligned approximation of the volume's affine. For an oblique
  // acquisition (sform not plumb-aligned) that approximation diverges from
  // the true sform (`matRAS`) by the oblique angle, so ray-marched picks
  // land off by exactly that rotation while everything using the true
  // affine (NiiVue's own 3D crosshair, via frac2mm's isSliceMM=true default)
  // stays correct. `true` forces the same matRAS-based path crosshairs use.
  if (typeof v.mm2frac === 'function') return (mm) => arr3(v.mm2frac(mm, 0, true));
  if (typeof v.convertMM2Frac === 'function') return (mm) => arr3(v.convertMM2Frac(mm, true));
  if (typeof v.mm2vox === 'function') {
    return (mm) => {
      const vox = v.mm2vox(mm);
      return [
        vox[0] / Math.max(dims.nx - 1, 1),
        vox[1] / Math.max(dims.ny - 1, 1),
        vox[2] / Math.max(dims.nz - 1, 1),
      ];
    };
  }
  const inv = invertAffine(buildAffine(hdr, pix));
  return (mm) => {
    const vx = inv[0] * mm[0] + inv[1] * mm[1] + inv[2]  * mm[2] + inv[3];
    const vy = inv[4] * mm[0] + inv[5] * mm[1] + inv[6]  * mm[2] + inv[7];
    const vz = inv[8] * mm[0] + inv[9] * mm[1] + inv[10] * mm[2] + inv[11];
    return [
      vx / Math.max(dims.nx - 1, 1),
      vy / Math.max(dims.ny - 1, 1),
      vz / Math.max(dims.nz - 1, 1),
    ];
  };
}

function pickFrac2Mm(v: any, dims: VolumeDims, pix: Vec3, hdr: any): (f: Vec3) => Vec3 {
  // Same isForceSliceMM=true requirement as pickMm2Frac — must be the exact
  // inverse of that function's transform (both matRAS-based) or the two
  // would disagree for oblique acquisitions.
  if (typeof v.frac2mm === 'function') return (f) => arr3(v.frac2mm(f, 0, true));
  if (typeof v.convertFrac2MM === 'function') return (f) => arr3(v.convertFrac2MM(f, true));
  if (typeof v.vox2mm === 'function') {
    return (f) => arr3(v.vox2mm([
      f[0] * Math.max(dims.nx - 1, 1),
      f[1] * Math.max(dims.ny - 1, 1),
      f[2] * Math.max(dims.nz - 1, 1),
    ]));
  }
  const A = buildAffine(hdr, pix);
  return (f) => {
    const i = f[0] * Math.max(dims.nx - 1, 1);
    const j = f[1] * Math.max(dims.ny - 1, 1);
    const k = f[2] * Math.max(dims.nz - 1, 1);
    return [
      A[0] * i + A[1] * j + A[2]  * k + A[3],
      A[4] * i + A[5] * j + A[6]  * k + A[7],
      A[8] * i + A[9] * j + A[10] * k + A[11],
    ];
  };
}

function arr3(x: ArrayLike<number>): Vec3 { return [x[0], x[1], x[2]]; }

/** Voxel-to-mm affine from sform if present, else qform-ish, else diag(pixDim). */
function buildAffine(hdr: any, pix: Vec3): Mat4 {
  // sform_code > 0 → use srow_*
  if ((hdr?.sform_code ?? 0) > 0 && hdr.srow_x && hdr.srow_y && hdr.srow_z) {
    return [
      hdr.srow_x[0], hdr.srow_x[1], hdr.srow_x[2], hdr.srow_x[3],
      hdr.srow_y[0], hdr.srow_y[1], hdr.srow_y[2], hdr.srow_y[3],
      hdr.srow_z[0], hdr.srow_z[1], hdr.srow_z[2], hdr.srow_z[3],
      0, 0, 0, 1,
    ];
  }
  // Diagonal fallback with qoffset translation.
  const ox = hdr?.qoffset_x ?? 0, oy = hdr?.qoffset_y ?? 0, oz = hdr?.qoffset_z ?? 0;
  return [
    pix[0], 0, 0, ox,
    0, pix[1], 0, oy,
    0, 0, pix[2], oz,
    0, 0, 0, 1,
  ];
}

function invertAffine(m: Mat4): Mat4 {
  // Invert the 3x3 rotation/scale, then transform the translation.
  const a = m[0],  b = m[1],  c = m[2];
  const d = m[4],  e = m[5],  f = m[6];
  const g = m[8],  h = m[9],  i = m[10];
  const det = a*(e*i - f*h) - b*(d*i - f*g) + c*(d*h - e*g);
  if (Math.abs(det) < 1e-12) {
    return [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  }
  const invDet = 1 / det;
  const r00 = (e*i - f*h) * invDet;
  const r01 = (c*h - b*i) * invDet;
  const r02 = (b*f - c*e) * invDet;
  const r10 = (f*g - d*i) * invDet;
  const r11 = (a*i - c*g) * invDet;
  const r12 = (c*d - a*f) * invDet;
  const r20 = (d*h - e*g) * invDet;
  const r21 = (b*g - a*h) * invDet;
  const r22 = (a*e - b*d) * invDet;
  const tx = -(r00 * m[3] + r01 * m[7] + r02 * m[11]);
  const ty = -(r10 * m[3] + r11 * m[7] + r12 * m[11]);
  const tz = -(r20 * m[3] + r21 * m[7] + r22 * m[11]);
  return [
    r00, r01, r02, tx,
    r10, r11, r12, ty,
    r20, r21, r22, tz,
    0, 0, 0, 1,
  ];
}
