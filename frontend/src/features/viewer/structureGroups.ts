// Parcellation labels are grouped by FreeSurfer LUT name prefix for the Structures list.
export type StructureGroup = 'cortical' | 'subcortical' | 'whiteMatter' | 'other';
export const STRUCTURE_ORDER: StructureGroup[] = ['cortical', 'subcortical', 'whiteMatter', 'other'];

const SUBCORTICAL = /^(?:(?:left|right)[-_ ])?(?:thalamus|caudate|putamen|pallidum|hippocampus|amygdala|accumbens|ventraldc|cerebellum|brain[-_ ]?stem)/i;

export const structureGroup = (name: string): StructureGroup => {
  if (/^wm[-_]/i.test(name) || /white[-_ ]matter/i.test(name)) return 'whiteMatter';
  if (/^ctx[-_]/i.test(name)) return 'cortical';
  if (SUBCORTICAL.test(name)) return 'subcortical';
  if (/cerebral[-_ ]cortex$/i.test(name)) return 'cortical';
  return 'other';
};

/** Stable sort of label ids into group order; within a group the incoming order is kept. */
export const groupLabelIds = (ids: readonly number[], nameOf: (id: number) => string): Array<{ id: number; group: StructureGroup }> => {
  const tagged = ids.map(id => ({ id, group: structureGroup(nameOf(id)) }));
  return STRUCTURE_ORDER.flatMap(g => tagged.filter(x => x.group === g));
};
