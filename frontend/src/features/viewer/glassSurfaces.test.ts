import { describe, expect, it, vi } from 'vitest';
import { GLASS_FOCUS_DIM, GlassSurfaces, meshDisplay, refreshGlass, volumePose } from './glassSurfaces';
import { GLASS_DEFAULT_OPACITY } from './glassShader';

function fakeNv() {
  const nv: any = {
    gl: {}, meshes: [] as any[], updates: 0, draws: 0, opts: {},
    setCustomMeshShader: () => 5, setMeshShader: vi.fn(), setMeshProperty: vi.fn(), removeMesh: vi.fn(),
  };
  nv.updateGLVolume = () => { nv.updates++; };
  nv.drawScene = () => { nv.draws++; };
  nv.addMesh = (m: any) => { nv.meshes.push(m); nv.updateGLVolume(); nv.drawScene(); };
  return nv;
}
const NVMesh = { loadFromUrl: async ({ name }: any) => ({ id: name }) };
const input = (n: number) => ({ key: 'k', name: `m${n}.obj`, buffer: new ArrayBuffer(1), rgb: [1, 2, 3] as [number, number, number] });

describe('GlassSurfaces.addMany', () => {
  it('coalesces the per-mesh refresh into one and restores the original methods', async () => {
    const nv = fakeNv();
    const update = nv.updateGLVolume;
    const draw = nv.drawScene;
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([input(1), input(2), input(3)]);
    expect(s.meshCount()).toBe(3);
    expect(nv.updates).toBe(1);
    expect(nv.updateGLVolume).toBe(update);
    expect(nv.drawScene).toBe(draw);
  });
  it('never clobbers a wrapper installed in between', async () => {
    const nv = fakeNv();
    const rewrap = () => {};
    const s = new GlassSurfaces(nv, NVMesh);
    nv.setMeshShader = () => { nv.drawScene = rewrap; };
    await s.addMany([input(1)]);
    expect(nv.drawScene).toBe(rewrap);
  });
  it('does not leave drawScene disabled while meshes are still being parsed', async () => {
    const nv = fakeNv();
    const original = nv.drawScene;
    let seen: unknown;
    const slow = { loadFromUrl: async ({ name }: any) => { seen = nv.drawScene; return { id: name }; } };
    await new GlassSurfaces(nv, slow).addMany([input(1)]);
    expect(seen).toBe(original);
  });
});

describe('meshDisplay', () => {
  it('default opacity at layer opacity 1, scaled by the layer slider', () => {
    expect(meshDisplay({ opacity: 1 })).toEqual({ visible: true, opacity: GLASS_DEFAULT_OPACITY });
    expect(meshDisplay({ opacity: 0.5 }).opacity).toBeCloseTo(GLASS_DEFAULT_OPACITY / 2);
    expect(meshDisplay({ opacity: 0 }).visible).toBe(false);
  });
  it('hidden labels draw nothing; a binary layer (no label) ignores the label set', () => {
    const d = { opacity: 1, visible: new Set([2]) };
    expect(meshDisplay(d, 1).visible).toBe(false);
    expect(meshDisplay(d, 2).visible).toBe(true);
    expect(meshDisplay(d).visible).toBe(true);
  });
  it('focus keeps the focused label and dims the rest', () => {
    const d = { opacity: 1, focus: 2 };
    expect(meshDisplay(d, 2).opacity).toBe(GLASS_DEFAULT_OPACITY);
    expect(meshDisplay(d, 1).opacity).toBeCloseTo(GLASS_DEFAULT_OPACITY * GLASS_FOCUS_DIM);
  });
});

describe('GlassSurfaces.setDisplay', () => {
  const labelInput = (label: number) => ({ ...input(label), key: 'seg|labels', label });
  it('toggles exactly one label mesh and fades the others without touching mesh buffers', async () => {
    const nv = fakeNv();
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([labelInput(1), labelInput(2), labelInput(3)]);
    const [a, b, c] = s.meshes('seg|labels');
    s.setDisplay(new Map([['seg|labels', { opacity: 1, visible: new Set([1, 3]) }]]));
    expect([a.visible, b.visible, c.visible]).toEqual([true, false, true]);
    s.setDisplay(new Map([['seg|labels', { opacity: 1, visible: new Set([1, 2, 3]), focus: 3 }]]));
    expect([a.visible, b.visible, c.visible]).toEqual([true, true, true]);
    expect(c.opacity).toBe(GLASS_DEFAULT_OPACITY);
    expect(a.opacity).toBeCloseTo(GLASS_DEFAULT_OPACITY * GLASS_FOCUS_DIM);
    expect(nv.setMeshProperty).not.toHaveBeenCalled();
  });
  it('meshes added after the display state was set pick it up', async () => {
    const nv = fakeNv();
    const s = new GlassSurfaces(nv, NVMesh);
    s.setDisplay(new Map([['seg|labels', { opacity: 0.5, visible: new Set([2]) }]]));
    await s.addMany([labelInput(1), labelInput(2)]);
    const [a, b] = s.meshes('seg|labels');
    expect([a.visible, b.visible]).toEqual([false, true]);
    expect(b.opacity).toBeCloseTo(GLASS_DEFAULT_OPACITY / 2);
  });
});

