// Tissue presets: PACS-style per-layer colour / opacity transfer functions for the cinematic look.
// CT presets are windows in Hounsfield units; MRI presets are windows in percentiles of the volume's
// non-zero voxels (modality.ts). A preset is a list of colour stops; the atlas builder turns it into the
// 256-entry RGBA row the cinematic program already samples (layerTextures.ts, LAYER_TF_GLSL), over a
// value window that spans exactly the preset's first to last stop.
//
// 3D only and per layer: nothing here touches a NiiVue colormap, texture or 2D state. Label maps keep
// their LUT / glass path and take no tissue preset.
import tissueJson from './tissuePresets/tissue.json';
import { gatedVolumeStats } from './gateWindow';
import { volumeRange } from './contrastWindows';
import {
  detectModality, looksZeroBasedCT, percentile, volumeStats, ZERO_BASED_CT_SHIFT, type Modality, type ModalityInfo, type VolumeStats,
} from './modality';

export interface TissueStop {
  /** Hounsfield units (unit "hu") or a percentile of the non-zero voxels (unit "percentile"). */
  at: number;
  color: string;
  /** Opacity per unit ray step, before step correction. */
  alpha: number;
}

export interface TissueMaterial {
  /** Specular highlight strength added to the matte shading, 0..1. */
  specular: number;
  /** Multiplier on the ambient occlusion strength for this layer, 0..2. */
  ao: number;
  /** Surface roughness of this tissue, 0.05..1. Optional: layers without it use DEFAULT_ROUGHNESS. */
  roughness?: number;
  /** Subsurface scattering strength of this tissue, 0..1.5. Optional: layers without it use DEFAULT_SSS. */
  sss?: number;
}

/** Material defaults for a tissue that does not set them (also the values a layer without a preset gets). */
export const DEFAULT_ROUGHNESS = 0.45;
export const DEFAULT_SSS = 1;

/** Cinematic sliders and light direction a preset brings with it (applied when the preset is chosen). */
export const LOOK_KEYS = [
  'contrast', 'ao', 'shadow', 'subsurface', 'specular', 'rim', 'boundary', 'peelMm', 'depthCue', 'exposure',
  'lightAzimuth', 'lightElevation',
] as const;
export type TissueLook = Partial<Record<typeof LOOK_KEYS[number], number>>;

/** `bypassT` meaning "never bypassed": above the pack's clamp (u is stored in -1..4), so no voxel value reaches it. */
export const NO_BYPASS = 8;

/** Confines a preset to the subject's brain mask. Stops at or above `bypassFrom` (in the preset's unit) are not gated. */
export interface TissueGate {
  mask: 'brain';
  /** Mask dilation before gating, mm, 0..10. */
  dilateMm: number;
  /** Peel applied when no mask is found, mm, 0..35. */
  fallbackPeelMm: number;
  bypassFrom?: number;
}

export interface TissuePreset {
  id: string;
  labelKey: string;
  modalities: Modality[];
  unit: 'hu' | 'percentile';
  stops: TissueStop[];
  material: TissueMaterial;
  look?: TissueLook;
  gate?: TissueGate;
}

export interface LayerTissuePref {
  preset: string | null;
  modality: Modality | null;
  detected: ModalityInfo;
  customStops: TissueStop[] | null;
  contrastWindow: { low: number; high: number } | null;
  shiftPct: number;
  density: number;
  effectiveStops: TissueStop[];
  unit: 'hu' | 'percentile';
}

