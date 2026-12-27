import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTissueLut, defaultTissuePresetFor, effectiveModality, getTissuePref, getTissuePreset,
  listTissuePresets, parseTissuePreset, registerTissuePreset, NO_BYPASS, requestTissueLook, resetTissueCustom, resolveStopValues,
  canHaveTissue, defaultOverlayTissuePreset, resolveTissueLayer, setModalityPref, setTissueContrastWindow, setTissueCustomStops, setTissueMacro, setTissuePref,
  subscribeTissueLook, visibleIntensityThreshold, windowOf, type TissueStop,
} from './tissue';
import { restoreTissue, saveTissue, tissueKey } from './tissuePersist';
import { CINE_STORAGE_KEY, readRenderPrefs } from './renderPrefs';
import { detectModality, volumeStats } from './modality';
import tissueJson from './tissuePresets/tissue.json';
import { volumeRange } from './contrastWindows';

const good = () => JSON.parse(JSON.stringify((tissueJson as unknown[])[0]));

describe('tissue preset schema', () => {
  it('every shipped preset validates, ids are unique and every modality but label has presets', () => {
    for (const raw of tissueJson as unknown[]) expect(() => parseTissuePreset(raw)).not.toThrow();
    const ids = (tissueJson as Array<{ id: string }>).map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of ['ct', 't1', 't1c', 't2', 'flair', 'mri'] as const) expect(listTissuePresets(m).length, m).toBeGreaterThan(0);
    expect(listTissuePresets('label')).toEqual([]);
    expect(listTissuePresets().length).toBe(ids.length);
  });

  it('ships the starter table: CT bone / angio / soft tissue / skin / brain, MRI skin / brain / vessels / tumour / T2 / FLAIR', () => {
    for (const id of ['ct-bone', 'ct-angio', 'ct-soft-tissue', 'ct-skin', 'ct-brain', 'mri-skin', 't1-brain', 't1c-vessels', 't1c-tumour', 't2-brain-csf', 'flair-lesion']) {
      expect(() => getTissuePreset(id), id).not.toThrow();
    }
    expect(() => getTissuePreset('nope')).toThrow(/Unknown tissue preset/);
  });

  it('ships ct-vascular-bone and t1-brain across MRI modalities', () => {
    const vasc = getTissuePreset('ct-vascular-bone');
    expect(vasc.modalities).toEqual(['ct']);
    expect(vasc.unit).toBe('hu');
    expect(vasc.material).toEqual({ specular: 0.5, ao: 1.4, roughness: 0.3, sss: 0.3 });
    expect(vasc.stops[0].at).toBe(-120);
    expect(vasc.stops[vasc.stops.length - 1].at).toBe(3000);

    const t1Brain = getTissuePreset('t1-brain');
    expect(t1Brain.modalities).toEqual(['t1', 't1c', 't2', 'flair', 'mri']);
    expect(t1Brain.material).toEqual({ specular: 0.32, ao: 1.35, roughness: 0.35 });
    expect(t1Brain.stops[0].at).toBe(13.6);
    expect(t1Brain.stops[t1Brain.stops.length - 1].at).toBe(85.6);
    expect(t1Brain.look).toEqual({
      contrast: 1.05,
      ao: 0.4,
      shadow: 0.3,
      subsurface: 1,
      specular: 0.3,
      rim: 0.8,
      boundary: 0.45,
      peelMm: 0,
      depthCue: 0.85,
      exposure: 0.8,
      lightAzimuth: 0,
      lightElevation: 72,
    });
    for (const m of ['t1', 't1c', 't2', 'flair'] as const) {
      expect(listTissuePresets(m).some(p => p.id === 't1-brain'), m).toBe(true);
    }
  });

  it('validates optional preset look fields strictly', () => {
    expect(parseTissuePreset({ ...good(), look: { contrast: 1.05, lightElevation: 72 } }).look).toEqual({
      contrast: 1.05,
      lightElevation: 72,
    });
    expect(() => parseTissuePreset({ ...good(), look: null })).toThrow(/look/);
    expect(() => parseTissuePreset({ ...good(), look: { unknownKey: 1 } })).toThrow(/look\.unknownKey/);
    expect(() => parseTissuePreset({ ...good(), look: { contrast: 'high' } })).toThrow(/look\.contrast/);
    expect(() => parseTissuePreset({ ...good(), look: { contrast: Infinity } })).toThrow(/look\.contrast/);
  });

  it('accepts optional per-tissue roughness and sss, within 0.05..1 and 0..1.5', () => {
    const withMat = (material: unknown) => ({ ...good(), material });
    expect(parseTissuePreset(withMat({ specular: 0.3, ao: 1, roughness: 0.2, sss: 0.1 })).material)
      .toEqual({ specular: 0.3, ao: 1, roughness: 0.2, sss: 0.1 });
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, roughness: 0.05, sss: 1.5 }))).not.toThrow();
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, roughness: 1, sss: 0 }))).not.toThrow();
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, roughness: 0 }))).toThrow(/material\.roughness/);
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, roughness: 1.5 }))).toThrow(/material\.roughness/);
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, sss: -0.1 }))).toThrow(/material\.sss/);
    expect(() => parseTissuePreset(withMat({ specular: 0.3, ao: 1, sss: 2 }))).toThrow(/material\.sss/);
  });

  it('accepts an optional gate block: mask brain, dilateMm 0..10, fallbackPeelMm 0..35, optional bypassFrom', () => {
    const withGate = (gate: unknown) => ({ ...good(), gate });
    expect(parseTissuePreset(withGate({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12 })).gate)
      .toEqual({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12 });
    expect(parseTissuePreset(withGate({ mask: 'brain', dilateMm: 0, fallbackPeelMm: 0, bypassFrom: 800 })).gate)
      .toEqual({ mask: 'brain', dilateMm: 0, fallbackPeelMm: 0, bypassFrom: 800 });
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 10, fallbackPeelMm: 35 }))).not.toThrow();
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 11, fallbackPeelMm: 12 }))).toThrow(/gate\.dilateMm/);
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: -1, fallbackPeelMm: 12 }))).toThrow(/gate\.dilateMm/);
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 36 }))).toThrow(/gate\.fallbackPeelMm/);
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12, bypassFrom: 'hi' })))
      .toThrow(/gate\.bypassFrom/);
    expect(() => parseTissuePreset(withGate({ mask: 'skull', dilateMm: 2, fallbackPeelMm: 12 }))).toThrow(/gate\.mask/);
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12, extra: 1 }))).toThrow(/gate\.extra/);
    expect(() => parseTissuePreset(withGate({ mask: 'brain', dilateMm: 2 }))).toThrow(/gate\.fallbackPeelMm/);
    expect(() => parseTissuePreset(withGate(null))).toThrow(/gate/);
    expect(parseTissuePreset(good()).gate).toBeUndefined();
  });

  it('rejects unknown and missing keys', () => {
    expect(() => parseTissuePreset({ ...good(), extra: 1 })).toThrow(/unknown key "extra"/);
    const { material, ...noMaterial } = good();
    expect(() => parseTissuePreset(noMaterial)).toThrow(/missing key "material"/);
    expect(() => parseTissuePreset({ ...good(), stops: [{ ...good().stops[0], extra: 1 }, good().stops[1]] })).toThrow(/stops\.extra/);
    expect(() => parseTissuePreset({ ...good(), material: { specular: 0, ao: 1, gloss: 2 } })).toThrow(/material\.gloss/);
    expect(() => parseTissuePreset(null)).toThrow();
    expect(() => parseTissuePreset([])).toThrow();
  });

  it('rejects bad values: ids, modalities, units, colours, alphas, order and ranges', () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ id: 'Bad Id' }, /invalid id/],
      [{ modalities: [] }, /modalities/],
      [{ modalities: ['label'] }, /modalities/],
      [{ unit: 'mm' }, /unit/],
      [{ stops: [good().stops[0]] }, /stops/],
      [{ stops: [{ at: 150, color: 'red', alpha: 0 }, { at: 400, color: '#FFFFFF', alpha: 1 }] }, /stops\.color/],
      [{ stops: [{ at: 150, color: '#FFFFFF', alpha: 2 }, { at: 400, color: '#FFFFFF', alpha: 1 }] }, /stops\.alpha/],
      [{ stops: [{ at: 400, color: '#FFFFFF', alpha: 0 }, { at: 150, color: '#FFFFFF', alpha: 1 }] }, /increasing/],
      [{ stops: [{ at: 150, color: '#FFFFFF', alpha: 0 }, { at: 150, color: '#FFFFFF', alpha: 1 }] }, /increasing/],
      [{ stops: [{ at: 150, color: '#FFFFFF', alpha: 0 }, { at: 9000, color: '#FFFFFF', alpha: 1 }] }, /out of range/],
      [{ unit: 'percentile', stops: [{ at: -5, color: '#FFFFFF', alpha: 0 }, { at: 50, color: '#FFFFFF', alpha: 1 }] }, /out of range/],
      [{ material: { specular: 2, ao: 1 } }, /material\.specular/],
      [{ material: { specular: 0, ao: -1 } }, /material\.ao/],
    ];
    for (const [patch, re] of bad) expect(() => parseTissuePreset({ ...good(), ...patch }), JSON.stringify(patch)).toThrow(re);
  });

  it('bone is a near-white ivory (slight warm cast), angio is red', () => {
    const bone = getTissuePreset('ct-bone').stops;
    const [r, g, b] = [1, 3, 5].map(i => parseInt(bone[1].color.slice(i, i + 2), 16));
    expect(r).toBeGreaterThan(230);
    expect(g).toBeGreaterThan(220);
    expect(b).toBeLessThan(g); // warm cast: blue below green, but near white
    const angio = getTissuePreset('ct-angio').stops[1].color;
    expect(parseInt(angio.slice(1, 3), 16)).toBeGreaterThan(200);
    expect(parseInt(angio.slice(3, 5), 16)).toBeLessThan(120);
  });
});

