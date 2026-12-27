import { describe, expect, it } from 'vitest';
import { GHOST_FACTOR, effectiveOpacity, modeOf, nextMode, pruneGhost } from './layerDisplayMode';

describe('layerDisplayMode', () => {
  it('cycles solid -> ghost -> hidden -> solid', () => {
    expect(nextMode('solid')).toBe('ghost');
    expect(nextMode('ghost')).toBe('hidden');
    expect(nextMode('hidden')).toBe('solid');
  });
  it('derives mode from hide state and ghost set; hidden wins', () => {
    expect(modeOf(false, false)).toBe('solid');
    expect(modeOf(false, true)).toBe('ghost');
    expect(modeOf(true, true)).toBe('hidden');
  });
  it('ghost opacity is 0.3 of the chosen opacity (volumes and surface meshes); solid is untouched', () => {
    expect(GHOST_FACTOR).toBe(0.3);
    expect(effectiveOpacity(1, true)).toBeCloseTo(0.3);
    expect(effectiveOpacity(0.5, true)).toBeCloseTo(0.15);
    expect(effectiveOpacity(0.5, false)).toBe(0.5);
  });
  it('prunes ghost entries for layers no longer loaded or selected, keeping identity when unchanged', () => {
    const g = new Set(['a', 'b']);
    expect(pruneGhost(g, ['a', 'b', 'c'])).toBe(g);
    expect([...pruneGhost(g, ['a'])]).toEqual(['a']);
    expect(pruneGhost(g, []).size).toBe(0);
  });
});