const KEYS = ['id', 'labelKey', 'modalities', 'unit', 'stops', 'material'] as const;
const OPTIONAL_KEYS = ['look', 'gate'] as const;
const GATE_KEYS = ['mask', 'dilateMm', 'fallbackPeelMm', 'bypassFrom'] as const;
const STOP_KEYS = ['at', 'color', 'alpha'] as const;
const MATERIAL_KEYS = ['specular', 'ao', 'roughness', 'sss'] as const;
const PRESET_MODALITIES: readonly Modality[] = ['ct', 't1', 't1c', 't2', 'flair', 'mri'];
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validates raw JSON; throws on unknown / missing keys, bad colours, out-of-range or unsorted stops. */
export function parseTissuePreset(raw: unknown): TissuePreset {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Tissue preset must be an object');
  const o = raw as Record<string, unknown>;
  const allowed: readonly string[] = [...KEYS, ...OPTIONAL_KEYS];
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`Tissue preset: unknown key "${k}"`);
  for (const k of KEYS) if (!(k in o)) throw new Error(`Tissue preset: missing key "${k}"`);
  const bad = (k: string) => new Error(`Tissue preset "${String(o.id)}": invalid ${k}`);
  if (typeof o.id !== 'string' || !/^[a-z0-9-]+$/.test(o.id)) throw bad('id');
  if (typeof o.labelKey !== 'string' || !o.labelKey) throw bad('labelKey');
  if (!Array.isArray(o.modalities) || o.modalities.length === 0
    || !o.modalities.every(m => (PRESET_MODALITIES as readonly unknown[]).includes(m))) throw bad('modalities');
  if (o.unit !== 'hu' && o.unit !== 'percentile') throw bad('unit');
  if (!Array.isArray(o.stops) || o.stops.length < 2) throw bad('stops');
  let prev = -Infinity;
  for (const s of o.stops as unknown[]) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw bad('stops');
    const st = s as Record<string, unknown>;
    for (const k of Object.keys(st)) if (!(STOP_KEYS as readonly string[]).includes(k)) throw bad(`stops.${k}`);
    if (!isNum(st.at) || st.at <= prev) throw bad('stops.at (must be strictly increasing)');
    if (o.unit === 'percentile' ? st.at < 0 || st.at > 100 : st.at < -1100 || st.at > 4000) throw bad('stops.at (out of range)');
    if (typeof st.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(st.color)) throw bad('stops.color');
    if (!isNum(st.alpha) || st.alpha < 0 || st.alpha > 1) throw bad('stops.alpha');
    prev = st.at;
  }
  const m = o.material as Record<string, unknown> | undefined;
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('material');
  for (const k of Object.keys(m)) if (!(MATERIAL_KEYS as readonly string[]).includes(k)) throw bad(`material.${k}`);
  if (!isNum(m.specular) || m.specular < 0 || m.specular > 1) throw bad('material.specular');
  if (!isNum(m.ao) || m.ao < 0 || m.ao > 2) throw bad('material.ao');
  if (m.roughness !== undefined && (!isNum(m.roughness) || m.roughness < 0.05 || m.roughness > 1)) throw bad('material.roughness');
  if (m.sss !== undefined && (!isNum(m.sss) || m.sss < 0 || m.sss > 1.5)) throw bad('material.sss');
  if ('gate' in o) {
    const g = o.gate as Record<string, unknown> | undefined;
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw bad('gate');
    for (const k of Object.keys(g)) if (!(GATE_KEYS as readonly string[]).includes(k)) throw bad(`gate.${k}`);
    if (g.mask !== 'brain') throw bad('gate.mask');
    if (!isNum(g.dilateMm) || g.dilateMm < 0 || g.dilateMm > 10) throw bad('gate.dilateMm');
    if (!isNum(g.fallbackPeelMm) || g.fallbackPeelMm < 0 || g.fallbackPeelMm > 35) throw bad('gate.fallbackPeelMm');
    if (g.bypassFrom !== undefined && !isNum(g.bypassFrom)) throw bad('gate.bypassFrom');
  }
  if ('look' in o) {
    const l = o.look as Record<string, unknown> | undefined;
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw bad('look');
    for (const [k, v] of Object.entries(l)) {
      if (!(LOOK_KEYS as readonly string[]).includes(k) || !isNum(v)) throw bad(`look.${k}`);
    }
  }
  return o as unknown as TissuePreset;
}

