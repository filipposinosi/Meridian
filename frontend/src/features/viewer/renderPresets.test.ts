import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  RENDER_PRESET_IDS, applyRenderPreset, getAppliedRenderPreset, getRenderPreset,
  parseRenderPreset, getLayerTissue, setLayerModality, setLayerTissuePreset,
  setLayerTissueCustomStops, setLayerTissueMacro, resetLayerTissueCustom, canLayerHaveTissue, setLayerTissueContrastWindow,
} from './renderPresets';
import * as cineProgram from '../../lib/cineProgram';

// The cinematic program needs a WebGL context; here it is a controllable stand-in (the real one is
// exercised by the Playwright render gates).
const cine = vi.hoisted(() => ({ active: new WeakSet<object>(), fail: false, log: [] as string[] }));
vi.mock('../../lib/cineProgram', () => ({
  activateCine: vi.fn((nv: object) => {
    cine.log.push('activate');
    if (cine.fail) return false;
    cine.active.add(nv);
    return true;
  }),
  deactivateCine: vi.fn((nv: object) => { cine.log.push('deactivate'); cine.active.delete(nv); }),
  isCineActive: vi.fn((nv: object) => cine.active.has(nv)),
  getCineStatus: vi.fn(() => ({ state: cine.fail ? 'fallback' : 'off', reason: cine.fail ? 'boom' : null, bytes: 0, layers: 0 })),
  getCineParams: vi.fn(), setCineParams: vi.fn(), subscribeCineStatus: vi.fn(), refreshCineLayers: vi.fn(),
}));

const presetsDir = path.join(__dirname, 'presets');
const rawPresets = () => fs.readdirSync(presetsDir).filter(f => f.endsWith('.json'))
  .map(f => JSON.parse(fs.readFileSync(path.join(presetsDir, f), 'utf8')));

function mockNv(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const nv: any = {
    calls,
    opts: { gradientAmount: 0, gradientOpacity: 0, renderSilhouette: 0, ...over },
    volumes: [{ id: 'vol0', colormap: 'gray' }],
    addColormap: vi.fn(),
    refreshLayers: vi.fn(),
    setColormap: vi.fn(),
    setGradientOpacity: vi.fn(async (g: number) => { nv.opts.gradientOpacity = g; calls.push(`gradOp:${g}`); }),
    setVolumeRenderIllumination: vi.fn(async (g: number) => { nv.opts.gradientAmount = g; calls.push(`illum:${g}`); }),
    drawScene: vi.fn(),
  };
  return nv;
}

const fresh = (over: Record<string, unknown> = {}) => {
  cine.fail = false;
  cine.log.length = 0;
  vi.mocked(cineProgram.activateCine).mockClear();
  return mockNv(over);
};