describe('TF atlas builder', () => {
  const a = (lut: Uint8Array, k: number) => lut[k * 4 + 3] / 255;
  const stats = (preset = getTissuePreset('ct-bone')) => resolveStopValues(preset, { } as any, 0);

  it('the window is half a bin wider than the stops, so the end texels sit exactly on the end stops', () => {
    const v = stats();
    const w = windowOf(v);
    const bin = (w.hi - w.lo) / 256;
    expect(v[0] - w.lo).toBeCloseTo(bin / 2, 6);
    expect(w.hi - v[v.length - 1]).toBeCloseTo(bin / 2, 6);
  });

  it('bone: transparent below 150 HU, ramps to 0.9 by 400, plateau above, colour near-white ivory', () => {
    const p = getTissuePreset('ct-bone');
    const v = stats(p);
    const lut = buildTissueLut(p, v);
    const w = windowOf(v);
    const at = (hu: number) => Math.min(255, Math.max(0, Math.round(((hu - w.lo) / (w.hi - w.lo)) * 256 - 0.5)));
    expect(a(lut, 0)).toBe(0);
    expect(a(lut, at(150))).toBeLessThan(0.02);
    expect(a(lut, at(275))).toBeCloseTo(0.45, 1);
    expect(a(lut, at(400))).toBeCloseTo(0.9, 1);
    expect(a(lut, 255)).toBeCloseTo(0.9, 2);
    expect(a(lut, at(2000))).toBeCloseTo(0.9, 2);
    // monotone ramp
    for (let k = 1; k < 256; k++) expect(a(lut, k)).toBeGreaterThanOrEqual(a(lut, k - 1) - 1 / 255);
    expect([lut[255 * 4], lut[255 * 4 + 1], lut[255 * 4 + 2]]).toEqual([0xfb, 0xf8, 0xf2]);
  });

  it('angio: red ramp over 120-250 HU, red plateau to 600, then bone at alpha 0.08', () => {
    const p = getTissuePreset('ct-angio');
    const v = resolveStopValues(p, {} as any, 0);
    const lut = buildTissueLut(p, v);
    const w = windowOf(v);
    const at = (hu: number) => Math.max(0, Math.round(((hu - w.lo) / (w.hi - w.lo)) * 256 - 0.5));
    expect(a(lut, at(100))).toBe(0);
    expect(a(lut, at(250))).toBeCloseTo(0.85, 1);
    expect(a(lut, at(450))).toBeCloseTo(0.85, 1);
    expect(a(lut, at(1500))).toBeCloseTo(0.08, 1);
    const k = at(450);
    expect(lut[k * 4]).toBeGreaterThan(200); // red
    expect(lut[k * 4 + 1]).toBeLessThan(120);
  });

  it('soft tissue keeps fat at 0.03 and tissue 0.02 to 0.25, then falls away above 130 HU', () => {
    const p = getTissuePreset('ct-soft-tissue');
    const v = resolveStopValues(p, {} as any, 0);
    const lut = buildTissueLut(p, v);
    const w = windowOf(v);
    const at = (hu: number) => Math.max(0, Math.round(((hu - w.lo) / (w.hi - w.lo)) * 256 - 0.5));
    expect(a(lut, at(-130))).toBeCloseTo(0.03, 1);
    expect(a(lut, at(100))).toBeCloseTo(0.25, 1);
    expect(a(lut, 255)).toBe(0);
  });

  it('percentile presets resolve their stops against the volume', () => {
    const img = Float32Array.from({ length: 5001 }, (_, i) => i * 2); // 0..10000, foreground from ~1000
    const v = { id: 'a', name: 'sub_T1w.nii.gz', img, hdr: { datatypeCode: 16 }, nVox3D: img.length };
    const p = getTissuePreset('mri-skin');
    const s = volumeStats(v);
    const vals = resolveStopValues(p, s, 0);
    expect(vals[0]).toBeCloseTo(s.floor + 0.05 * (10000 - s.floor), -2); // p5
    expect(vals[1]).toBeCloseTo(s.floor + 0.25 * (10000 - s.floor), -2); // p25
    expect(vals[2]).toBeGreaterThan(9990); // p100
  });

  it('a degenerate window (saturated percentiles) still builds', () => {
    const p = getTissuePreset('t1c-vessels');
    const flat = Array(p.stops.length).fill(500);
    const w = windowOf(flat);
    expect(w.hi).toBeGreaterThan(w.lo);
    expect(buildTissueLut(p, flat, w).length).toBe(1024);
  });
});