const REGISTRY = new Map<string, TissuePreset>();
for (const raw of tissueJson as unknown[]) {
  const p = parseTissuePreset(raw);
  if (REGISTRY.has(p.id)) throw new Error(`Duplicate tissue preset id "${p.id}"`);
  REGISTRY.set(p.id, p);
}

/**
 * TEST / HARNESS ONLY: adds a preset at runtime (parsed and validated like the bundled ones). Throws on a duplicate id
 * unless `{ replace: true }` is given. The app never calls it.
 */
export function registerTissuePreset(raw: unknown, opts: { replace?: boolean } = {}): TissuePreset {
  const p = parseTissuePreset(raw);
  if (REGISTRY.has(p.id) && !opts.replace) throw new Error(`Duplicate tissue preset id "${p.id}"`);
  REGISTRY.set(p.id, p);
  return p;
}

type TissueLookListener = (nv: any, look: TissueLook, presetId: string) => void;
const lookListeners = new Set<TissueLookListener>();

/** Called when a preset that carries a look is chosen (by the user or as a first-load default). */
export function subscribeTissueLook(fn: TissueLookListener): () => void {
  lookListeners.add(fn);
  return () => { lookListeners.delete(fn); };
}

/**
 * Asks the viewer to apply the preset's look (sliders + light). False when the preset has none, or when `volume`
 * (index or id) is given and is not the background: a preset on an overlay must not overwrite the global feel sliders.
 */
export function requestTissueLook(nv: any, presetId: string | null, volume?: number | string): boolean {
  const look = presetId ? REGISTRY.get(presetId)?.look : undefined;
  if (!look || !presetId) return false;
  if (volume !== undefined) {
    const v = findVolume(nv, volume);
    if (!v || nv.volumes?.[0] !== v) return false;
  }
  for (const fn of [...lookListeners]) {
    try { fn(nv, { ...look }, presetId); } catch { /* a listener must not break preset selection */ }
  }
  return true;
}

export function getTissuePreset(id: string): TissuePreset {
  const p = REGISTRY.get(id);
  if (!p) throw new Error(`Unknown tissue preset: ${id}`);
  return p;
}

/** All presets, or those offered for a modality (a label map has none). */
export function listTissuePresets(modality?: Modality): TissuePreset[] {
  const all = [...REGISTRY.values()];
  return modality ? all.filter(p => p.modalities.includes(modality)) : all;
}

const hex = (c: string): [number, number, number] => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)) as [number, number, number];

/** The preset's stops in value units (HU, or percentiles looked up in the volume), plus a CT shift. */
export function resolveStopValues(
  presetOrStops: TissuePreset | { stops: TissueStop[]; unit: 'hu' | 'percentile' },
  stats: VolumeStats,
  shift: number
): number[] {
  const unit = presetOrStops.unit;
  return presetOrStops.stops.map(s => (unit === 'hu' ? s.at : percentile(stats, s.at) + shift));
}

export interface TissueWindow { lo: number; hi: number }

/**
 * The value window the atlas spans: half a bin wider than the stops on each side, so atlas texel 0 sits exactly on
 * the first stop and texel 255 on the last. Values outside the window clamp to those texels, which therefore
 * carry the first stop's (zero) opacity below it and the last stop's plateau above it.
 */
export const windowOf = (values: number[]): TissueWindow => {
  const first = values[0];
  const span = Math.max(values[values.length - 1] - first, 1e-3);
  const half = span / 255 / 2;
  return { lo: first - half, hi: first + span + half };
};

/**
 * Applies non-destructive macro modifiers (shiftPct and density) to a set of stops.
 * shiftPct translates `at` by `shiftPct * span` (clamped to bounds and strictly increasing).
 * density scales `alpha` by density (clamped to [0, 1], leaving 0-alpha stops at 0).
 */
