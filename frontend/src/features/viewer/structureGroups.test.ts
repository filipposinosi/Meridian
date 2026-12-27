import { describe, expect, it } from 'vitest';
import { groupLabelIds, structureGroup } from './structureGroups';
import { getLabelInfo } from '../../components/freesurferLut';

describe('structureGroup', () => {
  it('groups FreeSurfer LUT names by prefix', () => {
    expect(structureGroup('ctx-lh-precuneus')).toBe('cortical');
    expect(structureGroup('ctx_rh_G_front_sup')).toBe('cortical');
    expect(structureGroup('Left-Cerebral-Cortex')).toBe('cortical');
    expect(structureGroup('Left-Thalamus')).toBe('subcortical');
    expect(structureGroup('Right-Hippocampus')).toBe('subcortical');
    expect(structureGroup('Brain-Stem')).toBe('subcortical');
    expect(structureGroup('Left-Cerebellum-Cortex')).toBe('subcortical');
    expect(structureGroup('wm-lh-insula')).toBe('whiteMatter');
    expect(structureGroup('Left-Cerebral-White-Matter')).toBe('whiteMatter');
    expect(structureGroup('CSF')).toBe('other');
  });

  it('orders ids cortical, subcortical, white matter, other, keeping order inside a group', () => {
    const names: Record<number, string> = { 1: 'CSF', 2: 'wm-lh-x', 3: 'ctx-lh-b', 4: 'Left-Putamen', 5: 'ctx-lh-a' };
    const out = groupLabelIds([1, 2, 3, 4, 5], id => names[id]);
    expect(out.map(x => x.id)).toEqual([3, 5, 4, 2, 1]);
  });

  it('classifies real LUT entries without throwing', () => {
    expect(structureGroup(getLabelInfo(17).name)).toBe('subcortical');
    expect(structureGroup(getLabelInfo(1002).name)).toBe('cortical');
  });
});
