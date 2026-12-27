// Which glossy surfaces to build for the visible volumes, and how to tint them.
// Pure functions over NiiVue volume shapes (img, cal_min/cal_max, colormap), so they
// can be unit-tested without WebGL.

export type RGB = [number, number, number];

export interface GlassVolumeLike {
  img?: ArrayLike<number> | null;
  cal_min?: number;
  cal_max?: number;
  global_min?: number;
  colormap?: string;
  colormapLabel?: { lut: ArrayLike<number>; min: number; max: number } | null;
  __meridianGlassClass?: GlassClass;
  __meridianLabelColors?: ReadonlyMap<number, RGB>;
}

export type GlassClass =
  | { kind: 'labels'; labels: number[] }
  | { kind: 'binary'; value: number }
  /** overLimit: a label-like integer map with more than MAX_GLASS_LABELS ids (no glass for it). */
  | { kind: 'continuous'; overLimit?: true };

export type GlassKind = 'labels' | 'iso';

export interface GlassItem {
  /** Stable cache key within a viewer: path + mode + threshold/labels. */
  key: string;
  path: string;
  kind: GlassKind;
  /** Raw-unit isosurface threshold (kind 'iso'). */
  iso?: number;
  /** Label ids (kind 'labels'). */
  labels?: number[];
  /** Tint for 'iso'; per-label tints for 'labels'. */
  color: RGB;
  labelColors?: Record<number, RGB>;
  /** Opacity factor relative to the shared surface opacity. */
  strength: number;
  /** Optional explicit mesh URL (overrides default /nifti-mesh builder, e.g. parcellation networks). */
  meshUrl?: string;
}

/** Neutral white-blue fallback tint: reads as glass on both light and dark backgrounds. */
export const GLASS_TINT: RGB = [226, 234, 245];
export const MAX_GLASS_LABELS = 256;

/**
 * The one label / mask / continuous scan (glass surfaces, cinematic nearest sampling, modality), cached on the
 * volume: label map (<= 256 integer ids), binary mask, or continuous. An integer image is continuous when its
 * values are many (more than 64 distinct) and neighbouring voxels
 * mostly differ, like a uint8 T1 (FreeSurfer T1.mgz); labels are sparse ids or piecewise-constant regions.
 */
export function classifyVolume(v: GlassVolumeLike): GlassClass {
  if (v.__meridianGlassClass) return v.__meridianGlassClass;
  const img = v.img;
  let result: GlassClass = { kind: 'continuous' };
  let overLimit = false;
  if (img && img.length) {
    const seen = new Set<number>();
    let integral = true;
    let pairs = 0;
    let changes = 0;
    for (let i = 0; i < img.length; i++) {
      const x = img[i];
      if (x === 0) continue;
      if (!Number.isFinite(x)) continue;
      if (!Number.isInteger(x)) { integral = false; break; }
      if (!seen.has(x)) {
        seen.add(x);
        if (seen.size > MAX_GLASS_LABELS) { integral = false; overLimit = changes <= 0.25 * pairs; break; } // piecewise-constant, not a dense scan
      }
      if (i > 0 && img[i - 1] !== 0) { pairs++; if (img[i - 1] !== x) changes++; }
    }
    const dense = seen.size > 64 && changes > 0.25 * pairs; // ponytail: neighbour change ratio alone; real T1 0.46-0.67, aparc+aseg ~0.1
    if (integral && seen.size === 1) result = { kind: 'binary', value: [...seen][0] };
    else if (integral && seen.size > 1 && !dense) result = { kind: 'labels', labels: [...seen].sort((a, b) => a - b) };
  }
  if (overLimit) result = { kind: 'continuous', overLimit: true };
  v.__meridianGlassClass = result;
  return result;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export interface ColormapLookup {
  /** NiiVue colormap(name) LUT: RGBA x 256. */
  (name: string): ArrayLike<number> | null;
}

const isGrayName = (name?: string) => !name || /^(gray|grey|gray_r|gray_alpha)$/i.test(name);

function lutColor(lut: ArrayLike<number> | null, t: number): RGB | null {
  if (!lut || lut.length < 4) return null;
  const n = Math.floor(lut.length / 4);
  const i = Math.min(n - 1, Math.max(0, Math.round(t * (n - 1))));
  return [lut[i * 4], lut[i * 4 + 1], lut[i * 4 + 2]];
}

export function labelColor(v: GlassVolumeLike, label: number, lookup: ColormapLookup): RGB {
  const mapped = v.__meridianLabelColors?.get(label);
  if (mapped) return mapped;
  const cl = v.colormapLabel;
  if (cl && label >= cl.min && label <= cl.max) {
    const k = (label - cl.min) * 4;
    if ((cl.lut[k + 3] ?? 0) > 0) return [cl.lut[k], cl.lut[k + 1], cl.lut[k + 2]];
  }
  const lo = v.cal_min ?? 0;
  const hi = v.cal_max ?? lo + 1;
  const t = hi > lo ? (label - lo) / (hi - lo) : 1;
  const c = lutColor(v.colormap ? lookup(v.colormap) : null, Math.min(1, Math.max(0, t)));
  if (c && c[0] + c[1] + c[2] > 180) return c; // near-black LUT entries would vanish into the dark background
  // Deterministic fallback: golden-angle hue spread.
  const h = (label * 137.508) % 360;
  const f = (n: number) => { const k = (n + h / 60) % 6; return Math.round(255 * (0.82 - 0.52 * Math.max(0, Math.min(k, 4 - k, 1)))); };
  return [f(5), f(3), f(1)];
}

/** Tint of a binary mask: the colormap's bright end, neutral when the colormap is greyscale or dark. */
export function layerTint(v: GlassVolumeLike, lookup: ColormapLookup): RGB {
  if (isGrayName(v.colormap)) return GLASS_TINT;
  const c = lutColor(lookup(v.colormap!), 0.85);
  return c && c[0] + c[1] + c[2] > 12 ? c : GLASS_TINT;
}

/**
 * The glass surfaces of one binary or label layer (segmentations, lesion masks, ROIs, parcellations);
 * continuous volumes get none. Layer opacity is applied by GlassSurfaces, not here.
 */
export function planGlassLayer(path: string, v: GlassVolumeLike, lookup: ColormapLookup): GlassItem | null {
  const cls = classifyVolume(v);
  if (cls.kind === 'labels') {
    const labelColors: Record<number, RGB> = {};
    for (const l of cls.labels) labelColors[l] = labelColor(v, l, lookup);
    return { key: `${path}|labels`, path, kind: 'labels', labels: cls.labels, color: GLASS_TINT, labelColors, strength: 1 };
  }
  if (cls.kind === 'binary') {
    const iso = cls.value / 2;
    return { key: `${path}|iso|${round3(iso)}`, path, kind: 'iso', iso, color: layerTint(v, lookup), strength: 1 };
  }
  return null;
}

/**
 * Surfaces of layers that are merely hidden (unloaded but still in the rail) stay, so showing them again does not
 * refetch; surfaces of unloaded-and-removed layers, or left over from another file variant of a loaded layer, go.
 */
export function retainedGlassKeys(
  existing: Iterable<string>, wanted: ReadonlySet<string>, sourceOfKey: ReadonlyMap<string, string>,
  keepSources: ReadonlySet<string>, loadedSources: ReadonlySet<string>,
): Set<string> {
  const keep = new Set<string>();
  for (const key of existing) {
    const source = sourceOfKey.get(key);
    if (!wanted.has(key) && source !== undefined && keepSources.has(source) && !loadedSources.has(source)) keep.add(key);
  }
  return keep;
}