export function applyTissueModifiers(
  baseStops: TissueStop[],
  unit: 'hu' | 'percentile',
  shiftPct: number,
  density: number
): TissueStop[] {
  let stops = baseStops;
  if (shiftPct !== 0 && stops.length >= 2) {
    const rawSpan = stops[stops.length - 1].at - stops[0].at;
    const fallbackSpan = unit === 'percentile' ? 40 : 800;
    const span = rawSpan > 1e-3 ? rawSpan : fallbackSpan;
    const delta = shiftPct * span;
    const [minBound, maxBound] = unit === 'percentile' ? [0, 100] : [-1100, 4000];
    let prev = -Infinity;
    stops = stops.map(s => {
      const ideal = s.at + delta;
      const clamped = Math.min(maxBound, Math.max(minBound, ideal));
      const at = Math.max(prev + 1e-3, clamped);
      prev = at;
      return { ...s, at };
    });
  }
  if (density !== 1) {
    stops = stops.map(s => ({
      ...s,
      alpha: s.alpha === 0 ? 0 : Math.min(1, Math.max(0, s.alpha * density)),
    }));
  }
  return stops;
}

/**
 * The 256-entry RGBA8 row (1024 bytes) for the preset over `win`: entry k is the piecewise-linear colour
 * and opacity at the value the shader maps to atlas texel k, ((k + 0.5) / 256) of the window. Below the
 * first stop the first stop holds, above the last the last (a plateau). `values` are the resolved stops.
 */
export function buildTissueLut(
  preset: { stops: TissueStop[] },
  values: number[],
  win: TissueWindow = windowOf(values)
): Uint8Array {
  const out = new Uint8Array(256 * 4);
  const cols = preset.stops.map(s => hex(s.color));
  for (let k = 0; k < 256; k++) {
    const v = win.lo + ((k + 0.5) / 256) * (win.hi - win.lo);
    let i = 0;
    while (i < values.length - 1 && v > values[i + 1]) i++;
    let t = 0;
    let j = i;
    if (v <= values[0]) { i = j = 0; } else if (v >= values[values.length - 1]) { i = j = values.length - 1; } else {
      j = i + 1;
      const span = values[j] - values[i];
      t = span > 1e-9 ? (v - values[i]) / span : 1;
    }
    const a = preset.stops[i].alpha + (preset.stops[j].alpha - preset.stops[i].alpha) * t;
    for (let c = 0; c < 3; c++) out[k * 4 + c] = Math.round(cols[i][c] + (cols[j][c] - cols[i][c]) * t);
    out[k * 4 + 3] = Math.round(a * 255);
  }
  return out;
}

// --- per-layer state -----------------------------------------------------------------------------

interface LayerPrefs {
  preset: string | null;
  modality: Modality | null;
  customStops: TissueStop[] | null;
  contrastWindow: { low: number; high: number } | null;
  shiftPct: number;
  density: number;
}
const prefsByNv = new WeakMap<object, Map<string, LayerPrefs>>();

function prefsOf(nv: object, create: boolean): Map<string, LayerPrefs> | undefined {
  let m = prefsByNv.get(nv);
  if (!m && create) { m = new Map(); prefsByNv.set(nv, m); }
  return m;
}

/** A volume by index in nv.volumes, or by its NiiVue id. */
export function findVolume(nv: any, ref: number | string): any | null {
  const volumes: any[] = nv?.volumes ?? [];
  if (typeof ref === 'number') return volumes[ref] ?? null;
  return volumes.find(v => v.id === ref) ?? null;
}

const idOf = (v: any): string => String(v.id);

const RGBA32 = 2304;
const RGB24 = 128;

/**
 * Can the cinematic program draw this volume through a tissue transfer function at all (any layer, not only the
 * background)? RGB images, negative colormaps and label LUTs have their own lookup in NiiVue and are not recoloured.
 * Label maps and masks are excluded separately by modality (setTissuePref).
 */
export function isTissueCapableData(v: any): boolean {
  if (!v) return false;
  if (v.hdr?.datatypeCode === RGBA32 || v.hdr?.datatypeCode === RGB24) return false;
  if (v.colormapNegative && v.colormapNegative.length > 0) return false;
  if (v.colormapLabel && v.colormapLabel.lut && v.colormapLabel.lut.length > 7) return false;
  return true;
}

