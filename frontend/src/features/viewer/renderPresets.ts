// Render presets for the 3D viewer. Presets are JSON (./presets/*.json) applied
// through NiiVue's public API only. "planning-safe" is today's render: applying
// it (or passing { planningSafe: true }) restores the NiiVue values captured
// before the first preset touched the instance, so it is exact by construction.
//
// 2D neutrality: everything here acts on the 3D ray caster only (illumination,
// gradient opacity, the cinematic recolour program); volume colormaps are never touched. NiiVue bakes the
// colormap into the RGBA texture that 2D slices also sample (with linear
// filtering), so even an alpha-only ramp changes edge pixels of 2D on real GPUs.
import planningSafe from './presets/planning-safe.json';
import cinematic from './presets/cinematic.json';

import { activateCine, deactivateCine, isCineActive, refreshCineLayers, type CineParams } from '../../lib/cineProgram';
import { canHaveTissue, getTissuePref, setModalityPref, setTissuePref } from './tissue';
import { isCineSupportedVolume } from './layerTextures';
import * as tissueMod from './tissue';
import type { Modality, ModalityInfo } from './modality';

import { RENDER_PRESET_IDS } from './renderPresetIds';
export { RENDER_PRESET_IDS };
export type { RenderPresetId } from './renderPresetIds';

export const LIGHT_BACK_COLOR: [number, number, number, number] = [0.973, 0.976, 0.984, 1];
// --bg-main in dark theme (#0F1117, src/styles/tokens.css)
export const DARK_BACK_COLOR: [number, number, number, number] = [15 / 255, 17 / 255, 23 / 255, 1];

export interface RenderPreset {
  id: string;
  planningSafe: boolean;
  /**
   * Cinematic recolour program (lib/cineProgram.ts): every visible layer's colormap as a 3D transfer
   * function, shading, and the look sliders' defaults. Null for NiiVue's own shaders (planning-safe).
   */
  cine: CineParams | null;
}

const KEYS = ['id', 'planningSafe', 'cine'] as const;
const CINE_KEYS = [
  'contrast', 'gamma', 'ambient', 'diffuse', 'ao', 'shadow', 'specular', 'rim', 'depthCue', 'exposure', 'hd', 'oversample', 'tissue',
  'subsurface', 'boundary', 'peelMm', 'lightAzimuth', 'lightElevation',
] as const;
const inRange = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Validates raw JSON; throws on unknown/missing keys or out-of-range values. */
export function parseRenderPreset(raw: unknown): RenderPreset {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Render preset must be an object');
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(KEYS as readonly string[]).includes(k)) throw new Error(`Render preset: unknown key "${k}"`);
  }
  for (const k of KEYS) {
    if (!(k in o)) throw new Error(`Render preset: missing key "${k}"`);
  }
  const bad = (k: string) => new Error(`Render preset "${String(o.id)}": invalid ${k}`);
  if (typeof o.id !== 'string' || !o.id) throw bad('id');
  if (typeof o.planningSafe !== 'boolean') throw bad('planningSafe');
  if (o.cine !== null) {
    const c = o.cine as Record<string, unknown> | undefined;
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw bad('cine');
    for (const k of Object.keys(c)) if (!(CINE_KEYS as readonly string[]).includes(k)) throw bad(`cine.${k}`);
    if (!inRange(c.contrast, 0.5, 3)) throw bad('cine.contrast');
    if (!inRange(c.gamma, 0.3, 3)) throw bad('cine.gamma');
    if (!inRange(c.ambient, 0, 1.5)) throw bad('cine.ambient');
    if (!inRange(c.diffuse, 0, 2)) throw bad('cine.diffuse');
    if (!inRange(c.ao, 0, 1.5)) throw bad('cine.ao');
    if (!inRange(c.shadow, 0, 1)) throw bad('cine.shadow');
    if (!inRange(c.specular, 0, 1)) throw bad('cine.specular');
    if (!inRange(c.rim, 0, 1)) throw bad('cine.rim');
    if (!inRange(c.depthCue, 0, 1)) throw bad('cine.depthCue');
    if (!inRange(c.exposure, 0.5, 2)) throw bad('cine.exposure');
    if (c.hd !== 0 && c.hd !== 1) throw bad('cine.hd');
    if (!inRange(c.oversample, 1, 4)) throw bad('cine.oversample');
    if (c.tissue !== 0 && c.tissue !== 1) throw bad('cine.tissue');
    if (c.subsurface !== undefined && !inRange(c.subsurface, 0, 1)) throw bad('cine.subsurface');
    if (c.boundary !== undefined && !inRange(c.boundary, 0, 1)) throw bad('cine.boundary');
    if (c.peelMm !== undefined && !inRange(c.peelMm, 0, 40)) throw bad('cine.peelMm');
    if (c.lightAzimuth !== undefined && !inRange(c.lightAzimuth, -180, 180)) throw bad('cine.lightAzimuth');
    if (c.lightElevation !== undefined && !inRange(c.lightElevation, -90, 90)) throw bad('cine.lightElevation');

    if (c.subsurface === undefined) c.subsurface = 0.45;
    if (c.boundary === undefined) c.boundary = 0.2;
    if (c.peelMm === undefined) c.peelMm = 0;
    if (c.lightAzimuth === undefined) c.lightAzimuth = 35;
    if (c.lightElevation === undefined) c.lightElevation = 40;
  }
  if (o.planningSafe && o.cine !== null) throw bad('planningSafe (must not modify rendering)');
  return o as unknown as RenderPreset;
}

