export const SKIN_LAYER_PATH = 'generated/skin/outer_skin';

export interface NiiVueColorMap {
  R: number[];
  G: number[];
  B: number[];
  A: number[];
  I: number[];
  labels?: string[];
}

export const MERIDIAN_MASK_COLORMAPS: Record<string, NiiVueColorMap> = {
  meridian_mask_red: {
    R: [255, 255, 255],
    G: [0, 0, 0],
    B: [0, 0, 0],
    A: [0, 255, 255],
    I: [0, 1, 255],
    labels: ['background', 'mask', 'mask'],
  },
  meridian_mask_yellow: {
    R: [255, 255, 255],
    G: [225, 225, 225],
    B: [0, 0, 0],
    A: [0, 255, 255],
    I: [0, 1, 255],
    labels: ['background', 'mask', 'mask'],
  },
  meridian_mask_black: {
    R: [0, 0, 0],
    G: [0, 0, 0],
    B: [0, 0, 0],
    A: [0, 255, 255],
    I: [0, 1, 255],
    labels: ['background', 'mask', 'mask'],
  },
};

export interface ColorChoice { name: string; rgba: [number, number, number, number] }

// Shared categorical palette — one set of saturated mid-dark hues for tracts,
// networks and layer colors alike. Strong contrast on light and dark canvases.
export const PALETTE_CHOICES: ColorChoice[] = [
  { name: 'Crimson',  rgba: [200, 30, 45, 255] },
  { name: 'Orange',   rgba: [225, 112, 0, 255] },
  { name: 'Amber',    rgba: [176, 128, 0, 255] },
  { name: 'Olive',    rgba: [108, 146, 0, 255] },
  { name: 'Green',    rgba: [0, 132, 72, 255] },
  { name: 'Teal',     rgba: [0, 137, 140, 255] },
  { name: 'Cerulean', rgba: [0, 118, 178, 255] },
  { name: 'Azure',    rgba: [43, 91, 198, 255] },
  { name: 'Indigo',   rgba: [92, 70, 190, 255] },
  { name: 'Purple',   rgba: [148, 62, 178, 255] },
  { name: 'Magenta',  rgba: [196, 52, 126, 255] },
  { name: 'Bronze',   rgba: [138, 90, 48, 255] },
  { name: 'Coal',     rgba: [64, 66, 72, 255] },
];

export const TRACT_PALETTE: [number, number, number, number][] = PALETTE_CHOICES.map(c => c.rgba);

export const paletteSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_');

// Solid single-color colormaps generated from the shared palette, so any
// palette color can paint a volume layer (tumorcore → Magenta, Edema → Amber,
// Necrosis → Coal by default).
export const SOLID_COLOR_COLORMAPS: Record<string, { label: string; rgba: [number, number, number, number] }> =
  Object.fromEntries(PALETTE_CHOICES.map(c => [
    `meridian_solid_${paletteSlug(c.name)}`,
    { label: c.name, rgba: c.rgba },
  ]));

export const FALLBACK_COLORMAPS = [
  'gray',
  'red',
  'green',
  'blue',
  'mako',
  'viridis',
  'plasma',
  'inferno',
  'magma',
  'cividis',
  'warm',
  'cool',
  'bone',
  'jet',
  'hot',
  'meridian_skin',
];

// Curated colormap whitelist for the layer palette picker. Everything else
// NiiVue ships (ct_*, afni_*, bcgwhw, actc, blue2*, cet_*, cubehelix, green2*,
// kry_*, lipspencer, lipari, navia, nih_*, random, redyell, rocket, roi,
// surface, turbo, x_rain, …) is intentionally shed — as are the old flat
// meridian_mask_* entries, replaced by the shared solid palette colors.
export const ALLOWED_COLORMAPS = new Set<string>([
  ...FALLBACK_COLORMAPS,
  ...Object.keys(SOLID_COLOR_COLORMAPS),
]);

export const CUSTOM_COLORMAP_LABELS: Record<string, string> = {
  meridian_skin: 'Pink skin',
  rgb: 'Direction (RGB)',
  ...Object.fromEntries(Object.entries(SOLID_COLOR_COLORMAPS).map(([k, v]) => [k, v.label])),
};

export const COLORMAP_PREVIEW_COLORS: Record<string, [number, number, number, number]> = {
  meridian_skin: [255, 182, 193, 255],
  rgb: [255, 80, 80, 255],
  ...Object.fromEntries(Object.entries(SOLID_COLOR_COLORMAPS).map(([k, v]) => [k, v.rgba])),
  gray: [185, 185, 185, 255],
  red: [255, 0, 0, 255],
  green: [0, 190, 90, 255],
  blue: [40, 105, 255, 255],
  mako: [0, 150, 200, 255],
  viridis: [68, 190, 112, 255],
  plasma: [205, 70, 120, 255],
  inferno: [230, 95, 45, 255],
  magma: [190, 70, 120, 255],
  cividis: [170, 155, 80, 255],
  warm: [255, 150, 0, 255],
  cool: [55, 190, 235, 255],
  bone: [200, 180, 150, 255],
  jet: [40, 130, 245, 255],
  hot: [255, 120, 30, 255],
  gold: [255, 200, 0, 255],
  violet: [150, 65, 245, 255],
};

export const isDecLayerPath = (path: string): boolean => {
  const lower = path.toLowerCase();
  return lower.includes('dec') || lower.includes('direction') || lower.includes('scalar_dec');
};

export const inferDefaultVolumeColormap = (path: string, fallback = 'gray'): string => {
  const lower = path.toLowerCase();
  const tokenized = lower.replace(/[^a-z0-9]+/g, '_');
  const hasToken = (token: string) => new RegExp(`(^|_)${token}(_|$)`).test(tokenized);
  if (isDecLayerPath(path)) return 'rgb';
  if (lower.includes('aseg')) return 'jet';
  if (lower.startsWith(SKIN_LAYER_PATH) || lower.includes('/skin/') || hasToken('skin')) return 'meridian_skin';
  if (lower.includes('edema') || lower.includes('oedema') || hasToken('ed')) return 'meridian_solid_amber';
  if (lower.includes('necrosis') || lower.includes('necrotic') || hasToken('nec') || hasToken('ncr') || hasToken('net')) return 'meridian_solid_coal';
  if (/gliomoda[_-]enhancing/.test(lower)) return 'meridian_solid_orange';
  if (
    lower.includes('tumor_core') ||
    lower.includes('tumour_core') ||
    lower.includes('tumor-core') ||
    lower.includes('tumour-core') ||
    lower.includes('tumorcore') ||
    hasToken('tc') ||
    lower.includes('lesion')
  ) {
    return 'meridian_solid_magenta';
  }
  return fallback;
};

export const formatColormapLabel = (name: string): string => {
  if (CUSTOM_COLORMAP_LABELS[name]) return CUSTOM_COLORMAP_LABELS[name];
  return name.replace(/_/g, ' ');
};

export const getColormapPreviewColor = (name: string): [number, number, number, number] => {
  return COLORMAP_PREVIEW_COLORS[name] ?? [190, 190, 190, 255];
};