/** True when the volume (index, id or object) is in `nv.volumes` and can take a tissue preset: continuous, not a label map or mask. */
export function canHaveTissue(nv: any, ref: number | string | any): boolean {
  const v = typeof ref === 'number' || typeof ref === 'string' ? findVolume(nv, ref) : ref;
  if (!v || !(nv?.volumes ?? []).includes(v)) return false;
  return isTissueCapableData(v) && effectiveModality(nv, v) !== 'label';
}

/**
 * The default preset an overlay gets the first time it is loaded: a continuous layer with a gray colormap whose
 * modality was recognised (t1, t1c, t2, flair, ct). Undetected MRI ("mri"), label maps and colormapped layers
 * (stat maps, heat) never seed. Null for the background (it has its own rule, see tissuePersist.ts).
 */
export function defaultOverlayTissuePreset(nv: any, ref: number | string): string | null {
  const v = findVolume(nv, ref);
  if (!v || nv.volumes?.[0] === v || !canHaveTissue(nv, v)) return null;
  const cm = String(v.colormap ?? 'gray').toLowerCase();
  if (cm !== 'gray' && cm !== 'grey') return null;
  const mod = effectiveModality(nv, v);
  if (mod === 'mri' || mod === 'label') return null;
  return defaultTissuePresetFor(nv, ref);
}

/** Records the preset for a layer (null clears it). Throws on an unknown id; false for a layer that is not found / a label map. */
export function setTissuePref(nv: any, ref: number | string, presetId: string | null): boolean {
  if (presetId !== null) getTissuePreset(presetId);
  const v = findVolume(nv, ref);
  if (!v) return false;
  if (!isTissueCapableData(v)) return false;
  if (presetId !== null && effectiveModality(nv, v) === 'label') return false;
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  const changed = cur.preset !== presetId;
  m.set(idOf(v), {
    ...cur,
    preset: presetId,
    customStops: changed ? null : cur.customStops,
    contrastWindow: changed ? null : cur.contrastWindow,
    shiftPct: changed ? 0 : cur.shiftPct,
    density: changed ? 1 : cur.density,
  });
  return true;
}

/** Overrides the detected modality (null returns to detection). */
export function setModalityPref(nv: any, ref: number | string, modality: Modality | null): boolean {
  const v = findVolume(nv, ref);
  if (!v) return false;
  if (modality !== null && !(['label', ...PRESET_MODALITIES] as string[]).includes(modality)) throw new Error(`Unknown modality: ${modality}`);
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  m.set(idOf(v), { ...cur, modality });
  return true;
}

/**
 * Returns the recommended default tissue preset ID for a volume based on modality and filename characteristics.
 * Returns null for label maps or unrecognised modalities.
 */
export function defaultTissuePresetFor(nv: any, ref: number | string): string | null {
  const v = findVolume(nv, ref);
  if (!v) return null;
  const mod = effectiveModality(nv, v);
  if (mod === 'label') return null;
  const info = detectModality(v);
  if (mod === 'ct' && info.ctaByName) return 'ct-angio';
  if (mod === 'ct') return 'ct-cinematic';
  if (mod === 't1c') return 't1c-vessels';
  if (mod === 't2') return 't2-brain-csf';
  if (mod === 'flair') return 'flair-lesion';
  if (mod === 't1' || mod === 'mri') return 't1-brain';
  return null;
}

/**
 * Sets interactive custom stops on a layer (null clears them).
 * Validates at least 2 stops, strictly increasing `at`, valid hex color, alpha clamped to 0..1.
 */
