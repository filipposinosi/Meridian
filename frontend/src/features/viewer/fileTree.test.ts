import { describe, it, expect } from 'vitest';
import { findPreferredAcpcFile, flattenNiftiFiles, isExcludedPath, isHiddenFromFiles } from './fileTree';
import type { TreeNode } from './fileTree';

const file = (path: string, display?: string): TreeNode => ({ name: path.split('/').pop()!, path, type: 'file', display });
const dir = (path: string, children: TreeNode[]): TreeNode => ({ name: path.split('/').pop()!, path, type: 'dir', children });

describe('flattenNiftiFiles', () => {
  it('returns [] for null and for an empty dir', () => {
    expect(flattenNiftiFiles(null)).toEqual([]);
    expect(flattenNiftiFiles(dir('root', []))).toEqual([]);
  });

  it('flattens nested tree preserving order and skipping dirs and non-volume files', () => {
    const tree = dir('root', [
      file('root/a_T1w.nii.gz'),
      dir('root/anat', [file('root/anat/b.nii'), file('root/anat/notes.txt'), file('root/anat/c.mgz')]),
      file('root/d.tck'),
    ]);
    expect(flattenNiftiFiles(tree)).toEqual([
      { path: 'root/a_T1w.nii.gz', name: 'a T1w' },
      { path: 'root/anat/b.nii', name: 'b' },
      { path: 'root/anat/c.mgz', name: 'c' },
    ]);
  });

  it('prefers display over the cleaned name and matches extensions case-insensitively', () => {
    const tree = dir('r', [file('r/x.NII.GZ', 'My Display'), file('r/y.nii')]);
    expect(flattenNiftiFiles(tree)).toEqual([
      { path: 'r/x.NII.GZ', name: 'My Display' },
      { path: 'r/y.nii', name: 'y' },
    ]);
  });

  it('deduplicates by path and appends to a supplied accumulator', () => {
    const tree = dir('r', [file('r/a.nii'), file('r/a.nii')]);
    const acc = [{ path: 'pre', name: 'pre' }];
    expect(flattenNiftiFiles(tree, acc)).toEqual([{ path: 'pre', name: 'pre' }, { path: 'r/a.nii', name: 'a' }]);
    expect(acc).toHaveLength(2);
  });

  it('skips excluded directories but keeps lesion segmentations', () => {
    const tree = dir('r', [
      file('r/cache/a.nii'), file('r/roi/b.nii'), file('r/transformations/c.nii'), file('r/session_temps/d.nii'),
      file('r/segmentations/e.nii'), file('r/segmentations/lesion/tumorcore.nii.gz'), file('r/keep.nii'),
    ]);
    expect(flattenNiftiFiles(tree).map(f => f.path)).toEqual(['r/segmentations/lesion/tumorcore.nii.gz', 'r/keep.nii']);
  });
});

describe('isExcludedPath', () => {
  it('matches only whole path segments', () => {
    expect(isExcludedPath('a/cache/x.nii')).toBe(true);
    expect(isExcludedPath('cache/x.nii')).toBe(true);
    expect(isExcludedPath('a/cached/x.nii')).toBe(false);
    expect(isExcludedPath('a/segmentations/x.nii')).toBe(true);
    expect(isExcludedPath('a/segmentations/lesion/x.nii')).toBe(false);
  });

  it('hides files inside tractseg subfolders but not at the tractseg root', () => {
    expect(isExcludedPath('dwi/tractseg_output/TOM/AF_left.nii.gz')).toBe(true);
    expect(isExcludedPath('tracts/tractseg/bundle_segmentations/CST_right.nii.gz')).toBe(true);
    expect(isExcludedPath('dwi/tractseg_output/peaks.nii.gz')).toBe(false);
  });
});

describe('isHiddenFromFiles', () => {
  it('hides eddy / dwiref files anywhere', () => {
    expect(isHiddenFromFiles('processed/preprocessing/sub-vine/dwi/sub-vine_space-ACPC_dwiref.nii.gz')).toBe(true);
    expect(isHiddenFromFiles('processed/preprocessing/sub-vine/dwi/sub-vine_space-ACPC_model-eddy_stat-cnr_dwimap.nii.gz')).toBe(true);
  });
  it('hides dseg files inside reconstruction outputs only', () => {
    expect(isHiddenFromFiles('processed/mrtrix_singleshell_ss3t_noACT/sub-vine/dwi/sub-vine_space-ACPC_seg-4S256Parcels_dseg.nii.gz')).toBe(true);
    expect(isHiddenFromFiles('processed/mrtrix_singleshell_ss3t_noACT/atlases/atlas-4S256Parcels/atlas-4S256Parcels_space-MNI_dseg.nii.gz')).toBe(true);
    expect(isHiddenFromFiles('processed/x/derivatives/qsirecon-MRtrix3_fork-SS3T_act-None/sub-vine/dwi/a_dseg.nii.gz')).toBe(true);
    expect(isHiddenFromFiles('processed/preprocessing/sub-vine/anat/sub-vine_space-ACPC_desc-aseg_dseg.nii.gz')).toBe(false);
    expect(isHiddenFromFiles('processed/segmentations/lesion/lesion_dseg.nii.gz')).toBe(false);
  });
  it('keeps scalars, T1w, combined segmentations and lesion masks', () => {
    for (const p of ['processed/mrtrix_singleshell_ss3t_noACT/derivatives/dwi/scalar_fa.nii.gz', 'derivatives/freesurfer/sub-vine/mri/aparc+aseg_space-native.nii.gz', 'processed/segmentations/lesion/lesion.nii.gz', 'sub-vine/anat/sub-vine_T1w.nii.gz'])
      expect(isHiddenFromFiles(p)).toBe(false);
  });
  it('does not change flattenNiftiFiles (label lookup for loaded layers)', () => {
    const t = dir('r', [file('r/processed/mrtrix_x/sub/dwi/a_dseg.nii.gz')]);
    expect(flattenNiftiFiles(t)).toHaveLength(1);
  });
});

describe('findPreferredAcpcFile', () => {
  it('selects ACPC when a template derivative appears first', () => {
    const template = file('anat/sub-1_space-MNI152NLin2009cAsym_desc-preproc_T1w.nii.gz');
    const acpc = file('anat/sub-1_space-ACPC_desc-preproc_T1w.nii.gz');
    const tree = dir('root', [template, dir('anat', [acpc])]);
    expect(findPreferredAcpcFile(tree, name => name.endsWith('_desc-preproc_t1w.nii.gz'))).toBe(acpc.path);
  });

  it('preserves legacy tree order when no matching file has an ACPC entity', () => {
    const legacy = file('anat/sub-1_desc-preproc_T1w.nii.gz');
    const mask = file('anat/sub-1_space-ACPC_desc-brain_mask.nii.gz');
    const tree = dir('root', [mask, legacy]);
    expect(findPreferredAcpcFile(tree, name => name.endsWith('_desc-preproc_t1w.nii.gz'))).toBe(legacy.path);
  });
});
