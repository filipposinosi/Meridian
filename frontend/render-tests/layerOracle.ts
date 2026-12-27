// CPU oracles for the cinematic value pack (layerTextures.ts), used by layerTextures.test.ts and layerpack.spec.ts.
type Mat3x4 = number[]; // row-major 3x4

const isIdentity = (m: Mat3x4) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0].every((e, i) => Math.abs(m[i] - e) < 1e-4);

/**
 * Samples a layer (in its own RAS grid) at every background voxel centre. Outside the layer's field of
 * view the value is 0; NiiVue's own occupancy gates those voxels out in the shader anyway.
 */
export function resampleToBackground(
  src: { data: Float32Array; dims: [number, number, number] },
  bgDims: [number, number, number],
  m: Mat3x4 | null,
  discrete: boolean,
): Float32Array {
  const same = src.dims[0] === bgDims[0] && src.dims[1] === bgDims[1] && src.dims[2] === bgDims[2];
  if (same && (!m || isIdentity(m))) return src.data;
  if (!m) return new Float32Array(bgDims[0] * bgDims[1] * bgDims[2]);
  const [bx, by, bz] = bgDims;
  const [lx, ly, lz] = src.dims;
  const out = new Float32Array(bx * by * bz);
  const d = src.data;
  let o = 0;
  for (let k = 0; k < bz; k++) {
    const fz = (k + 0.5) / bz;
    for (let j = 0; j < by; j++) {
      const fy = (j + 0.5) / by;
      for (let i = 0; i < bx; i++) {
        const fx = (i + 0.5) / bx;
        const px = (m[0] * fx + m[1] * fy + m[2] * fz + m[3]) * lx - 0.5;
        const py = (m[4] * fx + m[5] * fy + m[6] * fz + m[7]) * ly - 0.5;
        const pz = (m[8] * fx + m[9] * fy + m[10] * fz + m[11]) * lz - 0.5;
        if (px < -0.5 || py < -0.5 || pz < -0.5 || px > lx - 0.5 || py > ly - 0.5 || pz > lz - 0.5) { o++; continue; }
        if (discrete) {
          const x = Math.min(lx - 1, Math.max(0, Math.round(px)));
          const y = Math.min(ly - 1, Math.max(0, Math.round(py)));
          const z = Math.min(lz - 1, Math.max(0, Math.round(pz)));
          out[o++] = d[x + lx * (y + ly * z)];
          continue;
        }
        const x0 = Math.floor(px), y0 = Math.floor(py), z0 = Math.floor(pz);
        const tx = px - x0, ty = py - y0, tz = pz - z0;
        const xa = Math.max(0, x0), xb = Math.min(lx - 1, x0 + 1);
        const ya = Math.max(0, y0), yb = Math.min(ly - 1, y0 + 1);
        const za = Math.max(0, z0), zb = Math.min(lz - 1, z0 + 1);
        const c = (x: number, y: number, z: number) => d[x + lx * (y + ly * z)];
        const c00 = c(xa, ya, za) * (1 - tx) + c(xb, ya, za) * tx;
        const c10 = c(xa, yb, za) * (1 - tx) + c(xb, yb, za) * tx;
        const c01 = c(xa, ya, zb) * (1 - tx) + c(xb, ya, zb) * tx;
        const c11 = c(xa, yb, zb) * (1 - tx) + c(xb, yb, zb) * tx;
        out[o++] = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
      }
    }
  }
  return out;
}

/** One channel of the pack back on the CPU (compares the GPU path with the CPU oracle). */
export function readChannel(gl: WebGL2RenderingContext, tex: { pack: WebGLTexture | null; structure: string }, c: number): Float32Array {
  const [x, y, z] = tex.structure.split('|')[0].split('x').map(Number);
  const out = new Float32Array(x * y * z);
  const slice = new Float32Array(x * y * 4);
  const fb = gl.createFramebuffer()!;
  const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    for (let k = 0; k < z; k++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex.pack, 0, k);
      gl.readPixels(0, 0, x, y, gl.RGBA, gl.FLOAT, slice);
      for (let i = 0; i < x * y; i++) out[k * x * y + i] = slice[i * 4 + c];
    }
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
    gl.deleteFramebuffer(fb);
  }
  return out;
}