describe('refreshGlass with a hidden (unloaded) layer', () => {
  it('hides its meshes without removing them; showing again restores them (no refetch)', async () => {
    const nv = fakeNv();
    nv.volumes = [{}, { opacity: 0.8 }];
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([{ ...input(1), key: 'seg|labels', label: 1 }]);
    const [m] = s.meshes('seg|labels');
    const planned = (vol: any) => [{ key: 'seg|labels', sourcePath: 'seg', vol }];
    refreshGlass(s, planned(nv.volumes[1]), () => ({}));
    expect(m.visible).toBe(true);
    refreshGlass(s, planned(null), () => ({}));
    expect(m.visible).toBe(false);
    expect(s.has('seg|labels')).toBe(true);
    expect(nv.removeMesh).not.toHaveBeenCalled();
    refreshGlass(s, planned(nv.volumes[1]), () => ({}));
    expect(m.visible).toBe(true);
    expect(m.opacity).toBeCloseTo(GLASS_DEFAULT_OPACITY * 0.8);
  });
  it('opacity 0 hides without removing', async () => {
    const nv = fakeNv();
    nv.volumes = [{}, { opacity: 0 }];
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([{ ...input(1), key: 'k', label: 1 }]);
    refreshGlass(s, [{ key: 'k', sourcePath: 'p', vol: nv.volumes[1] }], () => ({}));
    expect(s.meshes('k')[0].visible).toBe(false);
    expect(s.has('k')).toBe(true);
  });
});

describe('refreshGlass per-layer raycast flag (cinematic)', () => {
  it('flags exactly the glass layers whose surfaces loaded; a continuous overlay is not flagged', async () => {
    const nv = fakeNv();
    const flair = { opacity: 0.6 }, seg = { opacity: 0.7 }, pending = { opacity: 1 };
    nv.volumes = [{}, flair, seg, pending];
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([{ ...input(1), key: 'seg', label: 1 }]);
    const planned = [{ key: 'seg', sourcePath: 'seg', vol: seg }, { key: 'pending', sourcePath: 'p', vol: pending }];
    refreshGlass(s, planned, () => ({}));
    expect([...nv.__meridianGlassVolumes]).toEqual([seg]);
    // Not every overlay is glass: planning-safe's all-or-nothing hide stays off.
    expect(nv.__meridianOverlayHide).toBe(false);
    // The hidden (unloaded) layer drops out of the flag set.
    refreshGlass(s, [{ key: 'seg', sourcePath: 'seg', vol: null }], () => ({}));
    expect(nv.__meridianGlassVolumes.size).toBe(0);
  });
  it('keeps the raycast colour until every mesh of a loading layer is in', async () => {
    const nv = fakeNv();
    const seg = { opacity: 1 };
    nv.volumes = [{}, seg];
    const s = new GlassSurfaces(nv, NVMesh);
    const planned = [{ key: 'seg', sourcePath: 'seg', vol: seg }];
    s.begin('seg');
    await s.addMany([{ ...input(1), key: 'seg', label: 1 }]);
    refreshGlass(s, planned, () => ({}));
    expect(nv.__meridianGlassVolumes.size).toBe(0);
    expect(nv.__meridianOverlayHide).toBe(false);
    s.end('seg');
    refreshGlass(s, planned, () => ({}));
    expect([...nv.__meridianGlassVolumes]).toEqual([seg]);
    expect(nv.__meridianOverlayHide).toBe(true);
  });
  it('layerUniforms writes the flag into opt.w only for flagged volumes', async () => {
    const { layerUniforms } = await import('./layerTextures');
    const a: any = { index: 0, volume: {}, mn: 0, r: 1, calMin: 0, type: 0, opacity: 1, discrete: false, lut: [] };
    const b: any = { ...a, index: 1, volume: {} };
    expect(Array.from(layerUniforms([a, b]).opt).filter((_, i) => i % 4 === 3)).toEqual(expect.not.arrayContaining([1]));
    const { opt } = layerUniforms([a, b], new Set([b.volume]));
    expect([opt[3], opt[7]]).toEqual([0, 1]);
  });
});

