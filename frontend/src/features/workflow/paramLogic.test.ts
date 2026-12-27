import { describe, expect, it } from 'vitest';
import {
  buildModulePayload, defaultParams, minimalStoredDefaults, withStoredDefaults, storedChoice, isModified, isVisible, nonDefaultParams, type ParamInput,
} from './paramLogic';

const inputs: ParamInput[] = [
  { name: 'sift', type: 'boolean', default: true },
  { name: 'count', type: 'integer', default: 100, min: 1, max: 500 },
  { name: 'cutoff', type: 'number', default: null, nullable: true, visibleWhen: { field: 'choice', equals: 'a' } },
  { name: 'dep', type: 'number', default: 1, visibleWhen: { field: 'sift', equals: true } },
  { name: 'atlases', type: 'multiselect', default: ['x', 'y'], options: [{ value: 'x' }, { value: 'y' }] },
];

describe('isVisible', () => {
  it('handles no condition, equals, in, all and param-field fallback to default', () => {
    expect(isVisible(null, 'a', {}, inputs)).toBe(true);
    expect(isVisible({ field: 'choice', equals: 'a' }, 'a', {}, inputs)).toBe(true);
    expect(isVisible({ field: 'choice', equals: 'a' }, 'b', {}, inputs)).toBe(false);
    expect(isVisible({ field: 'choice', in: ['a', 'b'] }, 'b', {}, inputs)).toBe(true);
    expect(isVisible({ field: 'sift', equals: true }, 'a', {}, inputs)).toBe(true);
    expect(isVisible({ field: 'sift', equals: true }, 'a', { sift: false }, inputs)).toBe(false);
    const all = { all: [{ field: 'choice', equals: 'a' }, { field: 'sift', equals: true }] };
    expect(isVisible(all, 'a', {}, inputs)).toBe(true);
    expect(isVisible(all, 'a', { sift: false }, inputs)).toBe(false);
    expect(isVisible(all, 'b', {}, inputs)).toBe(false);
  });
});

describe('modified helpers', () => {
  it('compares against defaults, order-insensitive for arrays, null-safe', () => {
    expect(isModified(inputs[1], {})).toBe(false);
    expect(isModified(inputs[1], { count: 100 })).toBe(false);
    expect(isModified(inputs[1], { count: 5 })).toBe(true);
    expect(isModified(inputs[4], { atlases: ['y', 'x'] })).toBe(false);
    expect(isModified(inputs[4], { atlases: ['x'] })).toBe(true);
    expect(isModified(inputs[2], { cutoff: null })).toBe(false);
    expect(isModified(inputs[2], { cutoff: 0.1 })).toBe(true);
  });
  it('nonDefaultParams lists only visible modified params', () => {
    const vals = { count: 5, cutoff: 0.2, sift: false, dep: 9 };
    expect(nonDefaultParams(inputs, vals, 'b').map((i: ParamInput) => i.name)).toEqual(['sift', 'count']);
    expect(nonDefaultParams(inputs, vals, 'a').map((i: ParamInput) => i.name)).toEqual(['sift', 'count', 'cutoff']);
  });
  it('defaultParams skips undefined defaults', () => {
    expect(defaultParams(inputs)).toMatchObject({ sift: true, count: 100, cutoff: null });
  });
});

describe('buildModulePayload', () => {
  it('includes the full params object next to choice and inputs', () => {
    expect(buildModulePayload({ choice: 'a', inputs: {}, params: { count: 5, sift: true } }, {}))
      .toEqual({ inputs: {}, choice: 'a', params: { count: 5, sift: true } });
  });
  it('uses choices for multi-select and omits empty params', () => {
    expect(buildModulePayload({ choices: ['x'], inputs: {}, params: {} }, { multiSelect: true }))
      .toEqual({ inputs: {}, choices: ['x'] });
  });
  it('returns null when nothing selected', () => {
    expect(buildModulePayload({ inputs: {} }, {})).toBeNull();
    expect(buildModulePayload(undefined, {})).toBeNull();
  });
  it('sends params alone when only params exist', () => {
    expect(buildModulePayload({ inputs: {}, params: { a: 1 } }, {})).toEqual({ inputs: {}, params: { a: 1 } });
  });
});

describe('stored module defaults', () => {
  const pin = inputs.map((i) => ({ ...i, kind: 'param' }));
  it('overlays stored defaults on the factory defaults', () => {
    const eff = withStoredDefaults(pin, { count: 250, unknown: 1 });
    expect(defaultParams(eff).count).toBe(250);
    expect(defaultParams(eff).sift).toBe(true);
  });
  it('modified/non-default compare against the effective default', () => {
    const eff = withStoredDefaults(pin, { count: 250 });
    expect(isModified(eff.find((i) => i.name === 'count')!, { count: 250 })).toBe(false);
    expect(isModified(eff.find((i) => i.name === 'count')!, { count: 100 })).toBe(true);
    expect(nonDefaultParams(eff, defaultParams(eff)).length).toBe(0);
  });
  it('no stored defaults leaves inputs untouched', () => {
    expect(withStoredDefaults(pin, undefined)).toBe(pin);
  });
  it('minimalStoredDefaults drops values equal to the factory default', () => {
    expect(minimalStoredDefaults(pin, { count: 100, sift: false })).toEqual({ sift: false });
  });
});

describe('storedChoice', () => {
  it('uses the saved framework only while it is still offered', () => {
    expect(storedChoice({ choice: 'b' }, 'a', ['a', 'b'])).toBe('b');
    expect(storedChoice({ choice: 'gone' }, 'a', ['a', 'b'])).toBe('a');
    expect(storedChoice({}, 'a')).toBe('a');
    expect(storedChoice(undefined, 'a')).toBe('a');
  });
});