describe('preset registry', () => {
  it('ships planning-safe and cinematic, and the id list matches the JSON files', () => {
    expect(rawPresets().map(p => p.id).sort()).toEqual(['cinematic', 'planning-safe']);
    expect([...RENDER_PRESET_IDS].sort()).toEqual(['cinematic', 'planning-safe']);
  });

  it('every shipped preset validates and only planning-safe is planningSafe', () => {
    for (const raw of rawPresets()) expect(() => parseRenderPreset(raw)).not.toThrow();
    expect(RENDER_PRESET_IDS.map(getRenderPreset).filter(p => p.planningSafe).map(p => p.id)).toEqual(['planning-safe']);
  });

  it('cinematic defaults keep rim and depth cue off, tissue on', () => {
    expect(getRenderPreset('cinematic').cine).toMatchObject({
      specular: 0.3, rim: 0, depthCue: 0, exposure: 0.85, tissue: 1,
      subsurface: 0.45, boundary: 0.2, peelMm: 0, lightAzimuth: 35, lightElevation: 40,
    });
  });

  it('rejects unknown keys, missing keys and out-of-range values', () => {
    const base = rawPresets().find(p => p.id === 'cinematic');
    expect(() => parseRenderPreset({ ...base, extra: 1 })).toThrow(/unknown key "extra"/);
    const { cine: _c, ...missing } = base;
    expect(() => parseRenderPreset(missing)).toThrow(/missing key "cine"/);
    expect(() => parseRenderPreset({ ...base, planningSafe: true })).toThrow(/planningSafe/);
    expect(() => parseRenderPreset({ ...base, matcap: null })).toThrow(/unknown key "matcap"/);
    for (const [k, v] of [
      ['ao', 2], ['shadow', -0.1], ['hd', 2], ['oversample', 5], ['oversample', 0.5], ['tissue', 2],
      ['contrast', 9], ['specular', 1.1], ['rim', -1], ['depthCue', 2], ['exposure', 0.4], ['exposure', 2.1],
      ['subsurface', -0.1], ['subsurface', 1.2], ['boundary', -0.1], ['boundary', 1.2],
      ['peelMm', -1], ['peelMm', 45], ['lightAzimuth', -185], ['lightAzimuth', 185],
      ['lightElevation', -95], ['lightElevation', 95], ['extra', 1],
    ] as const) {
      expect(() => parseRenderPreset({ ...base, cine: { ...base.cine, [k]: v } })).toThrow(new RegExp(`cine\\.${k}`));
    }
    for (const k of ['shadow', 'tissue', 'hd', 'specular', 'rim', 'depthCue', 'exposure']) {
      const { [k]: _x, ...rest } = base.cine;
      expect(() => parseRenderPreset({ ...base, cine: rest })).toThrow(new RegExp(`cine\\.${k}`));
    }
  });

  it('allows the 5 new optics parameters to be optional in raw JSON with exact defaults', () => {
    const base = rawPresets().find(p => p.id === 'cinematic');
    const { subsurface, boundary, peelMm, lightAzimuth, lightElevation, ...oldCine } = base.cine;
    const parsed = parseRenderPreset({ ...base, cine: oldCine });
    expect(parsed.cine).toMatchObject({
      subsurface: 0.45,
      boundary: 0.2,
      peelMm: 0,
      lightAzimuth: 35,
      lightElevation: 40,
    });
  });

  it('tissue custom helpers delegate to tissueMod and refresh cine layers when successful', () => {
    const nv = mockNv();
    // Non-existent volume returns false
    expect(setLayerTissueCustomStops(nv, 'nope', null)).toBe(false);
    expect(setLayerTissueMacro(nv, 'nope', {})).toBe(false);
    expect(resetLayerTissueCustom(nv, 'nope')).toBe(false);

    // Existing volume delegates and calls refreshCineLayers
    expect(setLayerTissueMacro(nv, 'vol0', { shiftPct: 0.1 })).toBe(true);
    expect(cineProgram.refreshCineLayers).toHaveBeenCalledWith(nv);

    expect(setLayerTissueCustomStops(nv, 'vol0', null)).toBe(true);
    expect(resetLayerTissueCustom(nv, 'vol0')).toBe(true);
  });

  it('throws for an unknown preset id', () => {
    expect(() => getRenderPreset('nope')).toThrow(/Unknown render preset/);
    expect(() => getRenderPreset('clinical-matte')).toThrow(/Unknown render preset/);
  });
});

