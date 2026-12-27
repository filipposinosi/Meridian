import { describe, expect, it, vi } from 'vitest';
import { bindGlassCarve, boxOfBalls, boxOfIndices, carveMatrix, mergeBox, mergeDirty, setGlassCarve, uploadCarveBox, type GlassCarve } from './glassCarve';
import { GLASS_FRAG, GLASS_FRAG_NO_CARVE, chooseGlassFrag, ensureGlassShader, vertexExposesPosition } from '../features/viewer/glassShader';

// 4x4x4 grid, 2 mm voxels, origin at the first voxel centre (-3,-3,-3): frac = (mm + 4) / 8.
const mm2frac = (mm: [number, number, number]) => mm.map(v => (v + 4) / 8);
const dims: [number, number, number] = [4, 4, 4];
const maskWith = (...voxels: [number, number, number][]) => {
  const m = new Uint8Array(64);
  for (const [i, j, k] of voxels) m[i + 4 * (j + 4 * k)] = 1;
  return m;
};
const fracOfVoxel = ([i, j, k]: [number, number, number]) => [(i + 0.5) / 4, (j + 0.5) / 4, (k + 0.5) / 4];

// Test-only: CPU mirror of the glass fragment test: trilinear sample of the mask at a texture fraction, carved above 0.5.
function isCarved(mask: Uint8Array, dims: [number, number, number], frac: ArrayLike<number>): boolean {
  const [nx, ny, nz] = dims;
  const g = [frac[0] * nx - 0.5, frac[1] * ny - 0.5, frac[2] * nz - 0.5];
  const i0 = g.map(Math.floor);
  const t = g.map((v, a) => v - i0[a]);
  const at = (i: number, j: number, k: number) => {
    const ci = Math.min(nx - 1, Math.max(0, i)), cj = Math.min(ny - 1, Math.max(0, j)), ck = Math.min(nz - 1, Math.max(0, k));
    return mask[ci + nx * (cj + ny * ck)] ? 1 : 0;
  };
  let sum = 0;
  for (let dk = 0; dk < 2; dk++) for (let dj = 0; dj < 2; dj++) for (let di = 0; di < 2; di++) {
    const w = (di ? t[0] : 1 - t[0]) * (dj ? t[1] : 1 - t[1]) * (dk ? t[2] : 1 - t[2]);
    sum += w * at(i0[0] + di, i0[1] + dj, i0[2] + dk);
  }
  return sum > 0.5;
}

