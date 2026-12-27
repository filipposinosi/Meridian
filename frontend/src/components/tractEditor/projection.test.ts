import { describe, expect, it } from 'vitest';
import { canvasPixelRatio } from './projection';

const cv = (width: number, cssWidth: number) => ({ width, getBoundingClientRect: () => ({ width: cssWidth }) });

describe('canvasPixelRatio', () => {
  it('is the backing-store to CSS ratio, independent of window.devicePixelRatio', () => {
    expect(canvasPixelRatio(cv(1600, 800))).toBe(2);
    expect(canvasPixelRatio(cv(800, 800))).toBe(1);
  });
  it('falls back before layout', () => {
    expect(canvasPixelRatio(cv(0, 0))).toBe(window.devicePixelRatio || 1);
    expect(canvasPixelRatio(undefined)).toBe(window.devicePixelRatio || 1);
  });
});
