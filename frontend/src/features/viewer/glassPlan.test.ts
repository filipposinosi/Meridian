import { describe, expect, it } from 'vitest';
import { GLASS_TINT, MAX_GLASS_LABELS, classifyVolume, labelColor, planGlassLayer, retainedGlassKeys } from './glassPlan';

const lut = (n: number) => { const a = new Uint8ClampedArray(n * 4); for (let i = 0; i < n; i++) a.set([i, 255 - i, 200, 255], i * 4); return a; };
const lookup = (name: string) => (name === 'gray' ? null : lut(256));

describe('classifyVolume', () => {
  it('splits label maps, binary masks and continuous volumes', () => {
    expect(classifyVolume({ img: Uint8Array.from([0, 1, 2, 3, 2]) })).toEqual({ kind: 'labels', labels: [1, 2, 3] });
    expect(classifyVolume({ img: Float32Array.from([0, 4, 4]) })).toEqual({ kind: 'binary', value: 4 });
    expect(classifyVolume({ img: Float32Array.from([0, 0.25, 0.5]) })).toEqual({ kind: 'continuous' });
    expect(classifyVolume({ img: Int16Array.from(Array.from({ length: 400 }, (_, i) => i)) })).toEqual({ kind: 'continuous' });
    expect(classifyVolume({ img: new Float32Array(4) })).toEqual({ kind: 'continuous' });
  });
  it('a uint8 T1 (dense, voxel-to-voxel varying) is continuous; sparse or piecewise-constant ids are labels', () => {
    // T1.mgz-like: background zeros, then a smooth noisy ramp that touches almost every value 1..255.
    const t1 = Uint8Array.from({ length: 8192 }, (_, i) => (i < 1024 ? 0 : 1 + ((i * 37 + (i >> 5)) % 255)));
    expect(classifyVolume({ img: t1 })).toEqual({ kind: 'continuous' });
    // FreeSurfer-normalised: white matter flattened to 110 and a gappy histogram (odd values only) stay continuous.
    const norm = Uint8Array.from({ length: 8192 }, (_, i) => (i < 1024 ? 0 : i % 3 === 0 ? 110 : 1 + 2 * ((i * 37) % 127)));
    expect(classifyVolume({ img: norm })).toEqual({ kind: 'continuous' });
    // aseg-like: sparse FreeSurfer ids in homogeneous blocks.
    const ids = [2, 4, 5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 24, 26, 28, 41, 43, 44, 46, 47, 49, 50, 51, 52, 53, 54, 58, 60, 251, 255];
    const aseg = Uint8Array.from({ length: 8192 }, (_, i) => (i < 1024 ? 0 : ids[(i >> 8) % ids.length]));
    expect(classifyVolume({ img: aseg }).kind).toBe('labels');
    // A contiguous parcellation (ids 1..100, every one present) is still labels: its regions are constant.
    const parc = Uint8Array.from({ length: 12800 }, (_, i) => 1 + (i >> 7) % 100);
    expect(classifyVolume({ img: parc }).kind).toBe('labels');
  });
  it('caches the scan on the volume', () => {
    const v: any = { img: Uint8Array.from([0, 1, 2]) };
    classifyVolume(v);
    v.img = Uint8Array.from([0, 9]);
    expect(classifyVolume(v)).toEqual({ kind: 'labels', labels: [1, 2] });
  });
});