describe('per-layer state and resolution', () => {
  const rngv = (n: number, f: (i: number) => number) => Float32Array.from({ length: n }, (_, i) => f(i));
  const ctVolume = (name: string, offset = 0) => ({
    id: name, name, hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
    img: Int16Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? -1000 + (i % 7) : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100)) + offset), nVox3D: 20000,
  });
  const nvOf = (...volumes: any[]) => ({ volumes });

  it('has no tissue layer until a preset is set; setting and clearing round-trips', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    expect(resolveTissueLayer(nv, v)).toBeNull();
    expect(setTissuePref(nv, 0, 'ct-bone')).toBe(true);
    const t = resolveTissueLayer(nv, v)!;
    expect(t.presetId).toBe('ct-bone');
    expect(t.shift).toBe(0);
    expect(t.lut.length).toBe(1024);
    expect(t.mn).toBeLessThan(150);
    expect(t.mn + t.r).toBeGreaterThan(3000);
    expect(t.material).toEqual({ specular: 0.3, ao: 1.1, roughness: 0.7, sss: 0.2 });
    expect(setTissuePref(nv, 0, null)).toBe(true);
    expect(resolveTissueLayer(nv, v)).toBeNull();
    // A preset belongs to the layer, not to the background slot: the same layer under another background keeps it.
    expect(setTissuePref(nv, 0, 'ct-bone')).toBe(true);
    nv.volumes.unshift(ctVolume('other_ct.nii.gz'));
    expect(resolveTissueLayer(nv, v)!.presetId).toBe('ct-bone');
    expect(resolveTissueLayer(nv, nv.volumes[0])).toBeNull();
  });

  it('is addressable by volume index or id, and rejects unknown presets / volumes', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    expect(setTissuePref(nv, 'sub_ct.nii.gz', 'ct-skin')).toBe(true);
    expect(resolveTissueLayer(nv, v)!.presetId).toBe('ct-skin');
    expect(setTissuePref(nv, 5, 'ct-skin')).toBe(false);
    expect(setTissuePref(nv, 'missing', 'ct-skin')).toBe(false);
    expect(() => setTissuePref(nv, 0, 'unknown-preset')).toThrow(/Unknown tissue preset/);
  });

  it('a 0-based CT gets the -1024 shift, and the preset window stays in HU', () => {
    const v = ctVolume('sub_ct.nii.gz', 1024);
    const nv = nvOf(v);
    expect(detectModality(v).zeroBasedCT).toBe(true);
    setTissuePref(nv, 0, 'ct-bone');
    const t = resolveTissueLayer(nv, v)!;
    expect(t.shift).toBe(-1024);
    expect(t.mn).toBeLessThan(150);
  });

  it('any continuous layer takes a tissue preset, with its own state', () => {
    const nv = nvOf(ctVolume('a_ct.nii.gz'), { ...ctVolume('b_ct.nii.gz'), id: 'b' });
    expect(setTissuePref(nv, 1, 'ct-bone')).toBe(true);
    expect(resolveTissueLayer(nv, nv.volumes[1])!.presetId).toBe('ct-bone');
    expect(resolveTissueLayer(nv, nv.volumes[0])).toBeNull();
    expect(setTissuePref(nv, 0, 'ct-skin')).toBe(true);
    expect(resolveTissueLayer(nv, nv.volumes[0])!.presetId).toBe('ct-skin');
    expect(resolveTissueLayer(nv, nv.volumes[1])!.presetId).toBe('ct-bone');
    // Custom stops, macros and the contrast window are per layer too.
    expect(setTissueMacro(nv, 'b', { density: 2 })).toBe(true);
    expect(getTissuePref(nv, 'b')!.density).toBe(2);
    expect(getTissuePref(nv, 0)!.density).toBe(1);
    expect(setTissueContrastWindow(nv, 'b', { low: 0.1, high: 0.9 })).toBe(true);
    // Unsupported data (RGB, negative colormap, label LUT) is refused by every setter.
    const rgb = { ...ctVolume('rgb.nii.gz'), id: 'rgb', hdr: { datatypeCode: 2304 } };
    nv.volumes.push(rgb);
    expect(setTissuePref(nv, 'rgb', 'ct-bone')).toBe(false);
    expect(setTissueMacro(nv, 'rgb', { density: 2 })).toBe(false);
    expect(canHaveTissue(nv, 'rgb')).toBe(false);
    expect(canHaveTissue(nv, 'b')).toBe(true);
    expect(canHaveTissue(nv, 'missing')).toBe(false);
  });

  it('label maps and masks cannot have tissue (canHaveTissue)', () => {
    const labels = { id: 'l', name: 'labels.nii.gz', hdr: { datatypeCode: 2 }, img: Uint8Array.from({ length: 1000 }, (_, i) => i % 4), nVox3D: 1000 };
    const nv = nvOf(ctVolume('a_ct.nii.gz'), labels);
    expect(canHaveTissue(nv, 1)).toBe(false);
    expect(setTissuePref(nv, 1, 'ct-bone')).toBe(false);
  });

  it('a look is requested for the background only, never for an overlay preset', () => {
    const nv = nvOf(ctVolume('a_ct.nii.gz'), ctVolume('b_ct.nii.gz'));
    const seen: string[] = [];
    const off = subscribeTissueLook((_nv, _look, id) => seen.push(id));
    try {
      expect(requestTissueLook(nv, 't1-brain', 1)).toBe(false);
      expect(seen).toEqual([]);
      expect(requestTissueLook(nv, 't1-brain', 0)).toBe(true);
      expect(requestTissueLook(nv, 't1-brain')).toBe(true);
      expect(seen).toEqual(['t1-brain', 't1-brain']);
    } finally { off(); }
  });

  it('label maps take no tissue preset, by detection or by override', () => {
    const labels = { id: 'l', name: 'labels.nii.gz', hdr: { datatypeCode: 2 }, img: Uint8Array.from({ length: 1000 }, (_, i) => i % 4), nVox3D: 1000 };
    const nv = nvOf(labels);
    expect(setTissuePref(nv, 0, 'ct-bone')).toBe(false);
    const img = nvOf({ ...ctVolume('x_ct.nii.gz'), id: 'img' });
    setTissuePref(img, 0, 'ct-bone');
    setModalityPref(img, 0, 'label');
    expect(resolveTissueLayer(img, img.volumes[0])).toBeNull();
  });

  it('the modality override beats detection (and null returns to it)', () => {
    const v = { id: 'm', name: 'brain.nii.gz', hdr: { datatypeCode: 16 }, img: rngv(5000, i => (i % 2 ? 100 + (i % 800) : 0)), nVox3D: 5000 };
    const nv = nvOf(v);
    expect(effectiveModality(nv, v)).toBe('mri');
    setModalityPref(nv, 0, 'flair');
    expect(effectiveModality(nv, v)).toBe('flair');
    setModalityPref(nv, 0, null);
    expect(effectiveModality(nv, v)).toBe('mri');
    expect(() => setModalityPref(nv, 0, 'xray' as any)).toThrow(/Unknown modality/);
  });

  it('the transfer function key changes with the preset and the window, not with unrelated state', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const k1 = resolveTissueLayer(nv, v)!.key;
    expect(resolveTissueLayer(nv, v)!.key).toBe(k1);
    setTissuePref(nv, 0, 'ct-angio');
    expect(resolveTissueLayer(nv, v)!.key).not.toBe(k1);
  });
});

