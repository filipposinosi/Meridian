import { describe, expect, it } from 'vitest';
import { CLIP_OFF, DEFAULT_CLIP_PREFS, clipDepthAziElev, installClipGuard, type ClipPrefs } from './clipPlane';

const on = (p: Partial<ClipPrefs>): ClipPrefs => ({ ...DEFAULT_CLIP_PREFS, on: true, ...p });

describe('clipDepthAziElev', () => {
  it('is the NiiVue "off" sentinel when off', () => {
    expect(clipDepthAziElev(DEFAULT_CLIP_PREFS)).toEqual([2, 0, 0]);
    expect(CLIP_OFF).toEqual([2, 0, 0]);
  });

  it('maps orientations to azimuth/elevation', () => {
    expect(clipDepthAziElev(on({ orientation: 'axial' }))).toEqual([0, 0, 90]);
    expect(clipDepthAziElev(on({ orientation: 'coronal' }))).toEqual([0, 0, 0]);
    expect(clipDepthAziElev(on({ orientation: 'sagittal', depthPct: 0 }))).toEqual([-0.5, 90, 0]);
    expect(clipDepthAziElev(on({ orientation: 'sagittal', depthPct: 100 }))).toEqual([0.5, 90, 0]);
  });

  it('flip turns the normal around', () => {
    expect(clipDepthAziElev(on({ orientation: 'coronal', flip: true }))).toEqual([0, 180, 0]);
    expect(clipDepthAziElev(on({ orientation: 'sagittal', flip: true }))).toEqual([0, 270, 0]);
    expect(clipDepthAziElev(on({ orientation: 'axial', flip: true }))).toEqual([0, 0, -90]);
  });

  it('view orientation uses the captured camera angles', () => {
    expect(clipDepthAziElev(on({ orientation: 'view', viewAziElev: [30, 20], depthPct: 100 }))[0]).toBeCloseTo(0.866, 3);
    expect(clipDepthAziElev(on({ orientation: 'view', viewAziElev: [30, 20], depthPct: 0 }))[0]).toBeCloseTo(-0.866, 3);
    expect(clipDepthAziElev(on({ orientation: 'view', viewAziElev: [30, 20], flip: true }))).toEqual([0, 210, 20]);
    expect(clipDepthAziElev(on({ orientation: 'view' }))).toEqual([0, 0, 0]);
  });

  it('clamps a stray depth', () => {
    expect(clipDepthAziElev(on({ depthPct: 400 }))[0]).toBe(0.5);
    expect(clipDepthAziElev(on({ depthPct: NaN }))[0]).toBe(0);
  });
});

describe('installClipGuard', () => {
  const mkNv = () => {
    const nv: any = {
      scene: { clipPlaneDepthAziElevs: [[2, 0, 0]], clipPlanes: [[0, 0, 0, 2]] },
      onClipPlaneChange: vi_fn(),
    };
    nv.setClipPlane = (d: number[]) => {
      nv.scene.clipPlaneDepthAziElevs = [[...d]];
      nv.scene.clipPlanes = [[9, 9, 9, d[0]]];
      nv.onClipPlaneChange(nv.scene.clipPlanes[0]);
    };
    return nv;
  };
  function vi_fn() { const f: any = () => { f.calls++; }; f.calls = 0; return f; }

  it('undoes NiiVue drag-rotation of the plane', () => {
    const nv = mkNv();
    let target: [number, number, number] = [0, 0, 90];
    const orig = nv.onClipPlaneChange;
    const off = installClipGuard(nv, () => target);
    nv.setClipPlane(target);
    // NiiVue's drag path: writes the rotated plane into scene, then fires onClipPlaneChange.
    nv.scene.clipPlaneDepthAziElevs[0] = [0, 40, 70];
    nv.scene.clipPlanes[0] = [1, 1, 1, 0];
    nv.onClipPlaneChange(nv.scene.clipPlanes[0]);
    expect(nv.scene.clipPlaneDepthAziElevs[0]).toEqual([0, 0, 90]);
    const [x, y, z, w] = nv.scene.clipPlanes[0]; // axial: normal -z
    expect([x, y, z, w].map(Math.abs)).toEqual([expect.closeTo(0), expect.closeTo(0), expect.closeTo(1), 0]);
    expect(z).toBeLessThan(0);
    // The wheel path (depth step) is undone too.
    nv.scene.clipPlaneDepthAziElevs[0] = [0.025, 0, 90];
    nv.onClipPlaneChange([0, 0, 0, 0.025]);
    expect(nv.scene.clipPlaneDepthAziElevs[0]).toEqual([0, 0, 90]);
    // A deliberate change through the target is accepted.
    target = [0.5, 90, 0];
    nv.setClipPlane(target);
    expect(nv.scene.clipPlaneDepthAziElevs[0]).toEqual([0.5, 90, 0]);
    expect(orig.calls).toBeGreaterThan(0); // original handler still chained
    off();
    nv.scene.clipPlaneDepthAziElevs[0] = [0, 1, 2];
    nv.onClipPlaneChange([]);
    expect(nv.scene.clipPlaneDepthAziElevs[0]).toEqual([0, 1, 2]);
  });

  it('is a no-op for a viewer without the hook', () => {
    expect(() => installClipGuard({} as any, () => [2, 0, 0])()).not.toThrow();
  });
});