describe('GlassSurfaces.recolor', () => {
  it('updates rgba255, calls updateMesh(gl), and redraws only when a tint changes', async () => {
    const nv = fakeNv();
    const updateMeshA = vi.fn();
    const updateMeshB = vi.fn();
    const customNVMesh = {
      loadFromUrl: async ({ name, rgba255 }: any) => ({
        id: name,
        rgba255: new Uint8Array(rgba255),
        updateMesh: name.includes('1') ? updateMeshA : updateMeshB,
      }),
    };
    const s = new GlassSurfaces(nv, customNVMesh);
    await s.addMany([
      { ...input(1), key: 'seg', label: 1, rgb: [196, 52, 126] },
      { ...input(2), key: 'seg', label: 2, rgb: [10, 20, 30] },
    ]);
    nv.draws = 0;

    // Recolor label 1 to teal while leaving label 2 unchanged.
    const changed = s.recolor('seg', [255, 255, 255], { 1: [0, 137, 140], 2: [10, 20, 30] }, 1, true);
    expect(changed).toBe(true);
    expect(Array.from(nv.meshes[0].rgba255)).toEqual([0, 137, 140, 255]);
    expect(Array.from(nv.meshes[1].rgba255)).toEqual([10, 20, 30, 255]);
    expect(updateMeshA).toHaveBeenCalledWith(nv.gl);
    expect(updateMeshB).not.toHaveBeenCalled();
    expect(nv.draws).toBe(1);

    // Repeating with identical colors is a no-op.
    const repeat = s.recolor('seg', [255, 255, 255], { 1: [0, 137, 140], 2: [10, 20, 30] }, 1, true);
    expect(repeat).toBe(false);
    expect(nv.draws).toBe(1);
  });

  it('publishes glass-volume and overlay-hidden flags BEFORE drawScene so 3D does not flash blocky voxels until rotation', async () => {
    const nv = fakeNv();
    const seg = { opacity: 1 };
    nv.volumes = [{}, seg];
    const observedAtDraw: { hide: unknown; vols: unknown[] }[] = [];
    nv.drawScene = () => {
      observedAtDraw.push({ hide: nv.__meridianOverlayHide, vols: [...(nv.__meridianGlassVolumes ?? [])] });
    };
    const s = new GlassSurfaces(nv, NVMesh);
    await s.addMany([{ ...input(1024), key: 'seg', label: 1024 }]);
    observedAtDraw.length = 0;

    refreshGlass(s, [{ key: 'seg', sourcePath: 'seg', vol: seg }], () => ({ visible: new Set([1024]) }), true);
    expect(observedAtDraw).toEqual([{ hide: true, vols: [seg] }]);
  });
});

describe('surfaces of a volume moved by live registration', () => {
  const file = [[2, 0, 0, -10], [0, 2, 0, -20], [0, 0, 2, -30], [0, 0, 0, 1]];
  // 90 degrees about z, then +5 mm in x: what the registration composes on the left of the file affine.
  const moved = [[0, -2, 0, 25], [2, 0, 0, -10], [0, 0, 2, -30], [0, 0, 0, 1]];
  const mesh = { loadFromUrl: async ({ name }: any) => ({ id: name, pts: Float32Array.from([1, 2, 3, 4, 5, 6]), updateMesh: vi.fn() }) };

  it('follow the volume, including meshes that load later, and return when it is reverted', async () => {
    const nv = fakeNv();
    const vol: any = { opacity: 1, originalAffine: file, hdr: { affine: file } };
    nv.volumes = [{}, vol];
    const s = new GlassSurfaces(nv, mesh);
    const refresh = () => refreshGlass(s, [{ key: 'k', sourcePath: 'p', vol }], () => ({}));
    await s.addMany([input(1)]);
    const original = s.meshes('k')[0].pts;
    refresh();
    expect(volumePose(vol)).toBeNull();
    expect(s.meshes('k')[0].pts).toBe(original); // an unmoved layer is left alone

    vol.hdr.affine = moved;
    s.setMoving('k', true);
    refresh();
    expect(s.isReady('k')).toBe(false);
    expect(s.meshes('k')[0].visible).toBe(false);
    s.setMoving('k', false);
    refresh();
    await s.addMany([input(2)]);
    for (const m of s.meshes('k')) {
      expect(Array.from(m.pts as Float32Array).map(v => Math.round(v * 1e4) / 1e4)).toEqual([3, 1, 3, 0, 4, 6]);
      expect(m.updateMesh).toHaveBeenCalled();
    }
    expect(s.meshes('k')[0].visible).toBe(true);

    vol.hdr.affine = file;
    refresh();
    expect(Array.from(s.meshes('k')[0].pts as Float32Array)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
