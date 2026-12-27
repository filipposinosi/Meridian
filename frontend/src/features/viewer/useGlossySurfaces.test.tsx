import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loads: { key: string; meshUrl?: string; onlyLabels?: readonly number[]; signal: AbortSignal; resolve: () => void }[] = [];
vi.mock('./glassFetch', () => ({
  GlassUnavailableError: class extends Error {},
  loadGlassItem: (_s: unknown, _sub: string, item: { key: string; meshUrl?: string }, _p: string, signal: AbortSignal, onlyLabels?: readonly number[]) =>
    new Promise<void>(resolve => { loads.push({ key: item.key, meshUrl: item.meshUrl, onlyLabels, signal, resolve }); }),
}));
vi.mock('./glassPlan', async importOriginal => ({
  ...(await importOriginal<object>()),
  classifyVolume: (v: any) => v?.__mockClass ?? { kind: 'binary', value: 1 },
  planGlassLayer: (path: string, v: any) => v?.__mockPlan ?? ({
    key: `${path}|iso|0.5`,
    path,
    kind: 'iso',
    iso: 0.5,
    color: v?.colormap === 'teal' ? [0, 137, 140] : [196, 52, 126],
    strength: 1,
  }),
}));

import { useGlossySurfaces } from './useGlossySurfaces';

const nv: any = {
  gl: {}, meshes: [], volumes: [], colormap: () => null,
  drawScene: vi.fn(), updateGLVolume: vi.fn(), removeMesh: vi.fn(),
  setCustomMeshShader: () => 5, setMeshShader: vi.fn(), setMeshProperty: vi.fn(),
};
const canvas = {};
const vol = (name: string, colormap = 'magenta') => { const v = { name, colormap }; nv.volumes.push(v); return v; };

function setup(paths: string[]) {
  const volumeRef = { current: Object.fromEntries(paths.map(p => [p, vol(p)])) };
  const props = (ps: string[]) => ({
    nvRef: { current: nv }, modRef: { current: { NVMesh: {} } }, subject: 's', volumeRef, canvasEl: canvas,
    volumeSources: ps.map(p => ({ path: p, url: `/x?path=${p}` })), getLabelState: () => ({}), keepPaths: [],
  });
  return { volumeRef, props, ...renderHook((p: ReturnType<typeof props>) => useGlossySurfaces(p), { initialProps: props(paths) }) };
}

describe('useGlossySurfaces in-flight loads and recolor', () => {
  beforeEach(() => { loads.length = 0; nv.volumes = []; nv.drawScene.mockClear(); });

  it('keeps an unfinished load running when another layer is added, aborting only dropped layers', () => {
    const { props, rerender } = setup(['a', 'b']);
    expect(loads.map(l => l.key)).toEqual(['a|iso|0.5', 'b|iso|0.5']);
    rerender(props(['a', 'b', 'c']));
    expect(loads.map(l => l.key)).toEqual(['a|iso|0.5', 'b|iso|0.5']);
    expect(loads.every(l => !l.signal.aborted)).toBe(true);
    rerender(props(['a']));
    expect(loads.find(l => l.key === 'a|iso|0.5')!.signal.aborted).toBe(false);
    expect(loads.find(l => l.key === 'b|iso|0.5')!.signal.aborted).toBe(true);
  });

  it('supports custom meshUrl + getVolume for networks and exposes recolor()', () => {
    const netVol = vol('net_vis', 'magenta');
    const netMap: Record<string, any> = { '__network__:atlas::7networks::Vis': netVol };
    const { result } = renderHook(() =>
      useGlossySurfaces({
        nvRef: { current: nv },
        modRef: { current: { NVMesh: {} } },
        subject: 's',
        volumeRef: { current: {} },
        getVolume: p => netMap[p],
        volumeSources: [{
          path: '__network__:atlas::7networks::Vis',
          url: '/api/subjects/s/parcellation-network?dseg_path=x&network_type=7networks&network_name=Vis',
          meshUrl: '/api/subjects/s/parcellation-network-mesh?dseg_path=x&network_type=7networks&network_name=Vis',
        }],
        canvasEl: canvas,
        getLabelState: () => ({}),
        keepPaths: [],
      }),
    );
    expect(loads[0]).toMatchObject({
      key: '__network__:atlas::7networks::Vis|iso|0.5',
      meshUrl: '/api/subjects/s/parcellation-network-mesh?dseg_path=x&network_type=7networks&network_name=Vis',
    });
    expect(typeof result.current.recolor).toBe('function');
    netVol.colormap = 'teal';
    expect(() => result.current.recolor()).not.toThrow();
  });

  it('loads only currently visible parcellation labels and fetches newly revealed ones on refresh()', async () => {
    const parcVol: any = vol('aparc');
    parcVol.__mockClass = { kind: 'labels', labels: [1018, 1024, 1033] };
    parcVol.__mockPlan = {
      key: 'aparc|labels',
      path: 'aparc.nii.gz',
      kind: 'labels',
      labels: [1018, 1024, 1033],
      color: [255, 255, 255],
      labelColors: { 1018: [220, 180, 140], 1024: [60, 20, 220], 1033: [70, 70, 70] },
      strength: 1,
    };
    let visible = new Set<number>([1024]);
    const { result } = renderHook(() =>
      useGlossySurfaces({
        nvRef: { current: nv },
        modRef: { current: { NVMesh: {} } },
        subject: 's',
        volumeRef: { current: { 'aparc.nii.gz': parcVol } },
        volumeSources: [{ path: 'aparc.nii.gz', url: '/x?path=aparc.nii.gz' }],
        canvasEl: canvas,
        getLabelState: () => ({ visible }),
        keepPaths: [],
      }),
    );

    expect(loads).toHaveLength(1);
    expect(loads[0]).toMatchObject({ key: 'aparc|labels', onlyLabels: [1024] });
    loads[0].resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Toggling on a second label fetches ONLY [1018], never re-requesting 1024 or fetching 1033.
    visible = new Set([1018, 1024]);
    result.current.refresh();
    expect(loads).toHaveLength(2);
    expect(loads[1]).toMatchObject({ key: 'aparc|labels', onlyLabels: [1018] });
    loads[1].resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Re-calling refresh without new visible labels does not fetch again.
    result.current.refresh();
    expect(loads).toHaveLength(2);
  });
});
