import { describe, expect, it } from 'vitest';
import { gatedVolumeStats, maskFlagsInLayerGrid, sameGrid } from './gateWindow';
import { percentile, volumeStats } from './modality';
import { setCineGateMask } from '../../lib/cineProgram';
import { NO_BYPASS, registerTissuePreset, resolveTissueLayer, setTissueGateMask, setTissuePref } from './tissue';

const aff = (sx: number, ox = 0, oy = 0, oz = 0) => [[sx, 0, 0, ox], [0, sx, 0, oy], [0, 0, sx, oz], [0, 0, 0, 1]];
const vol = (dims: [number, number, number], img: ArrayLike<number>, affine = aff(1), name = 'sub_T1w.nii.gz') => ({
  id: name, name, img, nVox3D: dims[0] * dims[1] * dims[2],
  hdr: { dims: [3, ...dims], affine, scl_slope: 1, scl_inter: 0, datatypeCode: 16 },
});

// 20x20x20: scalp shell (low values 5..) around a brain core (200..) so whole-volume percentiles sit in the scalp band.
const N = 20;
const brainAt = (x: number, y: number, z: number) => x >= 5 && x < 15 && y >= 5 && y < 15 && z >= 5 && z < 15;
const headImg = () => Int16Array.from({ length: N ** 3 }, (_, i) => {
  const x = i % N, y = Math.floor(i / N) % N, z = Math.floor(i / (N * N));
  return brainAt(x, y, z) ? 200 + (i % 50) : 5 + (i % 30);
});
const maskImg = (dims = N, f = brainAt) => Uint8Array.from({ length: dims ** 3 }, (_, i) => (f(i % dims, Math.floor(i / dims) % dims, Math.floor(i / (dims * dims))) ? 1 : 0));

describe('maskFlagsInLayerGrid', () => {
  it('same grid: flags equal the mask', () => {
    const f = maskFlagsInLayerGrid(vol([N, N, N], headImg()), vol([N, N, N], maskImg()))!;
    expect(f.reduce((a, b) => a + b, 0)).toBe(1000);
  });
  it('different grid: a 2 mm mask over a 1 mm layer maps by world position (nearest)', () => {
    // mask 10^3 at 2 mm covers the same world box as the layer's 20^3 at 1 mm; brain = mask voxels 3..6 -> layer 6..13
    const m = vol([10, 10, 10], maskImg(10, (x, y, z) => x >= 3 && x < 7 && y >= 3 && y < 7 && z >= 3 && z < 7), aff(2));
    const f = maskFlagsInLayerGrid(vol([N, N, N], headImg()), m)!;
    expect(f[7 + N * (7 + N * 7)]).toBe(1);
    expect(f[2 + N * (2 + N * 2)]).toBe(0);
    const count = f.reduce((a, b) => a + b, 0);
    expect(count).toBeGreaterThan(7 ** 3);
    expect(count).toBeLessThan(10 ** 3);
  });
  it('honours a translated mask origin and returns null when the mask misses the layer', () => {
    const m = vol([N, N, N], maskImg(), aff(1, 100, 0, 0));
    expect(maskFlagsInLayerGrid(vol([N, N, N], headImg()), m)).toBeNull();
    const shifted = vol([N, N, N], maskImg(), aff(1, -2, 0, 0));
    const f = maskFlagsInLayerGrid(vol([N, N, N], headImg()), shifted)!;
    // layer x = mask x + ... world = layer x; mask world = mx - 2 => layer x in 3..12 is brain
    expect(f[3 + N * (7 + N * 7)]).toBe(1);
    expect(f[13 + N * (7 + N * 7)]).toBe(0);
  });
  it('is null without grid metadata', () => {
    expect(maskFlagsInLayerGrid({ img: headImg() }, vol([N, N, N], maskImg()))).toBeNull();
  });
});

it('NO_BYPASS lies above the pack clamp (u is stored in -1..4)', () => { expect(NO_BYPASS).toBeGreaterThan(4); });

describe('clearing while cinematic is inactive', () => {
  it('setCineGateMask(nv, null) drops the tissue mask even without an active host', () => {
    registerTissuePreset({
      id: 'test-gated-mri2', labelKey: 'x', modalities: ['t1'], unit: 'percentile',
      stops: [{ at: 20, color: '#000000', alpha: 0 }, { at: 90, color: '#FFFFFF', alpha: 1 }],
      material: { specular: 0, ao: 1 }, gate: { mask: 'brain', dilateMm: 0, fallbackPeelMm: 12 },
    }, { replace: true });
    const v = vol([N, N, N], headImg());
    const nv: any = { volumes: [v] };
    setTissuePref(nv, 0, 'test-gated-mri2');
    const whole = resolveTissueLayer(nv, v)!.mn;
    setTissueGateMask(nv, vol([N, N, N], maskImg()));
    expect(resolveTissueLayer(nv, v)!.mn).toBeGreaterThan(199);
    setCineGateMask(nv, null); // no cine host: inactive
    expect(resolveTissueLayer(nv, v)!.mn).toBe(whole);
  });
});

