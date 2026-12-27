import { useCallback, useState } from 'react';
import { DEFAULT_CLIP_PREFS, type ClipOrientation, type ClipPrefs } from './clipPlane';

export const PLANNING_SAFE_STORAGE_KEY = 'meridian.viewer.planningSafe';
/** The one shaded look. Planning-safe is reached through the toggle. */
export const RENDER_LOOK = 'cinematic';
// Older builds let the user pick a look; that choice is dropped silently.
const LEGACY_PRESET_KEY = 'meridian.viewer.renderPreset';

export const HIDPI_STORAGE_KEY = 'meridian.viewer.hiDpi';
/** Render-scale cap: a 3x display must not shade 9x the pixels. */
export const MAX_VIEWER_DPR = 2;
/** NiiVue forceDevicePixelRatio: the display ratio capped at MAX_VIEWER_DPR, or 1 when high resolution is off. */
export function viewerPixelRatio(hiDpi: boolean, deviceRatio: number = window.devicePixelRatio): number {
  if (!hiDpi || !(deviceRatio > 1)) return 1;
  return Math.min(deviceRatio, MAX_VIEWER_DPR);
}

export const SLICE_PLANES_STORAGE_KEY = 'meridian.viewer.slicePlanes';

export const CINE_STORAGE_KEY = 'meridian.viewer.cineSliders';
/** Look sliders [min, max] (setCineParams clamps to the same limits). Defaults come from presets/cinematic.json. */
export const CINE_SLIDERS = {
  contrast: [0.8, 1.8],
  ao: [0, 1.5],
  shadow: [0, 1],
  subsurface: [0, 1],
  specular: [0, 1],
  rim: [0, 1],
  boundary: [0, 1],
  peelMm: [0, 35],
  depthCue: [0, 1],
  exposure: [0.5, 2],
} as const;
export type CineSlider = keyof typeof CINE_SLIDERS;
/** Light direction in degrees, persisted with the sliders (setCineParams clamps to the same limits). */
export const CINE_LIGHT = { lightAzimuth: [-180, 180], lightElevation: [-90, 90] } as const;
export type CineLightKey = keyof typeof CINE_LIGHT;
export type CineOverrides = Partial<Record<CineSlider | CineLightKey, number>>;

export type CineBackdrop = 'obsidian' | 'slate' | 'theme';
export const BACKDROP_STORAGE_KEY = 'meridian.viewer.cineBackdrop';
export const OBSIDIAN_BACK_COLOR: [number, number, number, number] = [7 / 255, 8 / 255, 12 / 255, 1];

export function readCineBackdrop(): CineBackdrop {
  try {
    const v = localStorage.getItem(BACKDROP_STORAGE_KEY);
    if (v === 'obsidian' || v === 'slate' || v === 'theme') return v;
  } catch { /* ignore */ }
  return 'obsidian';
}

export function useCineBackdrop(): [CineBackdrop, (b: CineBackdrop) => void] {
  const [backdrop, setBackdropState] = useState<CineBackdrop>(readCineBackdrop);
  const setBackdrop = useCallback((b: CineBackdrop) => {
    setBackdropState(b);
    try { localStorage.setItem(BACKDROP_STORAGE_KEY, b); } catch { /* best-effort */ }
  }, []);
  return [backdrop, setBackdrop];
}

export const PROGRESSIVE_STORAGE_KEY = 'meridian.viewer.cineProgressive';