const REGISTRY: Record<string, RenderPreset> = {};
for (const raw of [planningSafe, cinematic]) {
  const p = parseRenderPreset(raw);
  REGISTRY[p.id] = p;
}

export function getRenderPreset(id: string): RenderPreset {
  const p = REGISTRY[id];
  if (!p) throw new Error(`Unknown render preset: ${id}`);
  return p;
}

interface NvSnapshot {
  illumination: number;
  gradientOpacity: number;
  renderSilhouette: number;
}
// Per-instance state: NiiVue's render settings before any preset, the serial queue
// of shaded applies, the generation of the latest call (older work is skipped), and
// the last preset that fully applied.
const nvSnapshots = new WeakMap<object, NvSnapshot>();
const queues = new WeakMap<object, Promise<void>>();
const generations = new WeakMap<object, number>();
const appliedPreset = new WeakMap<object, string>();

function snapshotOf(nv: any): NvSnapshot {
  let s = nvSnapshots.get(nv);
  if (!s) {
    s = {
      illumination: nv.opts?.gradientAmount ?? 0,
      gradientOpacity: nv.opts?.gradientOpacity ?? 0,
      renderSilhouette: nv.opts?.renderSilhouette ?? 0,
    };
    nvSnapshots.set(nv, s);
  }
  return s;
}

export interface ApplyRenderPresetOptions {
  planningSafe?: boolean;
  /**
   * False once the caller has replaced this nv (viewer re-init shares the canvas
   * and WebGL context): pending work for it is then dropped without touching GL.
   */
  isCurrent?: () => boolean;
}

/**
 * The look actually on screen for this nv: 'planning-safe' when the render values
 * equal the pre-preset snapshot (or no preset ever touched it), else the last
 * shaded preset that fully applied, else 'unknown' (a shaded apply failed midway).
 */
export function getAppliedRenderPreset(nv: any): string {
  const snap = nvSnapshots.get(nv);
  if (!snap) return 'planning-safe';
  if (isCineActive(nv)) return appliedPreset.get(nv) ?? 'unknown';
  if (nv.opts?.gradientAmount === snap.illumination && nv.opts?.gradientOpacity === snap.gradientOpacity) return 'planning-safe';
  return appliedPreset.get(nv) ?? 'unknown';
}

/**
 * Applies a preset in place (no volume reload; only GPU-side layer refreshes).
 * Idempotent. With `planningSafe` (or a planning-safe preset) every setting a
 * preset can change is restored to the value captured before the first apply.
 *
 * Planning-safe pre-empts: it takes effect synchronously in this call, never
 * waits behind queued work, and any older queued work is skipped.
 * Shaded presets run serially (last call wins). Rejections are the caller's to
 * surface; the queue itself is never poisoned.
 */
export function applyRenderPreset(nv: any, id: string, opts: ApplyRenderPresetOptions = {}): Promise<void> {
  const preset = getRenderPreset(id); // throws synchronously on unknown ids
  const gen = (generations.get(nv) ?? 0) + 1;
  generations.set(nv, gen);
  const isCurrent = () => generations.get(nv) === gen && (opts.isCurrent?.() ?? true);
  if (opts.planningSafe === true || preset.planningSafe) {
    return restorePlanningSafe(nv, isCurrent);
  }
  const prev = queues.get(nv) ?? Promise.resolve();
  const run = prev.then(() => applyShaded(nv, preset, isCurrent));
  queues.set(nv, run.catch(() => undefined));
  return run;
}

async function restorePlanningSafe(nv: any, isCurrent: () => boolean, keepFallback = false): Promise<void> {
  if (!isCurrent()) return;
  deactivateCine(nv, { keepFallback });
  const snap = snapshotOf(nv);
  if (nv.opts?.gradientAmount !== snap.illumination || nv.opts?.gradientOpacity !== snap.gradientOpacity) {
    // Both setters select the shader synchronously (before their first await), so
    // the plain render is in place when this call returns. Gradient opacity first:
    // setVolumeRenderIllumination re-selects the plain shader when both are zero.
    const pending = [
      nv.setGradientOpacity(snap.gradientOpacity, snap.renderSilhouette),
      nv.setVolumeRenderIllumination(snap.illumination),
    ];
    await Promise.all(pending);
  }
  appliedPreset.set(nv, 'planning-safe');
  if (isCurrent()) nv.drawScene?.();
}

