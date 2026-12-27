import { describe, it, expect } from 'vitest';
import {
  cleanLayerDisplayName, stripTractFilteredSuffix, isTractFilteredName, isVersionToken,
  applyPytCstAlias, hasLateralityToken, getTractStemKey, compareTractEntriesForGrouping,
  groupTractEntries, getTractBaselineBundle, isBaselineDirectional, getBaselineTractColor,
  isVirtualTractPath, sanitizeInputSpaces, sanitizeEntityName,
} from './tractNames';

describe('cleanLayerDisplayName', () => {
  it('strips extension, BIDS sub/space/desc entities and ACPC', () => {
    expect(cleanLayerDisplayName('sub-01_space-ACPC_desc-preproc_T1w.nii.gz')).toBe('T1w');
    expect(cleanLayerDisplayName('sub-001 ACPC FA.nii')).toBe('FA');
  });
  it('strips an underscore-delimited ACPC token', () => {
    expect(cleanLayerDisplayName('sub-001_ACPC_FA.nii')).toBe('FA');
  });
  it('keeps the desc value when it is meaningful (only the desc- key is dropped)', () => {
    expect(cleanLayerDisplayName('sub-001_space-ACPC_desc-skullstripped_T1w.nii.gz')).toBe('skullstripped T1w');
    expect(cleanLayerDisplayName('sub-001_desc-brain_T1w.nii.gz')).toBe('brain T1w');
    expect(cleanLayerDisplayName('sub-001_desc-inpainted_T1w.nii.gz')).toBe('inpainted T1w');
  });
  it('drops the generic desc-preproc value', () => {
    expect(cleanLayerDisplayName('sub-001_desc-preproc_T1w.nii.gz')).toBe('T1w');
    expect(cleanLayerDisplayName('sub-001_desc-PREPROC_T1w.nii.gz')).toBe('T1w');
  });
  it('drops sub, ses and space entities', () => {
    expect(cleanLayerDisplayName('sub-001_ses-02_space-MNI152_desc-brain_T1w.nii.gz')).toBe('brain T1w');
    expect(cleanLayerDisplayName('sub-001_ses-pre_T1w.nii.gz')).toBe('T1w');
  });
  it('keeps "skull stripped" from a _skull_stripped suffix', () => {
    expect(cleanLayerDisplayName('sub-001_desc-preproc_T1w_skull_stripped.nii.gz')).toBe('T1w skull stripped');
    expect(cleanLayerDisplayName('sub-001_space-ACPC_desc-preproc_T1w_skull_stripped.nii.gz')).toBe('T1w skull stripped');
  });
  it('does not strip entity-like substrings inside other words', () => {
    expect(cleanLayerDisplayName('subtle_space_map.nii')).toBe('subtle space map');
    expect(cleanLayerDisplayName('xdesc-tumor_mask.nii')).toBe('xdesc tumor mask');
  });
  it('drops "scalar" and turns separators into spaces', () => {
    expect(cleanLayerDisplayName('scalar_fa.nii.gz')).toBe('fa');
    expect(cleanLayerDisplayName('scalar_dec.mif')).toBe('dec');
    expect(cleanLayerDisplayName('tumor-core_mask.mgz')).toBe('tumor core mask');
  });
  it('falls back to the raw name when everything is stripped', () => {
    expect(cleanLayerDisplayName('sub-01.nii.gz')).toBe('sub 01');
  });
});

describe('filtered suffix', () => {
  it('stripTractFilteredSuffix strips repeated suffixes', () => {
    expect(stripTractFilteredSuffix('CST_L_filtered')).toEqual({ stripped: 'CST_L', wasFiltered: true });
    expect(stripTractFilteredSuffix('CST_L_filtered_filtered')).toEqual({ stripped: 'CST_L', wasFiltered: true });
    expect(stripTractFilteredSuffix('CST_L')).toEqual({ stripped: 'CST_L', wasFiltered: false });
  });
  it('isTractFilteredName ignores extension and case', () => {
    expect(isTractFilteredName('AF_R_filtered.tck')).toBe(true);
    expect(isTractFilteredName('AF_R_FILTERED.trk')).toBe(true);
    expect(isTractFilteredName('AF_R.tck')).toBe(false);
    expect(isTractFilteredName('filtered_AF_R.tck')).toBe(false);
  });
});

