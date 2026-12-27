import { describe, expect, it } from 'vitest';
import { azimuthDragSign } from './cameraDrag';

describe('azimuthDragSign', () => {
  it.each([
    [0, 1], [45, 1], [89, 1], [-89, 1], [91, -1], [180, -1], [-91, -1], [-180, -1],
    [269, -1], [271, 1], [359, 1], [450, 1], [-270, 1], [-450, 1], [600, -1],
  ])('elevation %d -> %d', (el, sign) => {
    expect(azimuthDragSign(el)).toBe(sign);
  });
});