async function applyShaded(nv: any, preset: RenderPreset, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return; // superseded (or nv replaced) while queued
  snapshotOf(nv);
  // NiiVue's lit shaders and the cinematic program are mutually exclusive: leave the cinematic one
  // before touching illumination, so the setters below select NiiVue's shaders again.

  // 1. NiiVue's plain volume shader (gradient opacity before illumination, see restorePlanningSafe).
  if (nv.opts?.gradientAmount !== 0 || nv.opts?.gradientOpacity !== 0) {
    await nv.setGradientOpacity(0, snapshotOf(nv).renderSilhouette);
    if (!isCurrent()) return;
    await nv.setVolumeRenderIllumination(0);
    if (!isCurrent()) return;
  }

  // 2. cinematic recolour program. If it cannot run (compile, anchor drift, textures, memory) the
  //    reason is logged once and surfaced through the cine status; the viewport is planning-safe.
  if (!activateCine(nv, preset.cine!)) {
    await restorePlanningSafe(nv, isCurrent, true);
    return;
  }

  appliedPreset.set(nv, preset.id);
  nv.drawScene?.();
}

// --- Per-layer tissue presets and modality (the sidebar UI calls these) -----------------------------------
// Tissue presets act in the cinematic look only; planning-safe / 2D never see them. The choice is remembered per
// layer, so switching looks and back keeps it.

/**
 * Whether the tissue / transfer-function controls make sense for this layer (nv.volumes index, id or volume
 * object): the background or any overlay that is a continuous scan the cinematic program can recolour. False for
 * label maps and masks (glass / LUT path), RGB images and layers not in the viewer.
 */
export function canLayerHaveTissue(nv: any, volume: number | string | any): boolean {
  const v = typeof volume === 'number' || typeof volume === 'string' ? (typeof volume === 'number' ? nv?.volumes?.[volume] : (nv?.volumes ?? []).find((x: any) => x.id === volume)) : volume;
  if (!v) return false;
  return canHaveTissue(nv, v) && isCineSupportedVolume(v);
}

/**
 * Gives a layer (nv.volumes index or volume id; the background or any overlay) a tissue preset, or clears it with
 * null. An overlay with a preset is drawn volumetrically with the background (own transfer function, opacity,
 * lighting). Returns false for a layer that does not exist, is a label map (those keep their LUT / glass path) or
 * cannot be recoloured. Throws on an unknown preset id.
 */
export function setLayerTissuePreset(nv: any, volume: number | string, presetId: string | null): boolean {
  const ok = setTissuePref(nv, volume, presetId);
  if (ok) refreshCineLayers(nv);
  return ok;
}

/** Overrides the detected modality of a layer (null returns to detection). */
export function setLayerModality(nv: any, volume: number | string, modality: Modality | null): boolean {
  const ok = setModalityPref(nv, volume, modality);
  if (ok) refreshCineLayers(nv);
  return ok;
}

/** The layer's current tissue preset id (or null), modality override (or null) and what detection says. */
export function getLayerTissue(nv: any, volume: number | string): tissueMod.LayerTissuePref | null {
  return getTissuePref(nv, volume);
}

export function setLayerTissueCustomStops(nv: any, volume: number | string, stops: any): boolean {
  const fn = (tissueMod as any).setTissueCustomStops;
  const ok = typeof fn === 'function' ? fn(nv, volume, stops) : false;
  if (ok) refreshCineLayers(nv);
  return ok;
}

export function setLayerTissueMacro(nv: any, volume: number | string, macro: any): boolean {
  const fn = (tissueMod as any).setTissueMacro;
  const ok = typeof fn === 'function' ? fn(nv, volume, macro) : false;
  if (ok) refreshCineLayers(nv);
  return ok;
}

export function resetLayerTissueCustom(nv: any, volume: number | string): boolean {
  const fn = (tissueMod as any).resetTissueCustom;
  const ok = typeof fn === 'function' ? fn(nv, volume) : false;
  if (ok) refreshCineLayers(nv);
  return ok;
}


/** Sets the layer's 3D contrast window (fractions of the volume's full range, like the 2D window) or clears it with null. */
export function setLayerTissueContrastWindow(nv: any, volume: number | string, win: { low: number; high: number } | null): boolean {
  const ok = tissueMod.setTissueContrastWindow(nv, volume, win);
  if (ok) refreshCineLayers(nv);
  return ok;
}