export function setTissueCustomStops(nv: any, ref: number | string, stops: TissueStop[] | null): boolean {
  const v = findVolume(nv, ref);
  if (!v || !isTissueCapableData(v)) return false;
  if (stops !== null) {
    if (!Array.isArray(stops) || stops.length < 2) return false;
    let prev = -Infinity;
    for (const s of stops) {
      if (!s || typeof s !== 'object') return false;
      if (!isNum(s.at) || s.at <= prev) return false;
      if (typeof s.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s.color)) return false;
      if (!isNum(s.alpha)) return false;
      prev = s.at;
    }
  }
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  const cloned = stops ? stops.map(s => ({ at: s.at, color: s.color.toUpperCase(), alpha: Math.min(1, Math.max(0, s.alpha)) })) : null;
  m.set(idOf(v), { ...cur, customStops: cloned });
  return true;
}

/**
 * Applies macro shift [-0.5, 0.5] and density [0.2, 2.5] modifiers to the layer.
 */
export function setTissueMacro(nv: any, ref: number | string, patch: { shiftPct?: number; density?: number }): boolean {
  const v = findVolume(nv, ref);
  if (!v || !isTissueCapableData(v)) return false;
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  let shiftPct = cur.shiftPct;
  if (isNum(patch.shiftPct)) {
    shiftPct = Math.min(0.5, Math.max(-0.5, patch.shiftPct));
  }
  let density = cur.density;
  if (isNum(patch.density)) {
    density = Math.min(2.5, Math.max(0.2, patch.density));
  }
  m.set(idOf(v), { ...cur, shiftPct, density });
  return true;
}

/**
 * Clears custom curve stops and resets shift and density macro modifiers to defaults (shiftPct: 0, density: 1).
 */
export function resetTissueCustom(nv: any, ref: number | string): boolean {
  const v = findVolume(nv, ref);
  if (!v || !isTissueCapableData(v)) return false;
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  m.set(idOf(v), { ...cur, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 });
  return true;
}

/**
 * Sets the 3D contrast window as [low, high] fractions of the volume's full value range (the 2D window, as the
 * contrast panel holds it); the preset's stops are re-spanned onto it (resolveTissueLayer).
 * Clamps low to [0, 0.99] and high to [max(low + 0.01, 0.01), 1].
 * Setting null clears the contrast window adjustment.
 */
export function setTissueContrastWindow(
  nv: any,
  ref: number | string,
  win: { low: number; high: number } | null
): boolean {
  const v = findVolume(nv, ref);
  if (!v || !isTissueCapableData(v)) return false;
  let cw: { low: number; high: number } | null = null;
  if (win !== null && typeof win === 'object') {
    const rawLow = typeof win.low === 'number' && Number.isFinite(win.low) ? win.low : 0;
    const low = Math.min(0.99, Math.max(0, rawLow));
    const rawHigh = typeof win.high === 'number' && Number.isFinite(win.high) ? win.high : 1;
    const high = Math.min(1, Math.max(Math.max(low + 0.01, 0.01), rawHigh));
    cw = { low, high };
  }
  const m = prefsOf(nv, true)!;
  const cur = m.get(idOf(v)) ?? { preset: null, modality: null, customStops: null, contrastWindow: null, shiftPct: 0, density: 1 };
  m.set(idOf(v), { ...cur, contrastWindow: cw });
  return true;
}

export function getTissuePref(nv: any, ref: number | string): LayerTissuePref | null {
  const v = findVolume(nv, ref);
  if (!v) return null;
  const p = prefsOf(nv, false)?.get(idOf(v));
  const detected = detectModality(v);
  const mod = p?.modality ?? detected.modality;
  const preset = p?.preset ? REGISTRY.get(p.preset) : null;
  const unit: 'hu' | 'percentile' = preset?.unit ?? (mod === 'ct' ? 'hu' : 'percentile');
  const baseStops = p?.customStops && p.customStops.length >= 2 ? p.customStops : (preset?.stops ?? []);
  const shiftPct = p?.shiftPct ?? 0;
  const density = p?.density ?? 1;
  const effectiveStops = baseStops.length > 0 ? applyTissueModifiers(baseStops, unit, shiftPct, density) : [];
  return {
    preset: p?.preset ?? null,
    modality: p?.modality ?? null,
    detected,
    customStops: p?.customStops ?? null,
    contrastWindow: p?.contrastWindow ?? null,
    shiftPct,
    density,
    effectiveStops,
    unit,
  };
}

