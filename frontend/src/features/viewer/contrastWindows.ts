// Window presets, level/width maths, histogram resampling and axis ticks for the Contrast panel. Pure.
//
// Units: a "raw" value is a voxel value as NiiVue sees it (slope/intercept applied). A "display" value adds the
// zero-based-CT shift, so CT windows read in true Hounsfield units. A "fraction" is a position in [range.min, range.max].
import { percentile, ZERO_BASED_CT_SHIFT, type Modality, type VolumeStats } from './modality';

export interface Range { min: number; max: number }
export interface Window { lo: number; hi: number }

export interface WindowPreset {
  id: string;
  /** i18n key under viewer.contrast.preset. */
  labelKey: string;
  /** CT: level/width in HU. */
  level?: number;
  width?: number;
  /** MRI: percentiles of the foreground voxels. */
  pct?: [number, number];
  full?: boolean;
}

const FULL: WindowPreset = { id: 'full', labelKey: 'viewer.contrast.preset.fullRange', full: true };

const K = 'viewer.contrast.preset.';
const ct = (id: string, level: number, width: number): WindowPreset => ({ id, labelKey: K + id, level, width });
const mr = (id: string, pct: [number, number]): WindowPreset => ({ id, labelKey: K + id, pct });

// CT, level/width in HU. Brain 40/80, stroke 40/40, bone 600/2800 and temporal bone 700/4000 (alt. 600/2800) are the
// Radiopaedia "Windowing (CT)" / "CT head: an approach" values; subdural 75/215 sits in their 50-100 / 130-300 range.
// Vessels (CTA) 200/600 is the common contrast-enhanced head/neck setting (no single published standard).
// https://radiopaedia.org/articles/windowing-ct  https://radiopaedia.org/articles/ct-head-an-approach
const CT_PRESETS: WindowPreset[] = [
  ct('brain', 40, 80),
  ct('subdural', 75, 215),
  ct('stroke', 40, 40),
  ct('softTissue', 50, 400),
  ct('bone', 600, 2800),
  ct('temporalBone', 700, 4000),
  ct('vessels', 200, 600),
  FULL,
];

// MRI has no absolute units, so windows are percentiles of the foreground voxels (see modality.ts). Values are
// heuristics tuned per sequence: T1 gray/white matter occupy the middle of the foreground; enhancement, vessels (TOF)
// and DWI restriction are the bright tail; FLAIR/T2 lesions and edema are bright against suppressed/dark parenchyma.
const AUTO = mr('auto', [0.5, 99.5]);
const MRI_GENERIC: WindowPreset[] = [AUTO, mr('highContrast', [5, 95]), mr('bright', [1, 99.9]), FULL];
const MRI_T1: WindowPreset[] = [AUTO, mr('gmWm', [10, 90]), mr('highContrast', [5, 95]), FULL];
const MRI_T1C: WindowPreset[] = [AUTO, mr('enhancement', [30, 99.9]), mr('vessels', [60, 99.9]), mr('gmWm', [10, 90]), FULL];
const MRI_T2: WindowPreset[] = [AUTO, mr('lesionEdema', [30, 99]), mr('parenchyma', [5, 90]), FULL];
const MRI_FLAIR: WindowPreset[] = [AUTO, mr('lesionEdema', [40, 99.5]), mr('parenchyma', [5, 90]), FULL];
const MRI_ANGIO: WindowPreset[] = [AUTO, mr('vessels', [85, 99.9]), mr('smallVessels', [70, 99.9]), FULL];
const MRI_DWI: WindowPreset[] = [AUTO, mr('restriction', [60, 99.9]), mr('parenchyma', [5, 90]), FULL];
const MRI_ADC: WindowPreset[] = [AUTO, mr('parenchyma', [5, 95]), FULL];
const MRI_FA: WindowPreset[] = [AUTO, mr('whiteMatter', [30, 99.5]), FULL];

