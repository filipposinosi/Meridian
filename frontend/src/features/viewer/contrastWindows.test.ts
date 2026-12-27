import { describe, expect, it } from 'vitest';
import {
  activePreset, buildHistogram, displayShift, formatValue, levelWidth, presetDetail, presetsFor, presetWindow, ticksFor, toFraction, volumeRange, windowFromLevelWidth,
} from './contrastWindows';
import type { VolumeStats } from './modality';

const stats = (over: Partial<VolumeStats> = {}): VolumeStats => {
  const histNonZero = new Uint32Array(4096);
  histNonZero[1000] = 100; histNonZero[3000] = 10;
  return { min: -1000, max: 3000, total: 110, nonZero: 110, integer: true, bins: 4096, floor: -1000, histAll: histNonZero, histNonZero, ms: 0, ...over };
};
const R = { min: -1000, max: 3000 };

describe('contrastWindows', () => {
  it('lists presets per modality with Full range last', () => {
    expect(presetsFor('ct').map(p => p.id)).toEqual(['brain', 'subdural', 'stroke', 'softTissue', 'bone', 'temporalBone', 'vessels', 'full']);
    expect(presetsFor('t1').map(p => p.id)).toEqual(['auto', 'gmWm', 'highContrast', 'full']);
    expect(presetsFor('mri').map(p => p.id)).toEqual(['auto', 'highContrast', 'bright', 'full']);
    expect(presetsFor('t1c').map(p => p.id)).toEqual(['auto', 'enhancement', 'vessels', 'gmWm', 'full']);
    expect(presetsFor('flair').map(p => p.id)).toEqual(['auto', 'lesionEdema', 'parenchyma', 'full']);
    expect(presetsFor('t2').map(p => p.id)).toContain('lesionEdema');
  });
  it('picks sequence-specific MRI presets from the file name and keeps lists within 9', () => {
    expect(presetsFor('mri', 'sub-01_acq-tof_angio.nii.gz').map(p => p.id)).toContain('smallVessels');
    expect(presetsFor('mri', 'sub-01_dwi.nii.gz').map(p => p.id)).toContain('restriction');
    expect(presetsFor('mri', 'sub-01_ADC.nii.gz').map(p => p.id)).toEqual(['auto', 'parenchyma', 'full']);
    expect(presetsFor('mri', 'sub-01_FA.nii.gz').map(p => p.id)).toContain('whiteMatter');
    expect(presetsFor('t1', 'sub-01_T1w.nii.gz').map(p => p.id)).toContain('gmWm');
    for (const m of ['ct', 't1', 't1c', 't2', 'flair', 'mri'] as const) expect(presetsFor(m).length).toBeLessThanOrEqual(9);
    expect(presetDetail(presetsFor('ct')[0])).toBe('L 40 / W 80 HU');
    expect(presetDetail(presetsFor('t1')[1])).toBe('P10\u2013P90');
    expect(presetsFor('label').map(p => p.id)).toEqual(['full']);
  });
  it('resolves CT windows in HU and shifts zero-based CT', () => {
    const bone = presetsFor('ct')[4];
    expect(presetWindow(bone, R, 0, null)).toEqual({ lo: -800, hi: 2000 });
    const zb = { min: 0, max: 4000 };
    expect(presetWindow(presetsFor('ct')[3], zb, displayShift(true), null)).toEqual({ lo: 1024 + 50 - 200, hi: 1024 + 50 + 200 });
  });
  it('clamps to the range and falls back to full when empty', () => {
    expect(presetWindow(presetsFor('ct')[4], { min: -100, max: 500 }, 0, null)).toEqual({ lo: -100, hi: 500 });
    expect(presetWindow(presetsFor('ct')[0], { min: 900, max: 1000 }, 0, null)).toEqual({ lo: 900, hi: 1000 });
  });
  it('round-trips level/width and shifts instead of squeezing', () => {
    expect(levelWidth({ lo: 0, hi: 100 })).toEqual({ level: 50, width: 100 });
    expect(windowFromLevelWidth(990, 100, { lo: 0, hi: 1000 })).toEqual({ lo: 900, hi: 1000 });
    expect(windowFromLevelWidth(0, 5000, { lo: 0, hi: 1000 })).toEqual({ lo: 0, hi: 1000 });
  });
  it('finds the active preset within tolerance', () => {
    const w = presetWindow(presetsFor('ct')[4], R, 0, null);
    expect(activePreset(presetsFor('ct'), toFraction(w.lo, R), toFraction(w.hi, R), R, 0, null)).toBe('bone');
    expect(activePreset(presetsFor('ct'), 0.3, 0.31, R, 0, null)).toBeNull();
    expect(activePreset(presetsFor('ct'), 0, 1, R, 0, null)).toBe('full');
  });
  it('builds a normalised log histogram', () => {
    const h = buildHistogram(stats(), R, 64);
    expect(h).toHaveLength(64);
    expect(Math.max(...h)).toBe(1);
    expect(h.filter(v => v > 0)).toHaveLength(2);
  });
  it('ticks: CT anchors inside the range, MRI min/median/max', () => {
    // Fat (-100) sits too close to Soft (40) on a full CT range: it yields so labels never overlap.
    expect(ticksFor('ct', R, 0, null).map(t => t.value)).toEqual([-1000, 40, 700, 3000]);
    expect(ticksFor('ct', { min: 0, max: 4000 }, -1024, null).map(t => t.value)).toEqual([-1000, 40, 700]);
    expect(ticksFor('ct', R, 0, null, 0).map(t => t.value)).toEqual([-1000, -100, 40, 700, 3000]);
    expect(ticksFor('t1', { min: 0, max: 100 }, 0, null).map(t => t.labelKey)).toHaveLength(3);
  });
  it('formatValue keeps significant digits on tiny scalar ranges (AD/RD/ADC)', () => {
    expect(formatValue(0.0017)).toBe('0.0017');
    expect(formatValue(0.00034)).toBe('0.00034');
    expect(formatValue(0.94)).toBe('0.94');
    expect(formatValue(1234.6)).toBe('1235');
    expect(formatValue(0)).toBe('0');
  });
  it('volumeRange: ignores a degenerate header range and falls back to data stats', () => {
    const vol: any = { global_min: 0, global_max: 0, cal_min: 0, cal_max: 0 };
    expect(volumeRange(vol, { min: 0, max: 0.0034 })).toEqual({ min: 0, max: 0.0034 });
    expect(volumeRange({ global_min: 0, global_max: 0.94 }, null)).toEqual({ min: 0, max: 0.94 });
    expect(volumeRange({}, null)).toEqual({ min: 0, max: 1 });
  });
});