describe('applyRenderPreset', () => {
  it('cinematic runs the recolour program with the preset params and selects the plain shader first', async () => {
    const nv = fresh({ gradientAmount: 0.3, gradientOpacity: 0.1 });
    await applyRenderPreset(nv, 'cinematic');
    expect(cineProgram.activateCine).toHaveBeenLastCalledWith(nv, getRenderPreset('cinematic').cine);
    expect(nv.opts.gradientAmount).toBe(0);
    expect(nv.calls.indexOf('gradOp:0')).toBeLessThan(nv.calls.indexOf('illum:0'));
    expect(getAppliedRenderPreset(nv)).toBe('cinematic');
  });

  it('planning-safe on a pristine instance changes nothing', async () => {
    const nv = fresh();
    await applyRenderPreset(nv, 'planning-safe');
    expect(nv.calls).toEqual([]);
  });

  it('planning-safe restores the pre-preset render values and leaves the program synchronously', async () => {
    const nv = fresh({ gradientAmount: 0.3, gradientOpacity: 0.1 });
    await applyRenderPreset(nv, 'cinematic');
    await applyRenderPreset(nv, 'cinematic', { planningSafe: true });
    expect(nv.opts.gradientAmount).toBe(0.3);
    expect(nv.opts.gradientOpacity).toBe(0.1);
    expect(getAppliedRenderPreset(nv)).toBe('planning-safe');
    cine.active.add(nv);
    void applyRenderPreset(nv, 'planning-safe');
    expect(cine.active.has(nv)).toBe(false);
  });

  it('never touches volume colormaps', async () => {
    const nv = fresh();
    nv.volumes[0].colormap = 'viridis';
    await applyRenderPreset(nv, 'cinematic');
    await applyRenderPreset(nv, 'planning-safe');
    await applyRenderPreset(nv, 'cinematic');
    expect(nv.volumes[0].colormap).toBe('viridis');
    expect(nv.refreshLayers).not.toHaveBeenCalled();
    expect(nv.setColormap).not.toHaveBeenCalled();
    expect(nv.addColormap).not.toHaveBeenCalled();
  });

  it('only the latest of several queued applies runs', async () => {
    const nv = fresh();
    await Promise.all([applyRenderPreset(nv, 'cinematic'), applyRenderPreset(nv, 'cinematic'), applyRenderPreset(nv, 'cinematic')]);
    expect(cineProgram.activateCine).toHaveBeenCalledTimes(1);
  });

  it('drops queued work for an nv that is no longer current (viewer re-init)', async () => {
    const nv = fresh();
    let current = true;
    const p = applyRenderPreset(nv, 'cinematic', { isCurrent: () => current });
    current = false;
    await p;
    expect(cineProgram.activateCine).not.toHaveBeenCalled();
    expect(nv.drawScene).not.toHaveBeenCalled();
  });

  it('a failed restore rejects and the applied preset reflects what is on screen', async () => {
    const nv = fresh({ gradientAmount: 0.3, gradientOpacity: 0.1 });
    await applyRenderPreset(nv, 'cinematic');
    cine.active.delete(nv);
    nv.setGradientOpacity = vi.fn(async () => { throw new Error('gl lost'); });
    await expect(applyRenderPreset(nv, 'planning-safe')).rejects.toThrow('gl lost');
    expect(getAppliedRenderPreset(nv)).toBe('cinematic');
  });

  it('a failing call does not poison the queue', async () => {
    const nv = fresh({ gradientAmount: 0.3 });
    nv.setGradientOpacity = vi.fn(async () => { throw new Error('boom'); });
    await expect(applyRenderPreset(nv, 'cinematic')).rejects.toThrow('boom');
    nv.setGradientOpacity = vi.fn(async (g: number) => { nv.opts.gradientOpacity = g; });
    await expect(applyRenderPreset(nv, 'planning-safe')).resolves.toBeUndefined();
  });

  it('falls back to planning-safe, with the reason, when the program cannot run', async () => {
    const nv = fresh();
    cine.fail = true;
    await applyRenderPreset(nv, 'cinematic');
    expect(getAppliedRenderPreset(nv)).toBe('planning-safe');
    expect(nv.opts.gradientAmount).toBe(0);
  });

  it('re-applying with the program active re-activates (volumes changed) without touching NiiVue', async () => {
    const nv = fresh();
    await applyRenderPreset(nv, 'cinematic');
    const n = nv.calls.length;
    await applyRenderPreset(nv, 'cinematic');
    expect(nv.calls.length).toBe(n);
    expect(cineProgram.activateCine).toHaveBeenCalledTimes(2);
  });
});

