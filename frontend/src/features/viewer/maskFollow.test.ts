import { describe, expect, it, vi } from 'vitest';
import { gridOf, gridsMatch, isFollowableMask, loadMaskFollowingParent } from './maskFollow';

const A = [[1, 0, 0, -90], [0, 1, 0, -126], [0, 0, 1, -72], [0, 0, 0, 1]];

describe('gridsMatch', () => {
  it('matches equal dims and affine within 1e-3', () => {
    const b = A.map(r => r.slice()); b[1][3] += 5e-4;
    expect(gridsMatch({ dims: [10, 11, 12], affine: A }, { dims: [10, 11, 12], affine: b })).toBe(true);
  });
  it('rejects different dims, affine beyond tolerance, or a missing grid', () => {
    const b = A.map(r => r.slice()); b[0][0] = 1.002;
    expect(gridsMatch({ dims: [10, 11, 12], affine: A }, { dims: [10, 11, 13], affine: A })).toBe(false);
    expect(gridsMatch({ dims: [10, 11, 12], affine: A }, { dims: [10, 11, 12], affine: b })).toBe(false);
    expect(gridsMatch(null, { dims: [10, 11, 12], affine: A })).toBe(false);
  });
  it('reads a NiiVue image grid from hdr.dims and its affine', () => {
    expect(gridOf({ hdr: { dims: [3, 4, 5, 6, 1], affine: A } })).toEqual({ dims: [4, 5, 6], affine: A });
    expect(gridOf({})).toBeNull();
  });
});

describe('isFollowableMask', () => {
  it('only native label/mask volumes', () => {
    expect(isFollowableMask('sub/anat/sub-01_lesion.nii.gz')).toBe(true);
    expect(isFollowableMask('sub/anat/aseg.nii.gz')).toBe(true);
    for (const p of ['sub/anat/tumour.nii.gz', 'sub/anat/sub-1_brain_mask.nii.gz', 'sub/anat/ROI-hand.nii']) expect(isFollowableMask(p)).toBe(true);
    for (const p of ['sub-tumor01/anat/sub-tumor01_T1w.nii.gz', 'sub/anat/sub-1_T1w_masked.nii.gz', 'lesion/anat/scan.nii.gz']) expect(isFollowableMask(p)).toBe(false);
    expect(isFollowableMask('processed/seg/lesion.nii.gz')).toBe(false);
    expect(isFollowableMask('sub/anat/T1w.nii.gz')).toBe(false);
    expect(isFollowableMask('processed/tracts/a.tck')).toBe(false);
  });
});

describe('loadMaskFollowingParent', () => {
  it('keeps the raw mask when a parent matches (no warp-to-mni call)', async () => {
    const loadImage = vi.fn(async (p: string) => ({ p }));
    const resolveAligned = vi.fn(async (p: string) => `${p}.aligned`);
    const r = await loadMaskFollowingParent('m.nii.gz', { loadImage, findParent: () => 'parent', resolveAligned });
    expect(r).toEqual({ loaded: { p: 'm.nii.gz' }, loadedPath: 'm.nii.gz', parent: 'parent' });
    expect(resolveAligned).not.toHaveBeenCalled();
  });
  it('falls back to the aligned display path when no parent matches', async () => {
    const loadImage = vi.fn(async (p: string) => ({ p }));
    const r = await loadMaskFollowingParent('m.nii.gz', { loadImage, findParent: () => null, resolveAligned: async (p) => `${p}.aligned` });
    expect(r).toEqual({ loaded: { p: 'm.nii.gz.aligned' }, loadedPath: 'm.nii.gz.aligned', parent: null });
    expect(loadImage).toHaveBeenCalledTimes(2);
  });
  it('reuses the raw image when alignment returns the same path', async () => {
    const loadImage = vi.fn(async (p: string) => ({ p }));
    const r = await loadMaskFollowingParent('m.nii.gz', { loadImage, findParent: () => null, resolveAligned: async (p) => p });
    expect(r.parent).toBeNull();
    expect(loadImage).toHaveBeenCalledTimes(1);
  });
});