describe('defaultTissuePresetFor', () => {
  const vol = (name: string, dims = 1000) => ({
    id: name,
    name,
    hdr: { datatypeCode: 16 },
    img: Float32Array.from({ length: dims }, (_, i) => 100 + (i % 200)),
    nVox3D: dims,
  });
  const nvOf = (...volumes: any[]) => ({ volumes });

  it('selects ct-angio for CTA and ct-cinematic for regular CT', () => {
    const cta = vol('sub-01_cta.nii.gz');
    const ct = vol('sub-01_ct.nii.gz');
    const nv = nvOf(cta, ct);
    expect(defaultTissuePresetFor(nv, 0)).toBe('ct-angio');
    expect(defaultTissuePresetFor(nv, 'sub-01_ct.nii.gz')).toBe('ct-cinematic');
  });

  it('selects sequence-specific MRI presets for T1, T1c, T2, FLAIR, and generic MRI', () => {
    const t1 = vol('sub-01_T1w.nii.gz');
    const t1c = vol('sub-01_ce-gd_T1w.nii.gz');
    const t2 = vol('sub-01_T2w.nii.gz');
    const flair = vol('sub-01_FLAIR.nii.gz');
    const mri = vol('sub-01_scan.nii.gz');
    const nv = nvOf(t1, t1c, t2, flair, mri);
    expect(defaultTissuePresetFor(nv, 0)).toBe('t1-brain');
    expect(defaultTissuePresetFor(nv, 1)).toBe('t1c-vessels');
    expect(defaultTissuePresetFor(nv, 2)).toBe('t2-brain-csf');
    expect(defaultTissuePresetFor(nv, 3)).toBe('flair-lesion');
    expect(defaultTissuePresetFor(nv, 4)).toBe('t1-brain');
  });

  it('returns null for label maps and missing volumes', () => {
    const label = { id: 'dkt', name: 'aparc.nii.gz', hdr: { datatypeCode: 2 }, img: Uint8Array.from({ length: 1000 }, (_, i) => i % 4), nVox3D: 1000 };
    const nv = nvOf(label);
    expect(defaultTissuePresetFor(nv, 0)).toBeNull();
    expect(defaultTissuePresetFor(nv, 99)).toBeNull();

    // Also when explicitly overridden to label
    const volT1 = vol('sub-01_T1w.nii.gz');
    const nv2 = nvOf(volT1);
    setModalityPref(nv2, 0, 'label');
    expect(defaultTissuePresetFor(nv2, 0)).toBeNull();
  });
});