/** Non-T1/T2 sequences the Modality type does not carry, recognised from the file name. */
export function sequenceKindFromName(name: string): 'angio' | 'dwi' | 'adc' | 'fa' | null {
  if (/tof|mra|angio/i.test(name)) return 'angio';
  if (/(^|[^a-z])adc([^a-z]|$)/i.test(name)) return 'adc';
  if (/(^|[^a-z])(dwi|trace|b1000)([^a-z]|$)/i.test(name)) return 'dwi';
  if (/(^|[^a-z])fa([^a-z]|$)/i.test(name)) return 'fa';
  return null;
}

/** Presets offered for a modality (label maps only get Full range). Their index + 1 is the keyboard shortcut. */
export function presetsFor(modality: Modality, name = ''): WindowPreset[] {
  if (modality === 'ct') return CT_PRESETS;
  if (modality === 'label') return [FULL];
  const kind = sequenceKindFromName(name);
  if (kind === 'angio') return MRI_ANGIO;
  if (kind === 'dwi') return MRI_DWI;
  if (kind === 'adc') return MRI_ADC;
  if (kind === 'fa') return MRI_FA;
  if (modality === 't1') return MRI_T1;
  if (modality === 't1c') return MRI_T1C;
  if (modality === 't2') return MRI_T2;
  if (modality === 'flair') return MRI_FLAIR;
  return MRI_GENERIC;
}

/** Tooltip detail for a preset: level/width for CT, percentile span for MRI. */
export function presetDetail(p: WindowPreset): string {
  if (p.level !== undefined && p.width !== undefined) return `L ${p.level} / W ${p.width} HU`;
  if (p.pct) return `P${p.pct[0]}\u2013P${p.pct[1]}`;
  return '';
}

/** Offset added to raw values to show them in the modality's native unit. */
export const displayShift = (zeroBasedCT: boolean): number => (zeroBasedCT ? ZERO_BASED_CT_SHIFT : 0);

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

export const levelWidth = (w: Window): { level: number; width: number } => ({ level: (w.lo + w.hi) / 2, width: w.hi - w.lo });

/** Window from level/width, shifted (not squeezed) back inside `bounds` when it sticks out; width capped to the bounds. */
export function windowFromLevelWidth(level: number, width: number, bounds: Window, minWidth = 0): Window {
  const span = bounds.hi - bounds.lo;
  const w = clamp(width, Math.min(minWidth, span), span);
  let lo = level - w / 2;
  let hi = level + w / 2;
  if (lo < bounds.lo) { hi += bounds.lo - lo; lo = bounds.lo; }
  if (hi > bounds.hi) { lo -= hi - bounds.hi; hi = bounds.hi; }
  return { lo: Math.max(bounds.lo, lo), hi: Math.min(bounds.hi, hi) };
}

export const toFraction = (v: number, r: Range): number => (r.max > r.min ? clamp((v - r.min) / (r.max - r.min), 0, 1) : 0);
export const fromFraction = (f: number, r: Range): number => r.min + clamp(f, 0, 1) * (r.max - r.min);

/** A preset's window in raw voxel units, clamped to the range. `shift` is displayShift(); `stats` serves MRI percentiles. */
export function presetWindow(p: WindowPreset, r: Range, shift: number, stats: VolumeStats | null): Window {
  if (p.full || (p.pct && !stats)) return { lo: r.min, hi: r.max };
  let lo: number, hi: number;
  if (p.pct && stats) {
    lo = percentile(stats, p.pct[0]);
    hi = percentile(stats, p.pct[1]);
  } else {
    const level = p.level ?? 0, width = p.width ?? 1;
    lo = level - width / 2 - shift;
    hi = level + width / 2 - shift;
  }
  lo = clamp(lo, r.min, r.max);
  hi = clamp(hi, r.min, r.max);
  if (hi <= lo) return { lo: r.min, hi: r.max };
  return { lo, hi };
}

/** The first preset whose window matches (low, high) fractions within `tol`, or null. */
export function activePreset(presets: WindowPreset[], low: number, high: number, r: Range, shift: number, stats: VolumeStats | null, tol = 0.004): string | null {
  for (const p of presets) {
    const w = presetWindow(p, r, shift, stats);
    if (Math.abs(toFraction(w.lo, r) - low) <= tol && Math.abs(toFraction(w.hi, r) - high) <= tol) return p.id;
  }
  return null;
}

