// Resection carve for the glass surfaces: the RAS mask lives in its own R8 3D texture that the glass fragment
// shader samples (discard inside carved voxels). Only the changed slab is re-uploaded when the owner knows it.

/**
 * Texture unit of the carve mask. NiiVue 0.69 touches units 0-3, 5-9 and 10 (draw smooth / blend) and the cine program 11-15;
 * unit 4 is only its 2D thumbnail texture, a different binding target from this 3D texture, so the two never collide.
 */
export const CARVE_UNIT = 4;

/** Inclusive voxel box in the mask's RAS grid. */
export interface CarveBox { min: [number, number, number]; max: [number, number, number] }

/** The resection mask as the glass pass needs it (RAS-ordered Uint8, one byte per voxel, nonzero = carved). */
export interface GlassCarve {
  mask: Uint8Array;
  /** RAS dims of the mask grid. */
  dims: [number, number, number];
  /** mm -> texture fraction of that grid (affine). */
  mm2frac: (mm: [number, number, number]) => ArrayLike<number>;
  /** Bumped by the owner whenever the mask changed; the texture is updated on the next glass draw. */
  version: number;
  /** Voxels changed since the previous version; absent = unknown (full upload). setGlassCarve merges unuploaded versions. */
  dirty?: CarveBox;
}

export function mergeBox(a: CarveBox, b: CarveBox): CarveBox {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/** Dirty region of two successive changes: unknown (undefined) wins. */
export function mergeDirty(a: CarveBox | undefined, b: CarveBox | undefined): CarveBox | undefined {
  return a && b ? mergeBox(a, b) : undefined;
}

/** Voxel box of RAS flat indices. */
export function boxOfIndices(indices: ArrayLike<number>, dims: [number, number, number]): CarveBox | null {
  const [nx, ny] = dims;
  let box: CarveBox | null = null;
  for (let n = 0; n < indices.length; n++) {
    const r = indices[n];
    const i = r % nx, j = Math.floor(r / nx) % ny, k = Math.floor(r / (nx * ny));
    if (!box) box = { min: [i, j, k], max: [i, j, k] };
    else {
      if (i < box.min[0]) box.min[0] = i; else if (i > box.max[0]) box.max[0] = i;
      if (j < box.min[1]) box.min[1] = j; else if (j > box.max[1]) box.max[1] = j;
      if (k < box.min[2]) box.min[2] = k; else if (k > box.max[2]) box.max[2] = k;
    }
  }
  return box;
}

/** Voxel box (one voxel of margin, clamped) around balls of `radiusMm` at the given mm centres. */
export function boxOfBalls(
  mm2frac: GlassCarve['mm2frac'], dims: [number, number, number], centres: [number, number, number][], radiusMm: number,
): CarveBox {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const c of centres) {
    for (let corner = 0; corner < 8; corner++) {
      const f = mm2frac([c[0] + (corner & 1 ? radiusMm : -radiusMm), c[1] + (corner & 2 ? radiusMm : -radiusMm), c[2] + (corner & 4 ? radiusMm : -radiusMm)]);
      for (let a = 0; a < 3; a++) { const v = f[a] * dims[a] - 0.5; if (v < lo[a]) lo[a] = v; if (v > hi[a]) hi[a] = v; }
    }
  }
  const clamp = (v: number, a: number) => Math.min(dims[a] - 1, Math.max(0, v));
  return {
    min: [0, 1, 2].map(a => clamp(Math.floor(lo[a]) - 1, a)) as CarveBox['min'],
    max: [0, 1, 2].map(a => clamp(Math.ceil(hi[a]) + 1, a)) as CarveBox['max'],
  };
}

/** Column-major mat4 taking a mm position to the carve texture coordinate (mm2frac is affine: sample it at 4 points). */
export function carveMatrix(mm2frac: GlassCarve['mm2frac']): Float32Array {
  const o = mm2frac([0, 0, 0]);
  const m = new Float32Array(16);
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]].forEach((e, c) => {
    const f = mm2frac(e as [number, number, number]);
    for (let r = 0; r < 3; r++) m[c * 4 + r] = f[r] - o[r];
  });
  for (let r = 0; r < 3; r++) m[12 + r] = o[r];
  m[15] = 1;
  return m;
}

/**
 * Upload `box` of the mask (0/1 scaled to 0/255 so linear filtering thresholds at 0.5) with one texSubImage3D.
 * `scratch` is a reusable byte buffer; the (possibly grown) buffer is returned.
 */