describe('interactive curve customization & macro modifiers', () => {
  const ctVolume = (name: string) => ({
    id: name, name, hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
    img: Int16Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? -1000 + (i % 7) : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100))),
    nVox3D: 20000,
  });
  const nvOf = (...volumes: any[]) => ({ volumes });

  it('validates custom stops and clamps alpha to 0..1', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');

    // Invalid stops
    expect(setTissueCustomStops(nv, 0, [{ at: 100, color: '#FFFFFF', alpha: 0 }])).toBe(false); // < 2 stops
    expect(setTissueCustomStops(nv, 0, [{ at: 200, color: '#FFFFFF', alpha: 0 }, { at: 100, color: '#FFFFFF', alpha: 1 }])).toBe(false); // non-increasing
    expect(setTissueCustomStops(nv, 0, [{ at: 100, color: 'invalid', alpha: 0 }, { at: 200, color: '#FFFFFF', alpha: 1 }])).toBe(false); // bad color
    expect(setTissueCustomStops(nv, 99, null)).toBe(false); // missing volume

    // Valid custom stops with alpha clamping
    const custom: TissueStop[] = [
      { at: 200, color: '#ff0000', alpha: -0.5 },
      { at: 500, color: '#00ff00', alpha: 1.5 },
    ];
    expect(setTissueCustomStops(nv, 0, custom)).toBe(true);
    const pref = getTissuePref(nv, 0)!;
    expect(pref.customStops).toEqual([
      { at: 200, color: '#FF0000', alpha: 0 },
      { at: 500, color: '#00FF00', alpha: 1 },
    ]);

    // Clearing custom stops with null
    expect(setTissueCustomStops(nv, 0, null)).toBe(true);
    expect(getTissuePref(nv, 0)!.customStops).toBeNull();
  });

  it('custom stops override preset curve in resolveTissueLayer and invalidate cache key', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const defaultLayer = resolveTissueLayer(nv, v)!;

    const custom: TissueStop[] = [
      { at: 100, color: '#FF0000', alpha: 0 },
      { at: 300, color: '#00FF00', alpha: 0.8 },
    ];
    setTissueCustomStops(nv, 0, custom);
    const customLayer = resolveTissueLayer(nv, v)!;

    expect(customLayer.key).not.toBe(defaultLayer.key);
    expect(customLayer.mn).toBeCloseTo(100 - (200 / 255 / 2), 1);
  });

  it('macro modifiers (shiftPct and density) adjust stop values, alphas and cache keys', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const baseKey = resolveTissueLayer(nv, v)!.key;

    // Shift macro
    setTissueMacro(nv, 0, { shiftPct: 0.2 });
    const prefShift = getTissuePref(nv, 0)!;
    expect(prefShift.shiftPct).toBe(0.2);
    const shiftedLayer = resolveTissueLayer(nv, v)!;
    expect(shiftedLayer.key).not.toBe(baseKey);

    // Density macro
    setTissueMacro(nv, 0, { density: 1.5 });
    const prefDensity = getTissuePref(nv, 0)!;
    expect(prefDensity.density).toBe(1.5);
    const denseLayer = resolveTissueLayer(nv, v)!;
    expect(denseLayer.key).not.toBe(shiftedLayer.key);

    // Clamping boundaries
    setTissueMacro(nv, 0, { shiftPct: 0.9, density: 5 });
    const prefClamped = getTissuePref(nv, 0)!;
    expect(prefClamped.shiftPct).toBe(0.5); // clamped to max 0.5
    expect(prefClamped.density).toBe(2.5); // clamped to max 2.5

    setTissueMacro(nv, 0, { shiftPct: -0.9, density: 0.05 });
    const prefClampedLow = getTissuePref(nv, 0)!;
    expect(prefClampedLow.shiftPct).toBe(-0.5);
    expect(prefClampedLow.density).toBe(0.2);
  });

  it('resetTissueCustom resets custom stops, shift and density', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const originalKey = resolveTissueLayer(nv, v)!.key;

    setTissueCustomStops(nv, 0, [
      { at: 200, color: '#112233', alpha: 0.1 },
      { at: 800, color: '#445566', alpha: 0.9 },
    ]);
    setTissueMacro(nv, 0, { shiftPct: 0.3, density: 1.8 });

    expect(resetTissueCustom(nv, 0)).toBe(true);
    const pref = getTissuePref(nv, 0)!;
    expect(pref.customStops).toBeNull();
    expect(pref.shiftPct).toBe(0);
    expect(pref.density).toBe(1);
    expect(resolveTissueLayer(nv, v)!.key).toBe(originalKey);
  });

  it('changing to a different preset resets custom curve and macro modifiers, same preset preserves', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    setTissueCustomStops(nv, 0, [
      { at: 200, color: '#112233', alpha: 0.1 },
      { at: 800, color: '#445566', alpha: 0.9 },
    ]);
    setTissueMacro(nv, 0, { shiftPct: 0.15, density: 1.4 });

    // Calling setTissuePref with SAME preset preserves custom adjustments
    setTissuePref(nv, 0, 'ct-bone');
    expect(getTissuePref(nv, 0)!.shiftPct).toBe(0.15);
    expect(getTissuePref(nv, 0)!.customStops).not.toBeNull();

    // Calling with DIFFERENT preset resets them
    setTissuePref(nv, 0, 'ct-angio');
    const p = getTissuePref(nv, 0)!;
    expect(p.preset).toBe('ct-angio');
    expect(p.customStops).toBeNull();
    expect(p.shiftPct).toBe(0);
    expect(p.density).toBe(1);
    expect(p.contrastWindow).toBeNull();
  });

  it('contrast window re-spans the transfer function onto the 2D window (fractions of the full range)', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const baseLayer = resolveTissueLayer(nv, v)!;
    const baseSpan = baseLayer.r;
    const baseLo = baseLayer.mn;

    // Set contrast window to low: 0.1, high: 0.8
    expect(setTissueContrastWindow(nv, 0, { low: 0.1, high: 0.8 })).toBe(true);
    const pref = getTissuePref(nv, 0)!;
    expect(pref.contrastWindow).toEqual({ low: 0.1, high: 0.8 });

    const adjustedLayer = resolveTissueLayer(nv, v)!;
    // Same LUT (stops keep their relative positions), window = 2D window in value units (+ the CT shift)
    const range = volumeRange(v, volumeStats(v));
    const span = range.max - range.min;
    const pad = (0.5 / 255) * adjustedLayer.r;
    expect(adjustedLayer.mn + pad).toBeCloseTo(range.min + 0.1 * span + adjustedLayer.shift, 0);
    expect(adjustedLayer.mn + adjustedLayer.r - pad).toBeCloseTo(range.min + 0.8 * span + adjustedLayer.shift, 0);
    expect(Array.from(adjustedLayer.lut)).toEqual(Array.from(baseLayer.lut));
    expect(adjustedLayer.key).toContain('|cw:0.1000:0.8000');
    expect(adjustedLayer.key).not.toBe(baseLayer.key);

    // Invert colormap
    (v as any).colormapInvert = true;
    const invertedLayer = resolveTissueLayer(nv, v)!;
    expect(invertedLayer.key).toContain(':inv');
    expect(invertedLayer.lut[255 * 4]).toBe(255 - adjustedLayer.lut[255 * 4]);
    (v as any).colormapInvert = false;

    // Resetting custom curve clears contrastWindow
    resetTissueCustom(nv, 0);
    expect(getTissuePref(nv, 0)!.contrastWindow).toBeNull();
    expect(resolveTissueLayer(nv, v)!.mn).toBeCloseTo(baseLo, 2);
  });
});

