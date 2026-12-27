import { describe, it, expect } from 'vitest';
import {
  isDecLayerPath, inferDefaultVolumeColormap, formatColormapLabel, getColormapPreviewColor,
  paletteSlug, PALETTE_CHOICES, TRACT_PALETTE, SOLID_COLOR_COLORMAPS, FALLBACK_COLORMAPS,
  ALLOWED_COLORMAPS, CUSTOM_COLORMAP_LABELS, COLORMAP_PREVIEW_COLORS, MERIDIAN_MASK_COLORMAPS,
  SKIN_LAYER_PATH,
} from './colormaps';

describe('isDecLayerPath', () => {
  it('detects DEC / direction filenames case-insensitively', () => {
    expect(isDecLayerPath('processed/recon/scalar_dec.nii.gz')).toBe(true);
    expect(isDecLayerPath('sub-01_DEC.nii.gz')).toBe(true);
    expect(isDecLayerPath('direction_map.nii.gz')).toBe(true);
  });
  it('rejects non-DEC files', () => {
    expect(isDecLayerPath('sub-01_T1w.nii.gz')).toBe(false);
    expect(isDecLayerPath('scalar_fa.nii.gz')).toBe(false);
  });
});

describe('inferDefaultVolumeColormap', () => {
  it('DEC files use rgb', () => {
    expect(inferDefaultVolumeColormap('recon/scalar_dec.nii.gz')).toBe('rgb');
  });
  it('FA, T1 and generic files use the fallback (default gray)', () => {
    expect(inferDefaultVolumeColormap('recon/scalar_fa.nii.gz')).toBe('gray');
    expect(inferDefaultVolumeColormap('anat/sub-01_T1w.nii.gz')).toBe('gray');
    expect(inferDefaultVolumeColormap('anat/sub-01_T1w.nii.gz', 'viridis')).toBe('viridis');
  });
  it('segmentation (aseg) uses jet', () => {
    expect(inferDefaultVolumeColormap('segmentations/aparc+aseg.mgz')).toBe('jet');
  });
  it('skin layer uses the skin colormap', () => {
    expect(inferDefaultVolumeColormap(SKIN_LAYER_PATH)).toBe('meridian_skin');
    expect(inferDefaultVolumeColormap('foo/skin/x.nii.gz')).toBe('meridian_skin');
    expect(inferDefaultVolumeColormap('sub_skin.nii.gz')).toBe('meridian_skin');
  });
  it('tumor sub-region masks map to solid palette colors', () => {
    expect(inferDefaultVolumeColormap('seg/edema.nii.gz')).toBe('meridian_solid_amber');
    expect(inferDefaultVolumeColormap('seg/sub_ED.nii.gz')).toBe('meridian_solid_amber');
    expect(inferDefaultVolumeColormap('seg/necrosis.nii.gz')).toBe('meridian_solid_coal');
    expect(inferDefaultVolumeColormap('seg/sub_ncr.nii.gz')).toBe('meridian_solid_coal');
    expect(inferDefaultVolumeColormap('seg/tumor_core.nii.gz')).toBe('meridian_solid_magenta');
    expect(inferDefaultVolumeColormap('seg/lesion_mask.nii.gz')).toBe('meridian_solid_magenta');
  });
  it('token match does not fire on substrings', () => {
    // "ed" token must not match inside "speed"/"med"
    expect(inferDefaultVolumeColormap('seg/med.nii.gz')).toBe('gray');
  });
});

describe('formatColormapLabel', () => {
  it('uses custom labels when present', () => {
    expect(formatColormapLabel('meridian_skin')).toBe('Pink skin');
    expect(formatColormapLabel('rgb')).toBe('Direction (RGB)');
    expect(formatColormapLabel('meridian_solid_crimson')).toBe('Crimson');
  });
  it('replaces underscores with spaces otherwise', () => {
    expect(formatColormapLabel('some_odd_map')).toBe('some odd map');
    expect(formatColormapLabel('viridis')).toBe('viridis');
  });
});

describe('getColormapPreviewColor', () => {
  it('returns the known color', () => {
    expect(getColormapPreviewColor('red')).toEqual([255, 0, 0, 255]);
    expect(getColormapPreviewColor('meridian_solid_crimson')).toEqual([200, 30, 45, 255]);
  });
  it('falls back to neutral gray for unknown names', () => {
    expect(getColormapPreviewColor('does_not_exist')).toEqual([190, 190, 190, 255]);
  });
});

describe('palette constants', () => {
  it('paletteSlug lowercases and collapses non-alphanumerics', () => {
    expect(paletteSlug('Crimson')).toBe('crimson');
    expect(paletteSlug('Dark Teal-2')).toBe('dark_teal_2');
  });
  it('TRACT_PALETTE mirrors PALETTE_CHOICES rgba', () => {
    expect(TRACT_PALETTE).toEqual(PALETTE_CHOICES.map(c => c.rgba));
    expect(TRACT_PALETTE).toHaveLength(13);
  });
  it('solid colormaps are generated for each palette color', () => {
    expect(Object.keys(SOLID_COLOR_COLORMAPS)).toHaveLength(PALETTE_CHOICES.length);
    expect(SOLID_COLOR_COLORMAPS.meridian_solid_magenta).toEqual({ label: 'Magenta', rgba: [196, 52, 126, 255] });
  });
  it('allowed colormaps = fallbacks + solids; sheds legacy mask maps', () => {
    for (const n of FALLBACK_COLORMAPS) expect(ALLOWED_COLORMAPS.has(n)).toBe(true);
    for (const n of Object.keys(SOLID_COLOR_COLORMAPS)) expect(ALLOWED_COLORMAPS.has(n)).toBe(true);
    expect(ALLOWED_COLORMAPS.has('meridian_mask_red')).toBe(false);
    expect(ALLOWED_COLORMAPS.has('turbo')).toBe(false);
  });
  it('every allowed colormap has a preview color', () => {
    for (const n of ALLOWED_COLORMAPS) expect(COLORMAP_PREVIEW_COLORS[n], n).toBeDefined();
  });
  it('custom labels include skin and rgb', () => {
    expect(CUSTOM_COLORMAP_LABELS.meridian_skin).toBe('Pink skin');
  });
  it('mask colormaps have consistent LUT array lengths', () => {
    for (const cm of Object.values(MERIDIAN_MASK_COLORMAPS)) {
      const n = cm.R.length;
      expect([cm.G.length, cm.B.length, cm.A.length, cm.I.length]).toEqual([n, n, n, n]);
    }
  });
});
