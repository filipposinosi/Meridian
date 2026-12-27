// Modality detection and the per-volume intensity statistics tissue presets are windowed with.
//
// Detection order (architecture section E): label map, then CT (filename signal, else the HU
// signature), then the MRI sequence from the filename, else a generic MRI. A JSON/BIDS sidecar
// (`Modality`) is deliberately not read: the viewer loads NIfTI by URL, and a sidecar fetch would be
// new backend work. The filename carries the BIDS suffix (`_T1w`, `_ce-gd_T1w`, `_ct`, `FLAIR`).
//
// Statistics are one histogram pass over the volume (about 0.1 s at 256^3), computed on demand and
// cached on the volume object, never per frame. MRI windows are percentiles of the foreground voxels: the
// non-zero ones above a noise floor (a tenth of the 99.5th percentile). A real T1 has noisy air (95% of its
// voxels non-zero, values 1-10 of 680), where "non-zero" alone would put p5-p25 in the air.
import { isDiscreteLayer } from '../../lib/viewerDepth';
import { isLabelLike } from './layerTextures';

export type Modality = 'label' | 'ct' | 't1' | 't1c' | 't2' | 'flair' | 'mri';

export interface VolumeStats {
  /** Scaled (slope/intercept applied) range of the finite voxels. */
  min: number;
  max: number;
  total: number;
  nonZero: number;
  /** Every scaled value is an integer (a CT stored in whole HU, a label map). */
  integer: boolean;
  bins: number;
  /** Value below which a voxel is background noise (MRI percentiles skip it). */
  floor: number;
  histAll: Uint32Array;
  histNonZero: Uint32Array;
  /** Wall time of the pass, ms (the load-time measurement). */
  ms: number;
}

export interface ModalityInfo {
  modality: Modality;
  /** CT angiography (filename, or contrast-range voxels). Only meaningful for CT. */
  cta: boolean;
  /** The CTA signal is the filename (reliable); the voxel-range signal alone also fires on bone, so defaults use this one. */
  ctaByName: boolean;
  /** CT stored with air near 0 (HU + 1024): its values are shifted by -1024 to HU. */
  zeroBasedCT: boolean;
  source: 'label' | 'name' | 'intensity' | 'default';
}

const HIST_BINS = 4096;

/** CT filename token: `ct`, `cta`, `angio` delimited by non-letters (sub-01_ct.nii.gz, CT_head, head-cta). */
const CT_NAME = /(^|[^a-z])(ct|cta|angio|ctangio)([^a-z]|$)/i;
const CTA_NAME = /angio|(^|[^a-z])cta([^a-z]|$)/i;
const FLAIR_NAME = /flair/i;
const T1C_NAME = /t1c|t1ce|t1gd|t1\+c|ce-|gad|(^|[^a-z])gd([^a-z]|$)|contrast/i;
const T2_NAME = /t2/i;
const T1_NAME = /t1|mprage|spgr|bravo/i;

const baseName = (v: any): string => String(v?.name ?? v?.url ?? '').split(/[\\/]/).pop() ?? '';

/** Slope/intercept the way NiiVue's orient shader and the cinematic pack apply them. */
function scaling(v: any): { slope: number; inter: number } {
  const slope = !v.hdr?.scl_slope || Number.isNaN(v.hdr.scl_slope) ? 1 : v.hdr.scl_slope;
  const inter = Number.isNaN(v.hdr?.scl_inter) ? 0 : (v.hdr?.scl_inter ?? 0);
  return { slope, inter };
}

/** Histograms of the first (or current) frame, cached on the volume. */
export function volumeStats(v: any): VolumeStats {
  const frame = v.frame4D ?? 0;
  const cached = v.__meridianStats as (VolumeStats & { frame: number; len: number }) | undefined;
  if (cached && cached.frame === frame && cached.len === v.img?.length) return cached;
  const stats = computeStats(v, frame);
  v.__meridianStats = stats;
  return stats;
}

/** Same histograms restricted to the voxels where `keep` (one flag per 3D voxel, the volume's own order) is non-zero. Not cached. */
export function maskedVolumeStats(v: any, keep: Uint8Array): VolumeStats {
  return computeStats(v, v.frame4D ?? 0, keep);
}

function computeStats(v: any, frame: number, keep?: Uint8Array): VolumeStats & { frame: number; len: number } {
  const t0 = performance.now();
  const img = v.img as ArrayLike<number>;
  const n = Math.min(img.length, v.nVox3D ?? img.length);
  const off = frame > 0 && frame < (v.nFrame4D ?? 1) ? frame * n : 0;
  const { slope, inter } = scaling(v);
  let min = Infinity, max = -Infinity, integer = true;
  for (let i = 0; i < n; i++) {
    if (keep && !keep[i]) continue;
    const f = img[off + i] * slope + inter;
    if (!Number.isFinite(f) || f < -10000) continue;
    if (f < min) min = f;
    if (f > max) max = f;
    if (integer && f !== Math.round(f)) integer = false;
  }
  if (min > max) { min = 0; max = 0; }
  const histAll = new Uint32Array(HIST_BINS);
  const histNonZero = new Uint32Array(HIST_BINS);
  const k = max > min ? (HIST_BINS - 1) / (max - min) : 0;
  let total = 0, nonZero = 0;
  for (let i = 0; i < n; i++) {
    if (keep && !keep[i]) continue;
    const f = img[off + i] * slope + inter;
    if (!Number.isFinite(f) || f < -10000) continue;
    const b = Math.floor((f - min) * k);
    histAll[b]++;
    total++;
    if (f !== 0) { histNonZero[b]++; nonZero++; }
  }
  const stats = { min, max, total, nonZero, integer, bins: HIST_BINS, floor: 0, histAll, histNonZero, ms: 0, frame, len: img.length };
  stats.floor = NOISE_FLOOR * histPercentile(stats, histNonZero, nonZero, 99.5, 0);
  stats.ms = performance.now() - t0;
  return stats;
}