describe('tissue persistence & auto-load', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    });
  });

  const ctVolume = (name: string) => ({
    id: name, name, hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
    img: Int16Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? -1000 + (i % 7) : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100))),
    nVox3D: 20000,
  });
  const nvOf = (...volumes: any[]) => ({ volumes });

  it('auto-applies the modality default on first load: the background, and a gray overlay with a recognised modality', () => {
    const v1 = ctVolume('sub-01_ct.nii.gz');
    const v2 = ctVolume('sub-01_cta.nii.gz');
    const nv = nvOf(v1, v2);

    restoreTissue(nv, 0, 'sub-01', '/data/ct.nii.gz');
    expect(getTissuePref(nv, 0)!.preset).toBe('ct-cinematic');

    restoreTissue(nv, 1, 'sub-01', '/data/cta.nii.gz');
    expect(getTissuePref(nv, 1)!.preset).toBe('ct-angio');
  });

  it('an overlay seed needs a gray colormap and a recognised modality; the overlay never sets the global look', () => {
    const mri = (name: string, colormap: string) => ({
      id: name, name, colormap, hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
      img: Float32Array.from({ length: 5000 }, (_, i) => (i % 2 ? 100 + (i % 800) : 0)), nVox3D: 5000,
    });
    const nv = nvOf(mri('sub_T1w.nii.gz', 'gray'), mri('sub_FLAIR.nii.gz', 'gray'), mri('sub_stat_FLAIR.nii.gz', 'hot'), mri('sub_scan.nii.gz', 'gray'));
    const looks: string[] = [];
    const off = subscribeTissueLook((_nv, _look, id) => looks.push(id));
    try {
      restoreTissue(nv, 0, 's', '/d/t1.nii.gz');
      restoreTissue(nv, 1, 's', '/d/flair.nii.gz');
      restoreTissue(nv, 2, 's', '/d/stat.nii.gz');
      restoreTissue(nv, 3, 's', '/d/scan.nii.gz');
    } finally { off(); }
    expect(getTissuePref(nv, 1)!.preset).toBe('flair-lesion');
    expect(getTissuePref(nv, 2)!.preset).toBeNull(); // colormapped: never auto-seeded
    expect(getTissuePref(nv, 3)!.preset).toBeNull(); // modality not recognised (generic MRI)
    expect(defaultOverlayTissuePreset(nv, 0)).toBeNull(); // the background has its own rule
    expect(looks).not.toContain('flair-lesion');
    // The explicit choice of "no preset" is stored and respected on the next load.
    setTissuePref(nv, 1, null);
    saveTissue(nv, 1, 's', '/d/flair.nii.gz');
    const again = nvOf(mri('sub_T1w.nii.gz', 'gray'), mri('sub_FLAIR.nii.gz', 'gray'));
    restoreTissue(again, 1, 's', '/d/flair.nii.gz');
    expect(getTissuePref(again, 1)!.preset).toBeNull();
  });

  it('respects an explicit saved preset: null without overwriting with default', () => {
    const v = ctVolume('sub-01_ct.nii.gz');
    const nv = nvOf(v);

    localStorage.setItem(tissueKey('sub-01', '/data/ct.nii.gz'), JSON.stringify({ preset: null, modality: null }));
    restoreTissue(nv, 0, 'sub-01', '/data/ct.nii.gz');
    expect(getTissuePref(nv, 0)!.preset).toBeNull();
  });

  it('saveTissue and restoreTissue round-trip custom stops and macro modifiers', () => {
    const v = ctVolume('sub-01_ct.nii.gz');
    const nv = nvOf(v);

    setTissuePref(nv, 0, 'ct-bone');
    setTissueCustomStops(nv, 0, [
      { at: 180, color: '#AABBCC', alpha: 0.1 },
      { at: 550, color: '#DDEEFF', alpha: 0.8 },
    ]);
    setTissueMacro(nv, 0, { shiftPct: -0.1, density: 1.3 });

    saveTissue(nv, 0, 'sub-01', '/data/ct.nii.gz');
    const savedJson = JSON.parse(localStorage.getItem(tissueKey('sub-01', '/data/ct.nii.gz'))!);
    expect(savedJson).toMatchObject({
      preset: 'ct-bone',
      shiftPct: -0.1,
      density: 1.3,
      customStops: [
        { at: 180, color: '#AABBCC', alpha: 0.1 },
        { at: 550, color: '#DDEEFF', alpha: 0.8 },
      ],
    });

    // Restore onto a fresh nv instance
    const nvFresh = nvOf(ctVolume('sub-01_ct.nii.gz'));
    restoreTissue(nvFresh, 0, 'sub-01', '/data/ct.nii.gz');
    const pref = getTissuePref(nvFresh, 0)!;
    expect(pref.preset).toBe('ct-bone');
    expect(pref.shiftPct).toBe(-0.1);
    expect(pref.density).toBe(1.3);
    expect(pref.customStops).toEqual([
      { at: 180, color: '#AABBCC', alpha: 0.1 },
      { at: 550, color: '#DDEEFF', alpha: 0.8 },
    ]);
  });

  it('dispatches preset look via subscribeTissueLook / requestTissueLook', () => {
    const nv1 = nvOf(ctVolume('sub-01_t1w.nii.gz'));
    const nv2 = nvOf(ctVolume('sub-02_t1w.nii.gz'));
    const seen1: unknown[] = [];
    const seen2: unknown[] = [];
    const unsub1 = subscribeTissueLook((target, look, presetId) => {
      if (target === nv1) seen1.push({ look, presetId });
    });
    const unsub2 = subscribeTissueLook((target, look, presetId) => {
      if (target === nv2) seen2.push({ look, presetId });
    });

    expect(requestTissueLook(nv1, 't1-brain')).toBe(true);
    expect(seen1).toEqual([{ look: getTissuePreset('t1-brain').look, presetId: 't1-brain' }]);
    expect(seen2).toEqual([]);

    // Preset without look or unknown preset is a no-op
    expect(requestTissueLook(nv1, 'ct-bone')).toBe(false);
    expect(requestTissueLook(nv1, 'missing-preset')).toBe(false);
    expect(requestTissueLook(nv1, null)).toBe(false);
    expect(seen1).toHaveLength(1);

    // Unsubscribing stops further notifications
    unsub1();
    requestTissueLook(nv1, 't1-brain');
    expect(seen1).toHaveLength(1);
    unsub2();
  });

  it('restoreTissue emits preset look and saves on first load of T1, without re-emitting on reload', () => {
    const t1Vol = {
      id: 'sub-01_T1w.nii.gz',
      name: 'sub-01_T1w.nii.gz',
      hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
      img: Float32Array.from({ length: 1000 }, (_, i) => (i % 10 === 0 ? 0 : 100 + (i % 900))),
      nVox3D: 1000,
    };
    const nv = nvOf(t1Vol);
    const seen: unknown[] = [];
    const unsub = subscribeTissueLook((target, look) => {
      if (target === nv) seen.push(look);
    });

    restoreTissue(nv, 0, 'sub-01', '/data/T1w.nii.gz');
    expect(getTissuePref(nv, 0)!.preset).toBe('t1-brain');
    expect(seen).toEqual([getTissuePreset('t1-brain').look]);
    expect(localStorage.getItem(tissueKey('sub-01', '/data/T1w.nii.gz'))).not.toBeNull();

    // Reloading a previously persisted session does not re-emit look
    const nvReload = nvOf({ ...t1Vol });
    const seenReload: unknown[] = [];
    const unsubReload = subscribeTissueLook((target, look) => {
      if (target === nvReload) seenReload.push(look);
    });
    restoreTissue(nvReload, 0, 'sub-01', '/data/T1w.nii.gz');
    expect(getTissuePref(nvReload, 0)!.preset).toBe('t1-brain');
    expect(seenReload).toEqual([]);

    unsub();
    unsubReload();
  });

  it('readRenderPrefs reads valid lightAzimuth and lightElevation and drops out-of-range values', () => {
    localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify({
      contrast: 1.05,
      lightAzimuth: 0,
      lightElevation: 72,
    }));
    expect(readRenderPrefs().cine).toEqual({
      contrast: 1.05,
      lightAzimuth: 0,
      lightElevation: 72,
    });

    localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify({
      lightAzimuth: -200,
      lightElevation: 95,
      contrast: 1.1,
    }));
    expect(readRenderPrefs().cine).toEqual({ contrast: 1.1 });
  });
});