describe('isVersionToken', () => {
  it('recognises known and vN tokens', () => {
    for (const t of ['edited', 'COPY', 'v1', 'v12', 'final']) expect(isVersionToken(t)).toBe(true);
    for (const t of ['L', 'cst', 'vx', '1']) expect(isVersionToken(t)).toBe(false);
  });
});

describe('applyPytCstAlias', () => {
  it('maps pyt to cst', () => {
    expect(applyPytCstAlias('pyt')).toBe('cst');
    expect(applyPytCstAlias('pyt_l')).toBe('cst_l');
    expect(applyPytCstAlias('pyt-r')).toBe('cst-r');
  });
  it('leaves others untouched', () => {
    expect(applyPytCstAlias('cst_l')).toBe('cst_l');
    expect(applyPytCstAlias('pytx')).toBe('pytx');
  });
});

describe('hasLateralityToken', () => {
  it('detects l/r/left/right tokens', () => {
    expect(hasLateralityToken('IFOF_R.tck')).toBe(true);
    expect(hasLateralityToken('ifof-left.trk')).toBe(true);
    expect(hasLateralityToken('AF_Right_filtered')).toBe(true);
    expect(hasLateralityToken('IFOF L')).toBe(true);
  });
  it('no laterality for midline or embedded letters', () => {
    expect(hasLateralityToken('CC_1.tck')).toBe(false);
    expect(hasLateralityToken('CC.tck')).toBe(false);
    expect(hasLateralityToken('lateral_bundle')).toBe(false);
  });
});

describe('getTractStemKey', () => {
  it('pairs L/R synonyms', () => {
    expect(getTractStemKey('IFOF_R')).toBe('ifof_r');
    expect(getTractStemKey('IFOF_right')).toBe('ifof_r');
    expect(getTractStemKey('IFOF_left')).toBe('ifof_l');
    expect(getTractStemKey('IFOF-L.tck')).toBe('ifof_l');
  });
  it('ignores filtered and version suffixes after laterality', () => {
    expect(getTractStemKey('IFOF_R_filtered')).toBe('ifof_r');
    expect(getTractStemKey('IFOF_R_edited_filtered')).toBe('ifof_r');
    expect(getTractStemKey('IFOF_R_copy')).toBe('ifof_r');
  });
  it('aliases PYT to CST', () => {
    expect(getTractStemKey('PYT_L')).toBe('cst_l');
    expect(getTractStemKey('CST_L')).toBe('cst_l');
    expect(getTractStemKey('PYT')).toBe('cst');
  });
  it('without laterality returns normalized lowercase name (versions kept)', () => {
    expect(getTractStemKey('CC_1')).toBe('cc_1');
    expect(getTractStemKey('CC 1_edited')).toBe('cc_1_edited');
  });
});

describe('compareTractEntriesForGrouping', () => {
  const e = (name: string) => ({ name, path: name });
  it('unfiltered before filtered, shorter before longer, then alphabetical', () => {
    expect(compareTractEntriesForGrouping(e('A_R_filtered.tck'), e('A_R.tck'))).toBeGreaterThan(0);
    expect(compareTractEntriesForGrouping(e('A_R.tck'), e('A_R_edited.tck'))).toBeLessThan(0);
    expect(compareTractEntriesForGrouping(e('A_R_b.tck'), e('A_R_a.tck'))).toBeGreaterThan(0);
  });
});

