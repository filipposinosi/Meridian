import { describe, expect, it, vi } from 'vitest';
import { STUDIO_FRAG, syncMeshLighting, withUnlitMeshes } from './meshLighting';

function fakeNv() {
  const nv: any = { meshes: [] as any[], shaders: 5, drawScene: vi.fn() };
  nv.setCustomMeshShader = vi.fn(() => nv.shaders++);
  nv.setMeshShader = vi.fn((id: string, idx: number) => { nv.meshes.find((m: any) => m.id === id).meshShaderIndex = idx; });
  return nv;
}
const mesh = (nv: any, id: string, extra: any = {}) => { const m = { id, meshShaderIndex: 0, ...extra }; nv.meshes.push(m); return m; };

describe('studio shader text', () => {
  it('declares NiiVue mesh varyings and the lights', () => {
    for (const s of ['#version 300 es', 'uniform float opacity;', 'in vec4 vClr;', 'in vec3 vN;', 'out vec4 color;', 'vec3(-2.5, 3.0, 4.0)', 'vec3(3.0, -1.0, 2.0)', 'vec3(0.0, 2.0, -5.0)', '* 1.08', '* 0.7', '* 1.25', '* 0.35', 'vec3(0.55)', 'opacity)']) {
      expect(STUDIO_FRAG).toContain(s);
    }
    expect(STUDIO_FRAG).not.toContain('gl_FragDepth');
  });
});

describe('syncMeshLighting', () => {
  it('lights eligible meshes and restores their previous shader ids exactly', () => {
    const nv = fakeNv();
    const a = mesh(nv, 'a', { meshShaderIndex: 0 });
    const b = mesh(nv, 'b', { meshShaderIndex: 3 });
    syncMeshLighting(nv, [a, b], true);
    expect(a.meshShaderIndex).toBe(5);
    expect(b.meshShaderIndex).toBe(5);
    syncMeshLighting(nv, [a, b], true);
    expect(nv.setCustomMeshShader).toHaveBeenCalledTimes(1);
    syncMeshLighting(nv, [a, b], false);
    expect([a.meshShaderIndex, b.meshShaderIndex]).toEqual([0, 3]);
  });
  it('never lights tracts or glass, and leaves a re-shaded mesh alone on restore', () => {
    const nv = fakeNv();
    nv.__meridianGlassShader = 9;
    const tract = mesh(nv, 't', { offsetPt0: new Uint32Array(2), meshShaderIndex: 1 });
    const glass = mesh(nv, 'g', { meshShaderIndex: 9 });
    const skin = mesh(nv, 's');
    syncMeshLighting(nv, [tract, glass, skin], true);
    expect([tract.meshShaderIndex, glass.meshShaderIndex, skin.meshShaderIndex]).toEqual([1, 9, 5]);
    skin.meshShaderIndex = 9; // someone else took it over
    syncMeshLighting(nv, [tract, glass, skin], false);
    expect(skin.meshShaderIndex).toBe(9);
  });
  it('withUnlitMeshes shows lit meshes on their previous shader and puts studio back', () => {
    const nv = fakeNv();
    const a = mesh(nv, 'a', { meshShaderIndex: 3 });
    syncMeshLighting(nv, [a], true);
    expect(withUnlitMeshes(nv, () => a.meshShaderIndex)).toBe(3);
    expect(a.meshShaderIndex).toBe(5);
    expect(() => withUnlitMeshes(nv, () => { throw new Error('x'); })).toThrow();
    expect(a.meshShaderIndex).toBe(5);
  });
  it('skips meshes NiiVue no longer holds', () => {
    const nv = fakeNv();
    syncMeshLighting(nv, [{ id: 'x', meshShaderIndex: 0 }], true);
    expect(nv.setMeshShader).not.toHaveBeenCalled();
  });
});