describe('gatedVolumeStats / resolveTissueLayer', () => {
  const preset = (id = 'test-gated-mri') => registerTissuePreset({
    id, labelKey: 'x', modalities: ['t1'], unit: 'percentile',
    stops: [{ at: 20, color: '#000000', alpha: 0 }, { at: 90, color: '#FFFFFF', alpha: 1 }],
    material: { specular: 0, ao: 1 }, gate: { mask: 'brain', dilateMm: 0, fallbackPeelMm: 12 },
  }, { replace: true }).id;

  it('percentiles inside the mask differ from the whole volume as expected', () => {
    const v = vol([N, N, N], headImg());
    const g = gatedVolumeStats(v, vol([N, N, N], maskImg()))!;
    expect(percentile(g, 20)).toBeGreaterThan(199);
    expect(percentile(volumeStats(v), 20)).toBeLessThan(40);
    expect(g.nonZero).toBe(1000);
  });

  it('window moves into the brain once a mask is bound; clear restores it; the key tracks the mask', () => {
    const id = preset();
    const v = vol([N, N, N], headImg());
    const nv = { volumes: [v] };
    setTissuePref(nv, 0, id);
    const whole = resolveTissueLayer(nv, v)!;
    expect(whole.mn).toBeLessThan(40);
    setTissueGateMask(nv, vol([N, N, N], maskImg()));
    const inMask = resolveTissueLayer(nv, v)!;
    expect(inMask.mn).toBeGreaterThan(199);
    expect(inMask.key).not.toBe(whole.key);
    expect(inMask.key).toMatch(/\|m\d+$/);
    expect(resolveTissueLayer(nv, v)).toBe(inMask); // cached
    setTissueGateMask(nv, null);
    const cleared = resolveTissueLayer(nv, v)!;
    expect(cleared.mn).toBe(whole.mn);
    expect(cleared.key).toBe(whole.key);
    // a different mask object invalidates
    setTissueGateMask(nv, vol([N, N, N], maskImg(N, (x, y, z) => x >= 8 && x < 12 && y >= 5 && y < 15 && z >= 5 && z < 15)));
    expect(resolveTissueLayer(nv, v)!.key).not.toBe(inMask.key);
  });

  it('works with a mask on a different grid', () => {
    const id = preset();
    const v = vol([N, N, N], headImg());
    const nv = { volumes: [v] };
    setTissuePref(nv, 0, id);
    setTissueGateMask(nv, vol([10, 10, 10], maskImg(10, (x, y, z) => x >= 3 && x < 7 && y >= 3 && y < 7 && z >= 3 && z < 7), aff(2)));
    expect(resolveTissueLayer(nv, v)!.mn).toBeGreaterThan(199);
  });

  it('falls back to the whole volume when the mask cannot be mapped, and ignores a mask for HU presets and ungated presets', () => {
    const id = preset();
    const v = vol([N, N, N], headImg());
    const nv = { volumes: [v] };
    setTissuePref(nv, 0, id);
    const whole = resolveTissueLayer(nv, v)!;
    setTissueGateMask(nv, { img: maskImg() }); // no hdr
    expect(resolveTissueLayer(nv, v)!.mn).toBe(whole.mn);
    setTissueGateMask(nv, vol([N, N, N], maskImg()));
    setTissuePref(nv, 0, 'ct-angio'); // gated, unit hu: the mask must not touch it
    const ct = resolveTissueLayer(nv, v)!;
    expect(ct.gate).toBeDefined();
    setTissueGateMask(nv, null);
    expect(resolveTissueLayer(nv, v)!.mn).toBe(ct.mn);
  });
});

describe('sameGrid', () => {
  const grid = (dims: number[], tx = 0) => ({ hdr: { dims: [3, ...dims], affine: [[1, 0, 0, tx], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] } });
  it('matches only identical dims and affine', () => {
    expect(sameGrid(grid([4, 4, 4]), grid([4, 4, 4]))).toBe(true);
    expect(sameGrid(grid([4, 4, 4]), grid([4, 4, 5]))).toBe(false);
    expect(sameGrid(grid([4, 4, 4]), grid([4, 4, 4], 2.5))).toBe(false); // same size, shifted world frame
    expect(sameGrid(grid([4, 4, 4]), {})).toBe(false);
  });
});