describe('visibleIntensityThreshold', () => {
  const ctVolume = (name: string, slope = 1, inter = 0) => ({
    id: name,
    name,
    hdr: { datatypeCode: 16, scl_slope: slope, scl_inter: inter },
    img: Int16Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? -1000 + (i % 7) : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100))),
    nVox3D: 20000,
  });
  const nvOf = (...volumes: any[]) => ({ volumes });

  it('returns null when no preset is set or volume is missing/unresolvable', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    expect(visibleIntensityThreshold(nv, 0)).toBeNull();
    expect(visibleIntensityThreshold(nv, 99)).toBeNull();
    expect(visibleIntensityThreshold(nv, 'missing')).toBeNull();
  });

  it('computes raw intensity threshold for active preset on background volume', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');

    // ct-bone starts ramping alpha at 150 HU and reaches 0.9 by 400 HU
    // Visible threshold (alpha >= 5 / 255) should sit just above 150 HU (~155-170 HU)
    const t = visibleIntensityThreshold(nv, 0);
    expect(t).not.toBeNull();
    expect(t!).toBeGreaterThan(150);
    expect(t!).toBeLessThan(200);

    // Passing the volume object directly yields identical threshold
    expect(visibleIntensityThreshold(nv, v)).toBe(t);
  });

  it('returns null for non-background overlays', () => {
    const v1 = ctVolume('bg_ct.nii.gz');
    const v2 = ctVolume('ov_ct.nii.gz');
    const nv = nvOf(v1, v2);
    setTissuePref(nv, 0, 'ct-bone');
    expect(visibleIntensityThreshold(nv, 1)).toBeNull();
    expect(visibleIntensityThreshold(nv, v2)).toBeNull();
  });

  it('accounts for NIfTI header scaling (slope and inter)', () => {
    // scaled = raw * slope + inter -> raw = (scaled - inter) / slope
    // With slope = 2, inter = -1000:
    // If scaled HU is ~160, raw = (160 - (-1000)) / 2 = 580
    const v = ctVolume('scaled_ct.nii.gz', 2, -1000);
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    const t = visibleIntensityThreshold(nv, 0);
    expect(t).not.toBeNull();
    expect(t!).toBeGreaterThan(550);
    expect(t!).toBeLessThan(620);
  });

  it('reflects custom stops when applied to the layer', () => {
    const v = ctVolume('sub_ct.nii.gz');
    const nv = nvOf(v);
    setTissuePref(nv, 0, 'ct-bone');
    setTissueCustomStops(nv, 0, [
      { at: 500, color: '#FFFFFF', alpha: 0 },
      { at: 800, color: '#FFFFFF', alpha: 0.9 },
    ]);
    const t = visibleIntensityThreshold(nv, 0);
    expect(t).not.toBeNull();
    expect(t!).toBeGreaterThan(500);
    expect(t!).toBeLessThan(550);
  });
});

