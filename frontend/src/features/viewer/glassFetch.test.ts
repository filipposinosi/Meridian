import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadGlassItem } from './glassFetch';
import { GlassSurfaces } from './glassSurfaces';

afterEach(() => vi.unstubAllGlobals());

function fakeNv() {
  const nv: any = {
    gl: {}, meshes: [] as any[], opts: {},
    setCustomMeshShader: () => 5, setMeshShader: () => {}, setMeshProperty: () => {},
    updateGLVolume: () => {}, drawScene: () => {},
  };
  nv.addMesh = (m: any) => { nv.meshes.push(m); };
  nv.removeMesh = (m: any) => { nv.meshes = nv.meshes.filter((x: any) => x !== m); };
  return nv;
}

describe('loadGlassItem abort', () => {
  it('an older run aborted while parsing adds no meshes next to the newer run\'s', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) })));
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let calls = 0;
    const NVMesh = { loadFromUrl: async ({ name }: any) => { if (calls++ === 0) await held; return { id: `${name}#${calls}` }; } };
    const nv = fakeNv();
    const surfaces = new GlassSurfaces(nv, NVMesh);
    const item = { kind: 'iso', key: 'k', iso: 1, color: [1, 1, 1], strength: 1 } as any;
    const old = new AbortController();
    const first = loadGlassItem(surfaces, 's', item, 'p.nii', old.signal);
    await vi.waitFor(() => expect(calls).toBe(1)); // the old run is parsing
    old.abort();
    surfaces.remove('k'); // the hook's cleanup of the aborted run
    await loadGlassItem(surfaces, 's', item, 'p.nii');
    release();
    await first;
    expect(nv.meshes).toHaveLength(1);
    expect(surfaces.meshCount()).toBe(1);
  });

  it('requests only visible labels via labels= query param and skips fetch when onlyLabels is empty', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('mode=labels')) {
        return { ok: true, status: 200, json: async () => ({ labels: [{ label: 1024, url: '/api/subjects/s/nifti-mesh?label=1024' }] }) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
    }));
    const nv = fakeNv();
    const NVMesh = { loadFromUrl: async ({ name }: any) => ({ id: name }) };
    const surfaces = new GlassSurfaces(nv, NVMesh);
    const item = {
      kind: 'labels', key: 'parc', labels: [1018, 1024, 1033],
      color: [255, 255, 255], labelColors: { 1024: [60, 20, 220] }, strength: 1,
    } as any;

    await loadGlassItem(surfaces, 's', item, 'aparc.nii.gz', undefined, []);
    expect(urls).toEqual([]);

    await loadGlassItem(surfaces, 's', item, 'aparc.nii.gz', undefined, [1024]);
    expect(urls[0]).toContain('mode=labels');
    expect(urls[0]).toContain('labels=1024');
    expect(surfaces.meshCount()).toBe(1);
  });

  it('a failing label worker aborts its siblings instead of draining the queue', async () => {
    const labels = Array.from({ length: 40 }, (_, i) => ({ label: i + 1, url: `/api/subjects/s/nifti-mesh?label=${i + 1}` }));
    let labelFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      if (String(url).includes('mode=labels')) return { ok: true, status: 200, json: async () => ({ labels }) };
      labelFetches++;
      if (labelFetches === 1) return { ok: false, status: 500 };
      // Siblings hang until aborted.
      return new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))); });
    }));
    const surfaces = new GlassSurfaces(fakeNv(), { loadFromUrl: async ({ name }: any) => ({ id: name }) });
    const item = { kind: 'labels', key: 'p', labels: labels.map(l => l.label), color: [1, 1, 1], strength: 1 } as any;
    await expect(loadGlassItem(surfaces, 's', item, 'a.nii.gz')).rejects.toThrow(/mesh request failed: 500/);
    expect(labelFetches).toBeLessThan(40);
  });
});