export function uploadCarveBox(
  gl: WebGL2RenderingContext, mask: Uint8Array, dims: [number, number, number], box: CarveBox, scratch: Uint8Array | null,
): Uint8Array {
  const [nx, ny] = dims;
  const w = box.max[0] - box.min[0] + 1, h = box.max[1] - box.min[1] + 1, d = box.max[2] - box.min[2] + 1;
  const buf = scratch && scratch.length >= w * h * d ? scratch : new Uint8Array(w * h * d);
  let o = 0;
  for (let k = box.min[2]; k <= box.max[2]; k++) {
    for (let j = box.min[1]; j <= box.max[1]; j++) {
      const row = box.min[0] + nx * (j + ny * k);
      for (let i = 0; i < w; i++) buf[o++] = mask[row + i] ? 255 : 0;
    }
  }
  gl.texSubImage3D(gl.TEXTURE_3D, 0, box.min[0], box.min[1], box.min[2], w, h, d, gl.RED, gl.UNSIGNED_BYTE, buf.subarray(0, w * h * d));
  return buf;
}

/** The resection mask cuts the glass surfaces (null = no carve). The texture is updated lazily at draw time. */
export function setGlassCarve(nv: any, carve: GlassCarve | null): void {
  const prev: GlassCarve | null | undefined = nv.__meridianCarve;
  // A version the texture has not seen yet: its changes still count for the next upload.
  if (carve && prev && prev.mask === carve.mask && nv.__meridianCarveVersion !== prev.version) carve.dirty = mergeDirty(prev.dirty, carve.dirty);
  nv.__meridianCarve = carve;
  nv.drawScene?.();
}

/** Bind the carve mask texture and set the glass shader's carve uniforms for this pass. No-op when the glass shader has no carve. */
export function bindGlassCarve(gl: WebGL2RenderingContext, nv: any): void {
  if (!nv.__meridianGlassCarve) return;
  const shader = nv.meshShaders?.[nv.__meridianGlassShader]?.shader;
  const u = shader?.uniforms;
  if (!u) return;
  const carve: GlassCarve | undefined = nv.__meridianCarve ?? undefined;
  const previous = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  shader.use(gl);
  gl.uniform1i(u.carveOn, carve ? 1 : 0);
  if (carve) {
    const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    const align = gl.getParameter(gl.UNPACK_ALIGNMENT) as number;
    gl.activeTexture(gl.TEXTURE0 + CARVE_UNIT);
    let tex: WebGLTexture | null = nv.__meridianCarveTex ?? null;
    const [nx, ny, nz] = carve.dims;
    const sizeKey = `${nx}x${ny}x${nz}`;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    let box: CarveBox | undefined = carve.dirty;
    if (!tex || nv.__meridianCarveSize !== sizeKey) {
      if (tex) gl.deleteTexture(tex);
      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, tex);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R8, nx, ny, nz);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, wrap, gl.CLAMP_TO_EDGE);
      nv.__meridianCarveTex = tex;
      nv.__meridianCarveSize = sizeKey;
      nv.__meridianCarveVersion = -1;
    } else {
      gl.bindTexture(gl.TEXTURE_3D, tex);
    }
    if (nv.__meridianCarveVersion !== carve.version) {
      // First upload, reset, undo/redo and anything else without a known region: the whole grid.
      if (nv.__meridianCarveVersion === -1) box = undefined;
      nv.__meridianCarveBytes = uploadCarveBox(gl, carve.mask, carve.dims, box ?? { min: [0, 0, 0], max: [nx - 1, ny - 1, nz - 1] }, nv.__meridianCarveBytes ?? null);
      nv.__meridianCarveVersion = carve.version;
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, align);
    gl.activeTexture(active);
    gl.uniform1i(u.carveMask, CARVE_UNIT);
    gl.uniformMatrix4fv(u.carveMtx, false, carveMatrix(carve.mm2frac));
  }
  gl.useProgram(previous);
}

export function disposeGlassCarve(gl: WebGL2RenderingContext, nv: any): void {
  if (nv.__meridianCarveTex) gl.deleteTexture(nv.__meridianCarveTex);
  nv.__meridianCarveTex = null;
  nv.__meridianCarveBytes = null;
  nv.__meridianCarveSize = null;
  nv.__meridianCarveVersion = -1;
}