export function effectiveModality(nv: any, v: any): Modality {
  return prefsOf(nv, false)?.get(idOf(v))?.modality ?? detectModality(v).modality;
}

/** What the cinematic program needs for a layer that has a tissue preset. */
export interface TissueLayerSpec {
  presetId: string;
  /** Value window in HU / scaled units (with `shift` applied): u = (f + shift - mn) / r. */
  mn: number;
  r: number;
  slope: number;
  inter: number;
  /** Added to the scaled voxel values (-1024 for a 0-based CT). */
  shift: number;
  lut: Uint8Array;
  rgba: Uint8Array;
  material: TissueMaterial;
  /** Changes whenever the transfer function does (alpha / AO / brick invalidation). */
  key: string;
  /**
   * The preset's gate with `bypassFrom` converted to the layer's TF coordinate (the pack value u = (f - mn) / r the shader
   * compares; NO_BYPASS = no bypass), so contrast windows and percentile units are already accounted for.
   */
  gate?: { dilateMm: number; fallbackPeelMm: number; bypassT: number };
}

/**
 * Brain mask bound for gated presets (set by setCineGateMask). A gated MRI preset takes its percentile window over the
 * voxels inside it. The identity is part of the resolve key, so setting or clearing re-resolves the layers.
 */
const gateMasks = new WeakMap<object, { image: object; id: number }>();
let gateMaskSeq = 0;
export function setTissueGateMask(nv: any, image: unknown | null): void {
  if (!nv || typeof nv !== 'object') return;
  if (image && typeof image === 'object') {
    if (gateMasks.get(nv)?.image !== image) gateMasks.set(nv, { image, id: ++gateMaskSeq });
  }
  else gateMasks.delete(nv);
}

const resolvedCache = new WeakMap<object, { key: string; invert: boolean; spec: TissueLayerSpec }>();

