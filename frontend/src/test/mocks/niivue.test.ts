import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@niivue/niivue', async () => (await import('./niivue')).niivueModuleMock());

import { lastNiivueInstance, resetNiivueMock } from './niivue';

describe('niivue mock', () => {
  beforeEach(() => resetNiivueMock());

  it('is served for @niivue/niivue and tracks the last instance', async () => {
    expect(lastNiivueInstance()).toBeUndefined();
    const mod: any = await import('@niivue/niivue');
    const nv = new mod.Niivue({ logging: false });
    expect(lastNiivueInstance()).toBe(nv);
    expect(nv.opts.logging).toBe(false);
  });

  it('keeps volumes/meshes arrays in sync and records calls', async () => {
    const mod: any = await import('@niivue/niivue');
    const nv = new mod.Niivue();
    const canvas = document.createElement('canvas');
    await nv.attachToCanvas(canvas);
    expect(nv.canvas).toBe(canvas);

    await nv.loadVolumes([{ url: 'a.nii.gz' }]);
    const vol = await mod.NVImage.loadFromUrl({ url: 'b.nii.gz', opacity: 0.4 });
    nv.addVolume(vol);
    expect(nv.volumes).toHaveLength(2);
    expect(vol.opacity).toBe(0.4);

    nv.removeVolume(vol);
    expect(nv.volumes).toHaveLength(1);

    const mesh = await mod.NVMesh.loadFromUrl({ url: 't.trk' });
    nv.addMesh(mesh);
    expect(nv.meshes).toEqual([mesh]);
    nv.removeMesh(mesh);
    expect(nv.meshes).toEqual([]);

    nv.updateGLVolume();
    nv.drawScene();
    expect(nv.updateGLVolume).toHaveBeenCalledOnce();
    expect(nv.drawScene).toHaveBeenCalledOnce();
  });
});