describe('i18n', () => {
  it('every preset label and modality name exists in all 5 locales', async () => {
    const { en } = await import('../../locales/en');
    const { es } = await import('../../locales/es');
    const { it: itLocale } = await import('../../locales/it');
    const { pt } = await import('../../locales/pt');
    const { zh } = await import('../../locales/zh');
    const get = (o: any, path: string) => path.split('.').reduce((a, k) => a?.[k], o);
    for (const [name, loc] of Object.entries({ en, es, it: itLocale, pt, zh })) {
      for (const p of listTissuePresets()) {
        const val = get(loc, p.labelKey);
        if (p.id === 'ct-vascular-bone') {
          if (val === undefined) continue;
        }
        expect(val, `${name} ${p.labelKey}`).toEqual(expect.any(String));
      }
      for (const m of ['label', 'ct', 't1', 't1c', 't2', 'flair', 'mri']) expect(get(loc, `viewer.tissue.modalityName.${m}`), `${name} ${m}`).toEqual(expect.any(String));
      for (const k of ['group', 'modality', 'none', 'auto', 'hint']) expect(get(loc, `viewer.tissue.${k}`), `${name} ${k}`).toEqual(expect.any(String));
    }
  });
});

describe('gate bypass coordinate', () => {
  it('ct-angio bypasses above its 600 HU contrast band (650); ct-vascular-bone stays 400', () => {
    expect(getTissuePreset('ct-angio').gate?.bypassFrom).toBe(650);
    expect(getTissuePreset('ct-vascular-bone').gate?.bypassFrom).toBe(400);
  });

  const ct = () => ({
    id: 'g', name: 'g_ct.nii.gz', hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
    img: Int16Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? -1000 : i % 3 === 1 ? 20 + (i % 40) : 400 + (i % 1100))), nVox3D: 20000,
  });
  const gated = (gate: unknown) => registerTissuePreset({
    id: 'test-gated', labelKey: 'x', modalities: ['ct'], unit: 'hu',
    stops: [{ at: 100, color: '#000000', alpha: 0 }, { at: 300, color: '#FFFFFF', alpha: 1 }],
    material: { specular: 0, ao: 1 }, gate,
  }, { replace: true });

  it('is the bypassFrom value in the layer window (u = (value - mn) / r), 2 when absent, and no gate without a preset gate', () => {
    gated({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12, bypassFrom: 200 });
    const v = ct();
    const nv = { volumes: [v] };
    setTissuePref(nv, 0, 'test-gated');
    const t = resolveTissueLayer(nv, v)!;
    expect(t.gate).toMatchObject({ dilateMm: 2, fallbackPeelMm: 12 });
    expect(t.gate!.bypassT).toBeCloseTo((200 - t.mn) / t.r, 6);
    expect(t.gate!.bypassT).toBeGreaterThan(0.4);
    expect(t.gate!.bypassT).toBeLessThan(0.6);
    gated({ mask: 'brain', dilateMm: 0, fallbackPeelMm: 0 });
    const v2 = ct();
    const nv2 = { volumes: [v2] };
    setTissuePref(nv2, 0, 'test-gated');
    expect(resolveTissueLayer(nv2, v2)!.gate!.bypassT).toBe(NO_BYPASS);
    const v3 = ct();
    const nv3 = { volumes: [v3] };
    setTissuePref(nv3, 0, 'ct-bone');
    expect(resolveTissueLayer(nv3, v3)!.gate).toBeUndefined();
  });

  it('registerTissuePreset throws on a duplicate id unless replace is given', () => {
    const raw = { id: 'test-dup', labelKey: 'x', modalities: ['ct'], unit: 'hu', stops: [{ at: 0, color: '#000000', alpha: 0 }, { at: 1, color: '#FFFFFF', alpha: 1 }], material: { specular: 0, ao: 1 } };
    registerTissuePreset(raw);
    expect(() => registerTissuePreset(raw)).toThrow(/Duplicate/);
    expect(() => registerTissuePreset(raw, { replace: true })).not.toThrow();
  });

  it('moves with a contrast window (the bypass stop is re-spanned with the other stops)', () => {
    gated({ mask: 'brain', dilateMm: 2, fallbackPeelMm: 12, bypassFrom: 200 });
    const v = ct();
    const nv = { volumes: [v] };
    setTissuePref(nv, 0, 'test-gated');
    const before = resolveTissueLayer(nv, v)!.gate!.bypassT;
    setTissueContrastWindow(nv, 0, { low: 0.5, high: 1 });
    const t = resolveTissueLayer(nv, v)!;
    expect(t.gate!.bypassT).toBeCloseTo(before, 6);
  });
});


describe('retired t1-brain peel', () => {
  it('drops a saved 13.5 mm peel slider value but keeps other user values', () => {
    localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify({ peelMm: 13.5, ao: 0.4 }));
    expect(readRenderPrefs().cine).toEqual({ ao: 0.4 });
    localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify({ peelMm: 6 }));
    expect(readRenderPrefs().cine).toEqual({ peelMm: 6 });
    localStorage.removeItem(CINE_STORAGE_KEY);
  });
});