describe('groupTractEntries', () => {
  const e = (name: string) => ({ name, path: `processed/tracts/${name}` });
  it('groups mixed list: L/R pairs, filtered, versions, PYT/CST, non-lateral parents', () => {
    const entries = [
      e('IFOF_R_filtered.tck'),
      e('IFOF_R.tck'),
      e('IFOF_left.tck'),
      e('PYT_L.trk'),
      e('CST_L_edited.tck'),
      e('CC_1_edited.tck'),
      e('CC_1.tck'),
      e('CC_2.tck'),
      e('Orphan_edited.tck'),
    ];
    const groups = groupTractEntries(entries);
    expect(groups.map(g => g.key)).toEqual(['cc_1', 'cc_2', 'ifof_l', 'ifof_r', 'orphan_edited', 'cst_l']);
    // groups are ordered by the main tract's name (PYT_L sorts last), not by key
    const byKey = Object.fromEntries(groups.map(g => [g.key, g.tracts.map(t => t.name)]));
    expect(byKey.cc_1).toEqual(['CC_1.tck', 'CC_1_edited.tck']);
    expect(byKey.cst_l).toEqual(['PYT_L.trk', 'CST_L_edited.tck']);
    expect(byKey.ifof_r).toEqual(['IFOF_R.tck', 'IFOF_R_filtered.tck']);
    expect(byKey.ifof_l).toEqual(['IFOF_left.tck']);
    expect(byKey.orphan_edited).toEqual(['Orphan_edited.tck']);
  });
  it('does not merge a longer name whose suffix is not a version token', () => {
    const groups = groupTractEntries([e('CC.tck'), e('CC_genu.tck')]);
    expect(groups.map(g => g.key).sort()).toEqual(['cc', 'cc_genu']);
  });
  it('empty list', () => {
    expect(groupTractEntries([])).toEqual([]);
  });
});

describe('baseline bundle / color', () => {
  it('extracts normalized bundle', () => {
    expect(getTractBaselineBundle('processed/tracts/CST_L.tck')).toBe('cst');
    expect(getTractBaselineBundle('x/PYT_right_filtered.trk')).toBe('cst');
    expect(getTractBaselineBundle('x/OR_ML_L.tck')).toBe('or_ml');
    expect(getTractBaselineBundle('x/FAT_edited.tck')).toBe('fat');
    expect(getTractBaselineBundle('x/PYT.tck')).toBe('cst');
  });
  it('cst is directional with no fixed color; unknown is neither', () => {
    expect(isBaselineDirectional('a/CST_R.tck')).toBe(true);
    expect(isBaselineDirectional('a/PYT_R.tck')).toBe(true);
    expect(getBaselineTractColor('a/CST_R.tck')).toBeNull();
    expect(isBaselineDirectional('a/Unknown_L.tck')).toBe(false);
    expect(getBaselineTractColor('a/Unknown_L.tck')).toBeNull();
  });
  it('known bundles have palette colors', () => {
    expect(getBaselineTractColor('a/AF_L.tck')).toEqual([200, 30, 45, 255]);
    expect(getBaselineTractColor('a/FAT_R.tck')).toEqual([0, 118, 178, 255]);
    expect(getBaselineTractColor('a/IFOF_R.tck')).toEqual([108, 146, 0, 255]);
    expect(getBaselineTractColor('a/OR_ML_R.tck')).toEqual([176, 128, 0, 255]);
  });
});

describe('isVirtualTractPath', () => {
  it('matches only generated ROI group paths', () => {
    expect(isVirtualTractPath('generated/roi_groups/foo')).toBe(true);
    expect(isVirtualTractPath('processed/tracts/foo.tck')).toBe(false);
    expect(isVirtualTractPath('/generated/roi_groups/foo')).toBe(false);
  });
});

describe('name whitespace sanitization', () => {
  it('sanitizeInputSpaces replaces spaces and invalid path characters immediately while typing', () => {
    expect(sanitizeInputSpaces('ROI 1')).toBe('ROI_1');
    expect(sanitizeInputSpaces('My   ROI/a:b')).toBe('My_ROI_a_b');
    expect(sanitizeInputSpaces('Untitled_')).toBe('Untitled_');
  });

  it('sanitizeEntityName collapses underscores and trims edges to match backend sanitize_name', () => {
    expect(sanitizeEntityName(' ROI 1 ')).toBe('ROI_1');
    expect(sanitizeEntityName('__My   Bundle__')).toBe('My_Bundle');
    expect(sanitizeEntityName('   ')).toBe('');
  });
});