describe('planGlassLayer', () => {
  it('one mesh per label for label maps, tinted from the layer colormap', () => {
    const item = planGlassLayer('seg.nii.gz', { img: Uint8Array.from([0, 1, 3]), colormap: 'actc', cal_min: 0, cal_max: 3 }, lookup)!;
    expect(item.kind).toBe('labels');
    expect(item.labels).toEqual([1, 3]);
    expect(item.labelColors![3]).toEqual([255, 0, 200]);
    expect(item.strength).toBe(1);
  });
  it('prefers the label LUT of the volume', () => {
    const colormapLabel = { lut: Uint8ClampedArray.from([0, 0, 0, 0, 10, 20, 30, 255]), min: 0, max: 1 };
    expect(labelColor({ colormapLabel }, 1, lookup)).toEqual([10, 20, 30]);
  });
  it('binary masks become an isosurface halfway to their value, in the layer colour', () => {
    const item = planGlassLayer('lesion.nii.gz', { img: Uint8Array.from([0, 1]), colormap: 'red' }, lookup)!;
    expect(item).toMatchObject({ kind: 'iso', iso: 0.5, strength: 1 });
  });
  it('greyscale binary masks get the neutral glass tint', () => {
    expect(planGlassLayer('roi.nii.gz', { img: Uint8Array.from([0, 1]), colormap: 'gray' }, lookup)!.color).toEqual(GLASS_TINT);
  });
  it('continuous volumes (anatomy, FA maps) get no glass at all', () => {
    expect(planGlassLayer('t1.nii.gz', { img: Float32Array.from([0, 100.5, 250.25]), colormap: 'gray', cal_min: 10, cal_max: 110 }, lookup)).toBeNull();
    expect(planGlassLayer('fa.nii.gz', { img: Float32Array.from([0, 0.2, 0.9]), colormap: 'hot', cal_min: 0.4, cal_max: 0.9 }, lookup)).toBeNull();
  });
  it('is planned whatever the layer opacity: opacity is a display state, not a reason to refetch', () => {
    expect(planGlassLayer('x', { img: Uint8Array.from([0, 1]) }, lookup)).not.toBeNull();
  });
});

describe('hidden layers keep their surfaces', () => {
  const sourceOf = new Map([['a|labels', 'a.nii'], ['b|iso|0.5', 'b.nii']]);
  it('keeps surfaces of an unloaded layer that is still in the rail, drops the rest', () => {
    const keep = retainedGlassKeys(['a|labels', 'b|iso|0.5'], new Set(), sourceOf, new Set(['a.nii']), new Set());
    expect([...keep]).toEqual(['a|labels']);
  });
  it('drops a stale variant of a layer that is loaded under another key, and never keeps wanted keys', () => {
    expect(retainedGlassKeys(['a|labels'], new Set(), sourceOf, new Set(['a.nii']), new Set(['a.nii'])).size).toBe(0);
    expect(retainedGlassKeys(['a|labels'], new Set(['a|labels']), sourceOf, new Set(['a.nii']), new Set()).size).toBe(0);
  });
});

describe('more labels than the glass limit', () => {
  it('flags a piecewise-constant integer map over the limit; a dense scan is not flagged', () => {
    const n = MAX_GLASS_LABELS + 40;
    const parc = Uint16Array.from({ length: n * 64 }, (_, i) => 1 + Math.floor(i / 64));
    expect(classifyVolume({ img: parc })).toEqual({ kind: 'continuous', overLimit: true });
    expect(planGlassLayer('p', { img: parc }, lookup)).toBeNull();
    const t1 = Int16Array.from({ length: 4000 }, (_, i) => (i * 37) % 1000);
    expect(classifyVolume({ img: t1 })).toEqual({ kind: 'continuous' });
  });
  it('labelColor resolves __meridianLabelColors before compacted colormapLabel indices', () => {
    const compactVol: any = {
      img: Int16Array.from([0, 2]),
      colormapLabel: { min: 0, max: 3, lut: Uint8ClampedArray.from([0, 0, 0, 0, 0, 0, 0, 0, 60, 20, 220, 255, 0, 0, 0, 0]) },
      __meridianLabelColors: new Map([[1024, [60, 20, 220]], [1018, [220, 180, 140]]]),
    };
    expect(labelColor(compactVol, 1024, lookup)).toEqual([60, 20, 220]);
    expect(labelColor(compactVol, 1018, lookup)).toEqual([220, 180, 140]);
  });
});
