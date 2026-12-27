import { describe, it, expect } from 'vitest';
import { clamp01, rgbToHsl, hslToRgb } from './color';

describe('clamp01', () => {
  it('clamps below 0 and above 1, passes through in-range values', () => {
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(0.25)).toBe(0.25);
    expect(clamp01(0)).toBe(0);
    expect(clamp01(1)).toBe(1);
  });
});

describe('rgbToHsl', () => {
  it('maps primaries to expected hue with full saturation and 0.5 lightness', () => {
    expect(rgbToHsl(255, 0, 0)).toEqual([0, 1, 0.5]);
    const [gh, gs, gl] = rgbToHsl(0, 255, 0);
    expect(gh).toBeCloseTo(1 / 3);
    expect([gs, gl]).toEqual([1, 0.5]);
    const [bh] = rgbToHsl(0, 0, 255);
    expect(bh).toBeCloseTo(2 / 3);
  });

  it('gray has zero hue and saturation', () => {
    const [h, s, l] = rgbToHsl(128, 128, 128);
    expect(h).toBe(0);
    expect(s).toBe(0);
    expect(l).toBeCloseTo(128 / 255);
  });

  it('black and white have lightness 0 and 1', () => {
    expect(rgbToHsl(0, 0, 0)[2]).toBe(0);
    expect(rgbToHsl(255, 255, 255)[2]).toBe(1);
  });
});

describe('hslToRgb', () => {
  it('gray when saturation is zero', () => {
    expect(hslToRgb(0.3, 0, 0.5)).toEqual([128, 128, 128]);
  });

  it('round-trips primaries, secondary and gray through rgbToHsl', () => {
    const samples: [number, number, number][] = [
      [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255],
      [200, 30, 45], [43, 91, 198], [128, 128, 128], [0, 0, 0], [255, 255, 255],
    ];
    for (const [r, g, b] of samples) {
      const [h, s, l] = rgbToHsl(r, g, b);
      expect(hslToRgb(h, s, l)).toEqual([r, g, b]);
    }
  });
});