/** Value below which `q` percent of the counted voxels (those at or above `from`) lie, interpolated inside the bin. */
function histPercentile(s: VolumeStats, hist: Uint32Array, count: number, q: number, from: number): number {
  if (s.max <= s.min) return s.min;
  const w = (s.max - s.min) / (s.bins - 1);
  const first = Math.max(0, Math.ceil((from - s.min) / w));
  let n = 0;
  for (let b = first; b < s.bins; b++) n += hist[b];
  if (n === 0 || count === 0) return s.min;
  const target = Math.min(1, Math.max(0, q / 100)) * n;
  let acc = 0;
  for (let b = first; b < s.bins; b++) {
    const c = hist[b];
    if (c > 0 && acc + c >= target) return s.min + (b + (target - acc) / c - 0.5) * w;
    acc += c;
  }
  return s.max;
}

const NOISE_FLOOR = 0.1;

/** Percentile `q` of the foreground voxels (non-zero and above the noise floor), or of every voxel with `all`. */
export function percentile(s: VolumeStats, q: number, all = false): number {
  if (all) return histPercentile(s, s.histAll, s.total, q, s.min);
  return histPercentile(s, s.histNonZero, s.nonZero, q, s.floor);
}

/** Fraction of all voxels with scaled value in [lo, hi]. */
export function fractionIn(s: VolumeStats, lo: number, hi: number): number {
  if (s.total === 0) return 0;
  if (s.max <= s.min) return s.min >= lo && s.min <= hi ? 1 : 0;
  const w = (s.max - s.min) / (s.bins - 1);
  let c = 0;
  for (let b = 0; b < s.bins; b++) {
    const centre = s.min + b * w;
    if (centre >= lo - w / 2 && centre <= hi + w / 2) c += s.histAll[b];
  }
  return c / s.total;
}

/** Air near 0 (not -1000), bone above 2000, whole numbers: a CT written as HU + 1024. */
export function looksZeroBasedCT(s: VolumeStats): boolean {
  return s.integer && s.max > 2000 && s.min >= -2 && percentile(s, 1, true) <= 30;
}

/** Hounsfield offset applied to a volume treated as CT. */
export const ZERO_BASED_CT_SHIFT = -1024;

const CTA_VOXEL_SHARE = 0.003;

/** CT signature: p1 <= -900, max >= 1000, and at least 10% of voxels in the air band. */
function looksLikeCT(s: VolumeStats): boolean {
  return percentile(s, 1, true) <= -900 && s.max >= 1000 && fractionIn(s, -1100, -900) >= 0.1;
}

/** More than 0.3% of the soft-tissue-to-contrast window (-100..600 HU) sits in the 200-600 HU contrast range. */
function hasContrastVoxels(s: VolumeStats, shift: number): boolean {
  const window = fractionIn(s, -100 - shift, 600 - shift);
  return window > 0 && fractionIn(s, 200 - shift, 600 - shift) / window > CTA_VOXEL_SHARE;
}

export function mriSequenceFromName(name: string): Modality {
  if (FLAIR_NAME.test(name)) return 'flair';
  if (T2_NAME.test(name) && !T1_NAME.test(name)) return 't2';
  if (T1C_NAME.test(name)) return 't1c';
  if (T2_NAME.test(name)) return 't2';
  if (T1_NAME.test(name)) return 't1';
  return 'mri';
}

/** Detects the modality of a loaded NiiVue volume (cached on the volume). */
export function detectModality(v: any): ModalityInfo {
  if (v.__meridianModality && v.__meridianModalityKey === v.img?.length) return v.__meridianModality as ModalityInfo;
  const info = detect(v);
  v.__meridianModality = info;
  v.__meridianModalityKey = v.img?.length;
  return info;
}

function detect(v: any): ModalityInfo {
  const name = baseName(v);
  if (isDiscreteLayer(v) || isLabelLike(v)) return { modality: 'label', cta: false, ctaByName: false, zeroBasedCT: false, source: 'label' };
  const s = volumeStats(v);
  const byName = CT_NAME.test(name);
  if (byName || looksLikeCT(s)) {
    // A 0-based CT is only taken on the filename: an MRI with max > 2000 and a zero background looks the same.
    const zeroBased = byName && looksZeroBasedCT(s);
    const shift = zeroBased ? ZERO_BASED_CT_SHIFT : 0;
    return {
      modality: 'ct', zeroBasedCT: zeroBased, source: byName ? 'name' : 'intensity',
      ctaByName: CTA_NAME.test(name),
      cta: CTA_NAME.test(name) || hasContrastVoxels(s, shift),
    };
  }
  const seq = mriSequenceFromName(name);
  return { modality: seq, cta: false, ctaByName: false, zeroBasedCT: false, source: seq === 'mri' ? 'default' : 'name' };
}