describe('carveMatrix', () => {
  it('maps mm to texture fractions (column-major affine)', () => {
    const m = carveMatrix(mm2frac);
    const apply = (p: number[]) => [0, 1, 2].map(r => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
    for (const p of [[0, 0, 0], [3, -1, 2], [-4, 4, 0]]) {
      expect(apply(p)).toEqual(mm2frac(p as [number, number, number]).map(v => expect.closeTo(v, 5)));
    }
  });
});

describe('isCarved (the glass discard decision)', () => {
  it('is carved at a masked voxel centre and kept elsewhere', () => {
    const mask = maskWith([1, 1, 1], [2, 1, 1]);
    expect(isCarved(mask, dims, fracOfVoxel([1, 1, 1]))).toBe(true);
    expect(isCarved(mask, dims, fracOfVoxel([3, 3, 3]))).toBe(false);
  });
  it('cuts at the mid-point between a carved and a kept voxel (linear threshold 0.5)', () => {
    const mask = maskWith([1, 1, 1]);
    const f = fracOfVoxel([1, 1, 1]);
    expect(isCarved(mask, dims, [f[0] + 0.1, f[1], f[2]])).toBe(true);
    expect(isCarved(mask, dims, [f[0] + 0.15, f[1], f[2]])).toBe(false);
  });
  it('an empty mask carves nothing (undo / reset restore the surface)', () => {
    expect(isCarved(new Uint8Array(64), dims, fracOfVoxel([1, 1, 1]))).toBe(false);
  });
});

describe('dirty boxes', () => {
  it('merges to the union; unknown wins', () => {
    const a = { min: [1, 2, 3] as [number, number, number], max: [4, 4, 4] as [number, number, number] };
    const b = { min: [0, 3, 5] as [number, number, number], max: [2, 6, 5] as [number, number, number] };
    expect(mergeBox(a, b)).toEqual({ min: [0, 2, 3], max: [4, 6, 5] });
    expect(mergeDirty(a, undefined)).toBeUndefined();
    expect(mergeDirty(undefined, b)).toBeUndefined();
    expect(mergeDirty(a, b)).toEqual(mergeBox(a, b));
  });
  it('box of flat RAS indices and of brush balls (margin, clamped)', () => {
    expect(boxOfIndices([1 + 4 * (2 + 4 * 3), 3 + 4 * (0 + 4 * 1)], dims)).toEqual({ min: [1, 0, 1], max: [3, 2, 3] });
    expect(boxOfIndices([], dims)).toBeNull();
    const box = boxOfBalls(mm2frac, dims, [[-3, -3, -3]], 1);
    expect(box.min).toEqual([0, 0, 0]);
    expect(box.max[0]).toBeLessThan(3);
  });
});

function fakeGl() {
  const gl: any = {
    TEXTURE_3D: 1, RED: 2, UNSIGNED_BYTE: 3, R8: 4, LINEAR: 5, CLAMP_TO_EDGE: 6, TEXTURE_MIN_FILTER: 7, TEXTURE_MAG_FILTER: 8,
    TEXTURE_WRAP_S: 9, TEXTURE_WRAP_T: 10, TEXTURE_WRAP_R: 11, CURRENT_PROGRAM: 12, ACTIVE_TEXTURE: 13, UNPACK_ALIGNMENT: 14, TEXTURE0: 100,
    getParameter: () => 0, useProgram: vi.fn(), activeTexture: vi.fn(), pixelStorei: vi.fn(), createTexture: () => ({}), bindTexture: vi.fn(),
    texStorage3D: vi.fn(), texParameteri: vi.fn(), texSubImage3D: vi.fn(), uniform1i: vi.fn(), uniformMatrix4fv: vi.fn(), deleteTexture: vi.fn(),
  };
  return gl;
}

describe('slab upload', () => {
  it('uploads only the box, scaled to 0/255, with one texSubImage3D', () => {
    const gl = fakeGl();
    const mask = maskWith([1, 1, 1], [2, 2, 2]);
    uploadCarveBox(gl, mask, dims, { min: [1, 1, 1], max: [2, 2, 2] }, null);
    expect(gl.texSubImage3D).toHaveBeenCalledTimes(1);
    const args = gl.texSubImage3D.mock.calls[0];
    expect(args.slice(2, 8)).toEqual([1, 1, 1, 2, 2, 2]);
    const data: Uint8Array = args[10];
    expect(data.length).toBe(8);
    expect(data[0]).toBe(255); // voxel (1,1,1)
    expect(data[7]).toBe(255); // voxel (2,2,2)
    expect(data.reduce((a, v) => a + v, 0)).toBe(510);
  });
  it('bindGlassCarve: full upload first, slab afterwards, merged slab when versions were skipped, full when unknown', () => {
    const gl = fakeGl();
    const mask = maskWith();
    const nv: any = {
      __meridianGlassCarve: true, __meridianGlassShader: 0, drawScene: () => {},
      meshShaders: [{ shader: { use: () => {}, uniforms: { carveOn: 1, carveMask: 2, carveMtx: 3 } } }],
    };
    const carve = (version: number, dirty?: GlassCarve['dirty']): GlassCarve => ({ mask, dims, mm2frac, version, dirty });
    setGlassCarve(nv, carve(1, { min: [1, 1, 1], max: [1, 1, 1] }));
    bindGlassCarve(gl, nv);
    expect(gl.texSubImage3D.mock.calls[0].slice(2, 8)).toEqual([0, 0, 0, 4, 4, 4]); // first upload is full
    gl.texSubImage3D.mockClear();
    setGlassCarve(nv, carve(2, { min: [1, 1, 1], max: [1, 1, 1] }));
    setGlassCarve(nv, carve(3, { min: [2, 2, 0], max: [3, 3, 0] })); // version 2 never drawn: merged into 3
    bindGlassCarve(gl, nv);
    expect(gl.texSubImage3D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage3D.mock.calls[0].slice(2, 8)).toEqual([1, 1, 0, 3, 3, 2]);
    gl.texSubImage3D.mockClear();
    bindGlassCarve(gl, nv); // unchanged version: no upload
    expect(gl.texSubImage3D).not.toHaveBeenCalled();
    setGlassCarve(nv, carve(4)); // undo / reset: region unknown
    bindGlassCarve(gl, nv);
    expect(gl.texSubImage3D.mock.calls[0].slice(2, 8)).toEqual([0, 0, 0, 4, 4, 4]);
  });
});

describe('glass shader drift guard', () => {
  it('registers the carve shader only when the mesh vertex shader outputs vP', () => {
    const ok = '#version 300 es\nout vec4 vClr;\nout vec4 vP;\nvoid main(){}';
    expect(vertexExposesPosition(ok)).toBe(true);
    expect(chooseGlassFrag(ok)).toEqual({ frag: GLASS_FRAG, carve: true });
    const drifted = '#version 300 es\nout vec4 vClr;\nout vec3 vPos;\nvoid main(){}';
    expect(vertexExposesPosition(drifted)).toBe(false);
    expect(chooseGlassFrag(drifted)).toEqual({ frag: GLASS_FRAG_NO_CARVE, carve: false });
    expect(chooseGlassFrag(null).carve).toBe(false);
    expect(GLASS_FRAG_NO_CARVE).not.toContain('vP');
    expect(GLASS_FRAG).toContain('discard');
  });
  it('a drifted vertex shader leaves a working no-carve glass shader and a console error', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gl: any = {
      VERTEX_SHADER: 1, SHADER_TYPE: 2,
      getAttachedShaders: () => [{}], getShaderParameter: () => 1, getShaderSource: () => 'out vec3 vPos;',
    };
    const setCustomMeshShader = vi.fn(() => 7);
    const nv: any = { gl, meshShaders: [{ shader: { program: {} } }], setCustomMeshShader };
    expect(ensureGlassShader(nv)).toBe(7);
    expect(setCustomMeshShader).toHaveBeenCalledWith(GLASS_FRAG_NO_CARVE, 'MeridianGlass');
    expect(nv.__meridianGlassCarve).toBe(false);
    expect(err).toHaveBeenCalled();
    // the carve pass is then a no-op: no uniforms touched
    const g = fakeGl();
    bindGlassCarve(g, nv);
    expect(g.uniform1i).not.toHaveBeenCalled();
    err.mockRestore();
  });
  it('missing carve uniforms after compiling fall back to the no-carve shader', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const gl: any = { VERTEX_SHADER: 1, SHADER_TYPE: 2, getAttachedShaders: () => [{}], getShaderParameter: () => 1, getShaderSource: () => 'out vec4 vP;' };
    const calls: string[] = [];
    const nv: any = {
      gl, meshShaders: [{ shader: { program: {} } }],
      setCustomMeshShader: (frag: string) => { calls.push(frag); nv.meshShaders[3] = { shader: { uniforms: {} } }; return 3; },
    };
    ensureGlassShader(nv);
    expect(calls).toEqual([GLASS_FRAG, GLASS_FRAG_NO_CARVE]);
    expect(nv.__meridianGlassCarve).toBe(false);
    err.mockRestore();
  });
});
