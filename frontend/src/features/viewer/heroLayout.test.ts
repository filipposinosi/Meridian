import { describe, expect, it } from 'vitest';
import { HERO_FRACTION, heroLayoutFor } from './heroLayout';

describe('heroLayoutFor', () => {
  it('uses the hero column layout on landscape and square stages', () => {
    for (const [w, h] of [[1000, 600], [800, 800]]) {
      expect(heroLayoutFor(w, h)).toEqual({ multiplanarLayout: 1, heroImageFraction: HERO_FRACTION, heroFrac: HERO_FRACTION });
    }
  });
  it('falls back to the plain grid with no split on a portrait stage', () => {
    expect(heroLayoutFor(500, 900)).toEqual({ multiplanarLayout: 2, heroImageFraction: 0, heroFrac: 1 });
  });
  it('uses the plain grid on a landscape stage in grid mode', () => {
    expect(heroLayoutFor(1000, 600, 'grid')).toEqual({ multiplanarLayout: 2, heroImageFraction: 0, heroFrac: 1 });
  });
});