describe('per-layer tissue presets', () => {
  const ctVol = () => ({
    id: 'ct0', name: 'head_ct.nii.gz', hdr: { datatypeCode: 4, scl_slope: 1, scl_inter: 0 }, nVox3D: 6000,
    img: Int16Array.from({ length: 6000 }, (_, i) => (i % 3 === 0 ? -1000 + (i % 9) : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100))),
  });

  it('sets, reads back and clears a layer preset by index or id, and refreshes the cinematic layers', () => {
    const nv: any = { volumes: [ctVol()] };
    vi.mocked(cineProgram.refreshCineLayers).mockClear();
    expect(setLayerTissuePreset(nv, 0, 'ct-bone')).toBe(true);
    expect(getLayerTissue(nv, 'ct0')).toMatchObject({ preset: 'ct-bone', modality: null, detected: { modality: 'ct' } });
    expect(getLayerTissue(nv, 0)!.detected.modality).toBe('ct');
    expect(setLayerModality(nv, 0, 'mri')).toBe(true);
    expect(getLayerTissue(nv, 0)!.modality).toBe('mri');
    expect(setLayerTissuePreset(nv, 'ct0', null)).toBe(true);
    expect(getLayerTissue(nv, 0)!.preset).toBeNull();
    expect(cineProgram.refreshCineLayers).toHaveBeenCalledTimes(3);
  });

  it('refuses a missing layer, a label map and an unknown preset (no refresh)', () => {
    const labels = { id: 'l', name: 'labels.nii.gz', hdr: { datatypeCode: 2 }, img: Uint8Array.from({ length: 600 }, (_, i) => i % 4), nVox3D: 600 };
    const nv: any = { volumes: [labels] };
    vi.mocked(cineProgram.refreshCineLayers).mockClear();
    expect(setLayerTissuePreset(nv, 3, 'ct-bone')).toBe(false);
    expect(setLayerTissuePreset(nv, 0, 'ct-bone')).toBe(false);
    expect(() => setLayerTissuePreset(nv, 0, 'nope')).toThrow(/Unknown tissue preset/);
    expect(cineProgram.refreshCineLayers).not.toHaveBeenCalled();
  });

  it('overlays take presets, custom stops, macros and a contrast window; canLayerHaveTissue tells the UI which layers qualify', () => {
    const grid = { dimsRAS: [3, 2, 3, 4], img2RASstart: [0, 0, 0], img2RASstep: [1, 2, 6] };
    const ov = { ...ctVol(), id: 'fl', name: 'flair.nii.gz', ...grid };
    const bg = { ...ctVol(), ...grid };
    const labels = { id: 'l', name: 'labels.nii.gz', hdr: { datatypeCode: 2 }, img: Uint8Array.from({ length: 600 }, (_, i) => i % 4), nVox3D: 600, ...grid };
    const rgb = { ...ctVol(), id: 'rgb', hdr: { datatypeCode: 2304 }, ...grid };
    const nv: any = { volumes: [bg, ov, labels, rgb] };
    expect([0, 1, 2, 3, 9].map(i => canLayerHaveTissue(nv, i))).toEqual([true, true, false, false, false]);
    expect(canLayerHaveTissue(nv, 'fl')).toBe(true);
    expect(canLayerHaveTissue(nv, ov)).toBe(true);
    vi.mocked(cineProgram.refreshCineLayers).mockClear();
    expect(setLayerTissuePreset(nv, 1, 'ct-bone')).toBe(true);
    expect(setLayerTissueCustomStops(nv, 'fl', [{ at: 100, color: '#FFFFFF', alpha: 0 }, { at: 900, color: '#FFFFFF', alpha: 1 }])).toBe(true);
    expect(setLayerTissueMacro(nv, 'fl', { density: 1.5 })).toBe(true);
    expect(setLayerTissueContrastWindow(nv, 'fl', { low: 0.1, high: 0.8 })).toBe(true);
    expect(resetLayerTissueCustom(nv, 'fl')).toBe(true);
    expect(cineProgram.refreshCineLayers).toHaveBeenCalledTimes(5);
    expect(getLayerTissue(nv, 0)!.preset).toBeNull(); // the background is untouched
    expect(setLayerTissuePreset(nv, 3, 'ct-bone')).toBe(false);
    expect(setLayerTissueContrastWindow(nv, 3, null)).toBe(false);
  });
});
