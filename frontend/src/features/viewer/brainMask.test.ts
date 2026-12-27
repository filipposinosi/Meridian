import { describe, expect, it } from 'vitest';
import { findBrainMask } from './brainMask';

const FILES = [
  'sub-blowers/anat/sub-blowers_T1w.nii.gz',
  'sub-blowers/anat/sub-blowers_FLAIR.nii.gz',
  'processed/skullstrip/sub-blowers_T1w_desc-brain.nii.gz',
  'processed/skullstrip/sub-blowers_T1w_desc-brainmask.nii.gz',
  'processed/skullstrip/sub-blowers_FLAIR_desc-brain.nii.gz',
  'processed/skullstrip/sub-blowers_FLAIR_desc-brainmask.nii.gz',
];

describe('findBrainMask', () => {
  it('prefers the layer-specific mask over the T1w mask', () => {
    expect(findBrainMask('sub-blowers/anat/sub-blowers_FLAIR.nii.gz', FILES))
      .toBe('processed/skullstrip/sub-blowers_FLAIR_desc-brainmask.nii.gz');
  });

  it('falls back to any desc-brainmask when the layer has none', () => {
    const noFlair = FILES.filter(f => !f.includes('FLAIR_desc-brainmask'));
    expect(findBrainMask('sub-blowers/anat/sub-blowers_FLAIR.nii.gz', noFlair))
      .toBe('processed/skullstrip/sub-blowers_T1w_desc-brainmask.nii.gz');
  });

  it('never picks the skull-stripped image (desc-brain) as a mask', () => {
    const onlyImage = ['processed/skullstrip/sub-blowers_T1w_desc-brain.nii.gz'];
    expect(findBrainMask('sub-blowers/anat/sub-blowers_T1w.nii.gz', onlyImage)).toBeNull();
  });

  it('falls back to desc-brain_mask, then SynthSeg / aseg outputs', () => {
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', ['derivatives/a/sub-x_desc-brain_mask.nii.gz', 'seg/sub-x_synthseg.nii.gz']))
      .toBe('derivatives/a/sub-x_desc-brain_mask.nii.gz');
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', ['seg/sub-x_synthseg.nii.gz', 'seg/aseg+aparc.nii.gz']))
      .toBe('seg/sub-x_synthseg.nii.gz');
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', ['seg/aseg+aparc.nii.gz'])).toBe('seg/aseg+aparc.nii.gz');
  });

  it('splits Windows backslash paths', () => {
    const win = ['processed\\skullstrip\\sub-x_T1w_desc-brainmask.nii.gz', 'processed\\skullstrip\\sub-x_FLAIR_desc-brainmask.nii.gz'];
    expect(findBrainMask('sub-x\\anat\\sub-x_FLAIR.nii.gz', win)).toBe(win[1]);
  });

  it('breaks ties among desc-brainmask files by preferring T1w, else list order', () => {
    const list = [
      'processed/skullstrip/sub-x_T2w_desc-brainmask.nii.gz',
      'processed/skullstrip/sub-x_T1w_desc-brainmask.nii.gz',
    ];
    expect(findBrainMask('sub-x/anat/sub-x_FLAIR.nii.gz', list)).toBe(list[1]);
    const noT1 = ['a/sub-x_T2w_desc-brainmask.nii.gz', 'b/sub-x_PD_desc-brainmask.nii.gz'];
    expect(findBrainMask('sub-x/anat/sub-x_FLAIR.nii.gz', noT1)).toBe(noT1[0]);
  });

  it('prefers synthseg over aseg regardless of list order', () => {
    const list = ['seg/aseg+aparc.nii.gz', 'seg/sub-x_synthseg.nii.gz'];
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', list)).toBe(list[1]);
  });

  it('matches synthseg/aseg only at a non-letter boundary', () => {
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', ['seg/phasegrad.nii.gz', 'seg/baseGlobal.nii.gz'])).toBeNull();
    expect(findBrainMask('sub-x/anat/sub-x_T1w.nii.gz', ['seg/sub-x_aseg.nii.gz'])).toBe('seg/sub-x_aseg.nii.gz');
  });

  it('returns null when no mask exists, and accepts .nii paths for the layer stem', () => {
    expect(findBrainMask('sub-blowers/anat/sub-blowers_FLAIR.nii.gz', ['sub-blowers/anat/sub-blowers_FLAIR.nii.gz'])).toBeNull();
    expect(findBrainMask('sub-blowers/anat/sub-blowers_FLAIR.nii', [FILES[5]])).toBe(FILES[5]);
  });

  it('a post-op (ses-post) layer does not take the ses-pre mask; same session and no-session still match', () => {
    const files = [
      'sub/ses-pre/anat/sub-1_ses-pre_T1w.nii.gz',
      'processed/sub-1_ses-pre_T1w_desc-brainmask.nii.gz',
      'processed/sub-1_ses-post_T1w_desc-brainmask.nii.gz',
    ];
    expect(findBrainMask('sub/ses-post/anat/sub-1_ses-post_T1c.nii.gz', files)).toBe('processed/sub-1_ses-post_T1w_desc-brainmask.nii.gz');
    expect(findBrainMask('sub/ses-post/anat/sub-1_ses-post_T1c.nii.gz', files.slice(0, 2))).toBeNull();
    expect(findBrainMask('sub/anat/sub-1_T1w.nii.gz', ['p/sub-1_T1w_desc-brainmask.nii.gz'])).toBe('p/sub-1_T1w_desc-brainmask.nii.gz');
    expect(findBrainMask('sub/anat/sub-1_T1w.nii.gz', files.slice(1))).toBeNull();
  });

  it('a mask is used only for a layer in the same space (a native mask never gates an ACPC layer, nor the reverse)', () => {
    const acpc = 'p/sub-1_space-ACPC_T1w_desc-brainmask.nii.gz';
    const native = 'p/sub-1_T1w_desc-brainmask.nii.gz';
    expect(findBrainMask('sub/anat/sub-1_T1w.nii.gz', [acpc])).toBeNull();
    expect(findBrainMask('sub/anat/sub-1_space-ACPC_T1c.nii.gz', [acpc])).toBe(acpc);
    expect(findBrainMask('sub/anat/sub-1_space-ACPC_T1c.nii.gz', [native])).toBeNull();
    expect(findBrainMask('sub/anat/sub-1_T1c.nii.gz', [acpc, native])).toBe(native);
    expect(findBrainMask('sub/anat/sub-1_T1w.nii.gz', ['p/sub-1_space-ACPC_desc-brain_mask.nii.gz', 'p/sub-1_space-MNI_synthseg.nii.gz'])).toBeNull();
  });

  it("tier 1 (the layer's own stem) is unchanged by session / space", () => {
    expect(findBrainMask('a/x_space-ACPC_T1w.nii.gz', ['m/x_space-ACPC_T1w_desc-brainmask.nii.gz'])).toBe('m/x_space-ACPC_T1w_desc-brainmask.nii.gz');
  });

  it("never takes QSIPrep's diffusion-coverage mask from a dwi folder for an anatomical layer", () => {
    const dwi = 'processed/qsiprep/sub-1/dwi/sub-1_space-ACPC_desc-brain_mask.nii.gz';
    const anat = 'processed/qsiprep/sub-1/anat/sub-1_space-ACPC_desc-brain_mask.nii.gz';
    const layer = 'processed/qsiprep/sub-1/anat/sub-1_space-ACPC_desc-preproc_T1w.nii.gz';
    expect(findBrainMask(layer, [dwi])).toBeNull();
    expect(findBrainMask(layer, [dwi, anat])).toBe(anat);
    expect(findBrainMask(layer, ['p\\dwi\\sub-1_space-ACPC_desc-brain_mask.nii.gz'])).toBeNull();
  });
  it('matches ACPC anatomy to its brain mask even when the template mask comes first', () => {
    const t1 = 'anat/sub-1_space-ACPC_desc-preproc_T1w.nii.gz';
    const acpc = 'anat/sub-1_space-ACPC_desc-brain_mask.nii.gz';
    const template = 'anat/sub-1_space-MNI152NLin2009cAsym_desc-brain_mask.nii.gz';
    expect(findBrainMask(t1, [template, acpc])).toBe(acpc);
  });

});