/** The layer's tissue transfer function (background or overlay), or null when it has no preset or is a label map / unsupported. */
export function resolveTissueLayer(nv: any, v: any): TissueLayerSpec | null {
  if (!isTissueCapableData(v)) return null;
  const p = prefsOf(nv, false)?.get(idOf(v));
  if (!p?.preset) return null;
  const modality = p.modality ?? detectModality(v).modality;
  if (modality === 'label') return null;
  const preset = getTissuePreset(p.preset);
  const wholeStats = volumeStats(v);
  const bound = preset.gate && preset.unit === 'percentile' ? gateMasks.get(nv) : undefined;
  const maskedStats = bound ? gatedVolumeStats(v, bound.image) : null;
  const stats = maskedStats ?? wholeStats;
  const shift = modality === 'ct' && (detectModality(v).zeroBasedCT || (p.modality === 'ct' && looksZeroBasedCT(wholeStats))) ? ZERO_BASED_CT_SHIFT : 0;
  const baseStops = p.customStops && p.customStops.length >= 2 ? p.customStops : preset.stops;
  const shiftPct = p.shiftPct ?? 0;
  const density = p.density ?? 1;
  const effectiveStops = applyTissueModifiers(baseStops, preset.unit, shiftPct, density);
  const presetValues = resolveStopValues({ stops: effectiveStops, unit: preset.unit }, stats, shift);
  // The 2D window (fractions of the volume's full range, as the contrast panel sets it) re-spans the transfer
  // function: first stop -> window low, last stop -> window high, so what 2D hides below the window is also
  // transparent in 3D and the preset's colour/opacity ramp plays out inside the window.
  const cw = p.contrastWindow;
  const range = volumeRange(v, wholeStats);
  const remap = (x: number): number => {
    if (!cw) return x;
    const v0 = presetValues[0], vN = presetValues[presetValues.length - 1];
    const lo = range.min + cw.low * (range.max - range.min) + shift;
    const hi = Math.max(lo + 1e-3, range.min + cw.high * (range.max - range.min) + shift);
    return lo + ((x - v0) / Math.max(vN - v0, 1e-9)) * (hi - lo);
  };
  const values = presetValues.map(remap);
  const win: TissueWindow = windowOf(values);

  const invert = Boolean(v?.colormapInvert);
  const customSig = p.customStops ? p.customStops.map(s => `${s.at}:${s.color}:${s.alpha}`).join(',') : 'def';
  const cwSig = cw ? `|cw:${cw.low.toFixed(4)}:${cw.high.toFixed(4)}` : '';
  const invSig = invert ? ':inv' : '';
  const key = `${preset.id}|${win.lo}|${win.hi}|${shift}|${shiftPct}|${density}|${customSig}${cwSig}${invSig}${maskedStats ? `|m${bound!.id}` : ''}`;

  const cached = typeof v === 'object' && v !== null ? resolvedCache.get(v) : undefined;
  if (cached && cached.key === key && cached.invert === invert) {
    return cached.spec;
  }

  const lut = buildTissueLut({ stops: effectiveStops }, values, win);
  if (invert) {
    for (let k = 0; k < 256; k++) {
      lut[k * 4] = 255 - lut[k * 4];
      lut[k * 4 + 1] = 255 - lut[k * 4 + 1];
      lut[k * 4 + 2] = 255 - lut[k * 4 + 2];
    }
  }
  const r = win.hi - win.lo;
  const slope = r;
  const inter = win.lo - shift;
  const g = preset.gate;
  const bypassValue = g?.bypassFrom === undefined ? null : remap(preset.unit === 'hu' ? g.bypassFrom : percentile(stats, g.bypassFrom) + shift);
  const spec: TissueLayerSpec = {
    presetId: preset.id,
    mn: win.lo,
    r,
    slope,
    inter,
    shift,
    lut,
    rgba: lut,
    material: preset.material,
    key,
    ...(g ? { gate: { dilateMm: g.dilateMm, fallbackPeelMm: g.fallbackPeelMm, bypassT: bypassValue === null ? NO_BYPASS : (bypassValue - win.lo) / r } } : {}),
  };
  if (typeof v === 'object' && v !== null) {
    resolvedCache.set(v, { key, invert, spec });
  }
  return spec;
}

/** Extracts NIfTI header scale factors. */
export function headerScale(v: any): { slope: number; inter: number } {
  const slope = !v?.hdr?.scl_slope || Number.isNaN(v.hdr.scl_slope) ? 1 : v.hdr.scl_slope;
  const inter = Number.isNaN(v?.hdr?.scl_inter) ? 0 : (v?.hdr?.scl_inter ?? 0);
  return { slope, inter };
}

/**
 * Returns the raw voxel intensity at which the active tissue preset first becomes visibly opaque (alpha >= 5 / 255),
 * or null if no preset is active or no visible voxels exist. Used by 3D surface picking so raycasting hits the visible
 * tissue surface rather than transparent background voxels.
 */
export function visibleIntensityThreshold(nv: any, ref: number | string | any): number | null {
  const v = typeof ref === 'number' || typeof ref === 'string' ? findVolume(nv, ref) : ref;
  if (!v) return null;
  const resolved = resolveTissueLayer(nv, v);
  if (!resolved) return null;
  const rgba = resolved.rgba ?? resolved.lut;
  if (!rgba || rgba.length < 1024) return null;
  let firstIdx = -1;
  for (let i = 0; i < 256; i++) {
    if (rgba[i * 4 + 3] >= 5) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx === -1) return null;
  const u = firstIdx / 255;
  const scaled = u * resolved.slope + resolved.inter;
  const { slope, inter } = headerScale(v);
  const raw = slope !== 0 ? (scaled - inter) / slope : scaled - inter;
  return Number.isFinite(raw) ? raw : null;
}

