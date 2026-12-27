import { cleanLayerDisplayName } from './tractNames';

export interface TreeNode { name: string; display?: string; path: string; type: 'dir' | 'file'; children?: TreeNode[]; space?: string; category?: string }

const EXCLUDED_FILE_DIRS = /(^|\/)(cache|roi|transformations|session_temps)(\/|$)/i;
// segmentations/ is hidden, except the lesion mask outputs (tumorcore/edema/enhancing/necrosis/lesion)
const SEGMENTATIONS_DIR = /(^|\/)segmentations(\/|$)/i;
const SEGMENTATIONS_LESION_EXCEPTION = /(^|\/)segmentations\/lesion(\/|$)/i;
// Files inside any subfolder of a tractseg* dir (per-bundle masks, endings, TOMs) are hidden.
const TRACTSEG_SUBDIR = /(^|\/)tractseg[^/]*\/[^/]+\//i;
export const isExcludedPath = (p: string) =>
  EXCLUDED_FILE_DIRS.test(p) || TRACTSEG_SUBDIR.test(p) ||
  (SEGMENTATIONS_DIR.test(p) && !SEGMENTATIONS_LESION_EXCEPTION.test(p));

// Files-list-only hiding (NOT part of isExcludedPath: flattenNiftiFiles also resolves labels of loaded layers).
// eddy / dwiref intermediates anywhere; reconstruction-output dseg parcellations (served by /parcellation-atlases).
const NOISE_BASENAME = /eddy|dwiref/i;
const PROCESSED_STEP = /(^|\/)processed\/([^/]+)\//i;
const KEEP_DSEG_STEP = /^(preprocessing|segmentations|skullstrip|lesion.*)$/i;
export const isHiddenFromFiles = (p: string): boolean => {
  const base = p.split('/').pop() ?? p;
  if (NOISE_BASENAME.test(base)) return true;
  if (/dseg/i.test(base)) {
    const m = PROCESSED_STEP.exec(p);
    if (m && !KEEP_DSEG_STEP.test(m[2])) return true;
  }
  return false;
};

/** Directory part of a subject-relative path ('' when there is none); shown as the row's second line. */
export const pathDir = (p: string): string => { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : ''; };

export const flattenNiftiFiles = (node: TreeNode | null, acc: { path: string; name: string }[] = []): { path: string; name: string }[] => {
  if (!node) return acc;
  if (node.type === 'file') {
    const lower = node.name.toLowerCase();
    if ((lower.endsWith('.nii') || lower.endsWith('.nii.gz') || lower.endsWith('.mgz')) &&
        !lower.endsWith('.tck') && !lower.endsWith('.trk') &&
        !isExcludedPath(node.path)) {
      if (!acc.some(f => f.path === node.path)) acc.push({ path: node.path, name: node.display || cleanLayerDisplayName(node.name) });
    }
  }
  (node.children || []).forEach(c => flattenNiftiFiles(c, acc));
  return acc;
};

/** Prefer the ACPC derivative, with tree order as the fallback for legacy files. */
export function findPreferredAcpcFile(
  node: TreeNode,
  matches: (name: string, path: string) => boolean,
): string | null {
  let fallback: string | null = null;
  function visit(current: TreeNode): string | null {
    if (current.type === 'file') {
      const name = current.name.toLowerCase();
      if (!matches(name, current.path)) return null;
      if (name.includes('_space-acpc_')) return current.path;
      fallback ??= current.path;
    }
    for (const child of current.children ?? []) {
      const acpcPath = visit(child);
      if (acpcPath) return acpcPath;
    }
    return null;
  }
  return visit(node) ?? fallback;
}