export function readCineProgressive(): boolean {
  try {
    return localStorage.getItem(PROGRESSIVE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function useCineProgressive(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean>(() => readCineProgressive());
  const update = useCallback((next: boolean) => {
    setOn(next);
    try {
      localStorage.setItem(PROGRESSIVE_STORAGE_KEY, next ? '1' : '0');
    } catch { /* ignore */ }
  }, []);
  return [on, update];
}

export interface RenderPrefs { planningSafe: boolean; cine: CineOverrides; slicePlanes: boolean; hiDpi: boolean }

function readCine(): CineOverrides {
  try {
    const o = JSON.parse(localStorage.getItem(CINE_STORAGE_KEY) ?? '{}');
    const out: CineOverrides = {};
    const ranges: Record<string, readonly [number, number]> = { ...CINE_SLIDERS, ...CINE_LIGHT };
    for (const k of Object.keys(ranges) as Array<CineSlider | CineLightKey>) {
      const [lo, hi] = ranges[k];
      if (k === 'peelMm' && o[k] === 13.5) continue; // the retired t1-brain default: it cut the occipital cortex
      if (typeof o?.[k] === 'number' && o[k] >= lo && o[k] <= hi) out[k] = o[k];
    }
    return out;
  } catch { return {}; }
}

export function readRenderPrefs(): RenderPrefs {
  let planningSafe = false;
  let slicePlanes = true;
  let hiDpi = true;
  try {
    localStorage.removeItem(LEGACY_PRESET_KEY);
    planningSafe = localStorage.getItem(PLANNING_SAFE_STORAGE_KEY) === 'true';
    slicePlanes = localStorage.getItem(SLICE_PLANES_STORAGE_KEY) !== 'false';
    hiDpi = localStorage.getItem(HIDPI_STORAGE_KEY) !== 'false';
  } catch { /* storage unavailable: use defaults */ }
  return { planningSafe, cine: readCine(), slicePlanes, hiDpi };
}

/** Planning-safe state and slider overrides, persisted to localStorage. */
export function useRenderPrefs() {
  const [prefs, setPrefs] = useState<RenderPrefs>(readRenderPrefs);
  const setPlanningSafe = useCallback((planningSafe: boolean) => {
    setPrefs(p => ({ ...p, planningSafe }));
    try { localStorage.setItem(PLANNING_SAFE_STORAGE_KEY, String(planningSafe)); } catch { /* best-effort */ }
  }, []);
  const setSlicePlanes = useCallback((slicePlanes: boolean) => {
    setPrefs(p => ({ ...p, slicePlanes }));
    try { localStorage.setItem(SLICE_PLANES_STORAGE_KEY, String(slicePlanes)); } catch { /* best-effort */ }
  }, []);
  const setHiDpi = useCallback((hiDpi: boolean) => {
    setPrefs(p => ({ ...p, hiDpi }));
    try { localStorage.setItem(HIDPI_STORAGE_KEY, String(hiDpi)); } catch { /* best-effort */ }
  }, []);
  const setCine = useCallback((patch: CineOverrides) => {
    setPrefs(p => {
      const cine = { ...p.cine, ...patch };
      try { localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify(cine)); } catch { /* best-effort */ }
      return { ...p, cine };
    });
  }, []);
  const resetCine = useCallback(() => {
    setPrefs(p => ({ ...p, cine: {} }));
    try { localStorage.removeItem(CINE_STORAGE_KEY); } catch { /* best-effort */ }
  }, []);
  return { ...prefs, setPlanningSafe, setSlicePlanes, setHiDpi, setCine, resetCine };
}

export const CLIP_STORAGE_KEY = 'meridian.viewer.clipPlane';
const CLIP_ORIENTATIONS: readonly ClipOrientation[] = ['axial', 'coronal', 'sagittal', 'view'];

/** Saved 3D clip-plane state (orientation, depth, flip; `on` is session-only and always starts false); anything malformed falls back field by field to the defaults. */
export function readClipPrefs(): ClipPrefs {
  try {
    const o = JSON.parse(localStorage.getItem(CLIP_STORAGE_KEY) ?? 'null');
    if (!o || typeof o !== 'object') return { ...DEFAULT_CLIP_PREFS };
    const prefs: ClipPrefs = {
      on: false, // never restored: the clip starts off on every launch
      orientation: CLIP_ORIENTATIONS.includes(o.orientation) ? o.orientation : DEFAULT_CLIP_PREFS.orientation,
      depthPct: typeof o.depthPct === 'number' && Number.isFinite(o.depthPct) ? Math.min(100, Math.max(0, o.depthPct)) : DEFAULT_CLIP_PREFS.depthPct,
      flip: o.flip === true,
    };
    const v = o.viewAziElev;
    if (Array.isArray(v) && v.length === 2 && v.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) prefs.viewAziElev = [v[0], v[1]];
    return prefs;
  } catch { return { ...DEFAULT_CLIP_PREFS }; }
}

/** 3D clip-plane state, persisted to localStorage. */
export function useClipPrefs(): [ClipPrefs, (patch: Partial<ClipPrefs>) => void] {
  const [prefs, setPrefs] = useState<ClipPrefs>(readClipPrefs);
  const update = useCallback((patch: Partial<ClipPrefs>) => {
    setPrefs(p => {
      const next = { ...p, ...patch };
      try { const { on: _on, ...persisted } = next; localStorage.setItem(CLIP_STORAGE_KEY, JSON.stringify(persisted)); } catch { /* best-effort */ }
      return next;
    });
  }, []);
  return [prefs, update];
}