/**
 * Non-zero voxel counts resampled into `bins` bins over [range.min, range.max], as log1p heights in 0..1.
 * Reads the volume's 4096-bin statistics histogram (already cached), so it costs O(4096), not O(voxels).
 */
export function buildHistogram(stats: VolumeStats, r: Range, bins = 128): number[] {
  const out = new Array<number>(bins).fill(0);
  if (stats.max <= stats.min || r.max <= r.min) return out;
  const w = (stats.max - stats.min) / (stats.bins - 1);
  const counts = new Array<number>(bins).fill(0);
  for (let b = 0; b < stats.bins; b++) {
    const c = stats.histNonZero[b];
    if (!c) continue;
    const f = ((stats.min + b * w) - r.min) / (r.max - r.min);
    if (f < 0 || f > 1) continue;
    counts[Math.min(bins - 1, Math.floor(f * bins))] += c;
  }
  let peak = 0;
  for (let i = 0; i < bins; i++) { counts[i] = Math.log1p(counts[i]); if (counts[i] > peak) peak = counts[i]; }
  if (peak > 0) for (let i = 0; i < bins; i++) out[i] = counts[i] / peak;
  return out;
}

export interface Tick { /** Position as a fraction of the range. */ at: number; value: number; labelKey: string }

const CT_ANCHORS: Array<[number, string]> = [
  [-1000, 'viewer.contrast.tick.air'], [-100, 'viewer.contrast.tick.fat'], [40, 'viewer.contrast.tick.soft'],
  [700, 'viewer.contrast.tick.bone'], [3000, 'viewer.contrast.tick.metal'],
];

/** Axis ticks. CT: anatomical HU anchors inside the range; otherwise min / median / max. Values are display units. */
export function ticksFor(modality: Modality, r: Range, shift: number, stats: VolumeStats | null, minGap = 0.12): Tick[] {
  if (modality === 'ct') {
    // Labels closer than minGap would overlap; Fat (least useful) yields first, then later anchors.
    const kept: Tick[] = [];
    for (const i of [0, 2, 3, 4, 1]) {
      const [hu, labelKey] = CT_ANCHORS[i];
      const raw = hu - shift;
      if (raw < r.min || raw > r.max) continue;
      const at = toFraction(raw, r);
      if (kept.every(k => Math.abs(k.at - at) >= minGap)) kept.push({ at, value: hu, labelKey });
    }
    return kept.sort((a, b) => a.at - b.at);
  }
  const med = stats ? percentile(stats, 50) : (r.min + r.max) / 2;
  return [
    { at: 0, value: r.min + shift, labelKey: 'viewer.contrast.tick.min' },
    { at: toFraction(med, r), value: med + shift, labelKey: 'viewer.contrast.tick.median' },
    { at: 1, value: r.max + shift, labelKey: 'viewer.contrast.tick.max' },
  ];
}

/** Compact number for readouts: integers when wide, 2 decimals for |v| >= 1, 3 significant digits below (AD/RD/ADC live in 0..0.003). */
export const formatValue = (v: number): string => {
  const a = Math.abs(v);
  if (a >= 100) return String(Math.round(v));
  if (a >= 1 || a === 0) return String(Math.round(v * 100) / 100);
  return String(Number(v.toPrecision(3)));
};

/**
 * Intensity range of a volume for windowing. NiiVue's global_min/max can be missing or 0..0 for float maps whose
 * header cal_min=cal_max=0, which collapsed the window to a zero-width range; fall back to the data statistics.
 */
export function volumeRange(vol: any, stats: Range | null | (() => Range | null)): Range {
  const ok = (a: any, b: any) => Number.isFinite(a) && Number.isFinite(b) && b > a;
  if (ok(vol?.global_min, vol?.global_max)) return { min: vol.global_min, max: vol.global_max };
  const st = typeof stats === 'function' ? stats() : stats;
  if (st && ok(st.min, st.max)) return { min: st.min, max: st.max };
  if (ok(vol?.cal_min, vol?.cal_max)) return { min: vol.cal_min, max: vol.cal_max };
  return { min: 0, max: 1 };
}
