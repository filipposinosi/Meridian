// Baseline tract colors: consistent per-bundle defaults (user can still recolor via picker).
// CST / PYT → directional (RGB by local orientation); FAT → Cerulean, AF → Crimson,
// IFOF → Olive, OR_ML → Amber. Others fall back to hashed random.
export const TRACT_BASELINE_COLOR_MAP: Record<string, [number, number, number, number]> = {
  fat: [0, 118, 178, 255],      // Cerulean
  af: [200, 30, 45, 255],       // Crimson
  ifof: [108, 146, 0, 255],     // Olive
  or_ml: [176, 128, 0, 255],    // Amber
};
export const TRACT_DIRECTIONAL_BUNDLES = new Set<string>(['cst']);

// Minimal layer display name: strip extension, BIDS sub-/ses-/space- entities and the
// ACPC token, and the generic desc-preproc entity. Other desc values are kept (only the
// "desc-" key is dropped), so desc-skullstripped / _skull_stripped / desc-brain survive.
// Then replace separators (_ - – —) with spaces. "scalar" is stripped so
// scalar_fa / scalar_dec etc show as "fa", "dec".
// Tokens are matched only at a start/separator boundary (_ or whitespace) so that
// substrings of other words are never removed.
export const cleanLayerDisplayName = (filename: string): string => {
  let stem = filename.replace(/\.(nii\.gz|nii|mgz|mif)$/i, '');
  stem = stem.replace(/(^|[_\s])(sub|ses|space)-[^_\s]+/gi, '$1');
  stem = stem.replace(/(^|[_\s])ACPC(?=[_\s]|$)/gi, '$1');
  stem = stem.replace(/(^|[_\s])desc-preproc(?=[_\s]|$)/gi, '$1');
  stem = stem.replace(/(^|[_\s])desc-(?=[^_\s])/gi, '$1');
  stem = stem.replace(/[_–—-]/g, ' ');
  stem = stem.replace(/\bscalar\b/gi, ' ');
  stem = stem.replace(/\s+/g, ' ').trim();
  if (stem) return stem;
  const fallback = filename.replace(/\.(nii\.gz|nii|mgz|mif)$/i, '').replace(/[_–—-]/g, ' ').replace(/\bscalar\b/gi, ' ').replace(/\s+/g, ' ').trim();
  return fallback || filename.replace(/\.(nii\.gz|nii|mgz|mif)$/i, '');
};

// ── Tract stem grouping ──────────────────────────────────────────────────
// Tracts like IFOF_R, IFOF_right, IFOF_R_filtered, IFOF_R_edited,
// IFOF_R_edited_filtered share the same bundle + laterality and should
// display as one “main” tract with the rest as versions (arrow indicator).
// Laterality synonyms: R ↔ right, L ↔ left (case-insensitive). Any suffix
// after the laterality token (e.g. _edited, _copy) is treated as a version
// and ignored for grouping. The version suffix _filtered is stripped for
// grouping but retained for display / main-selection ordering.
export const TRACT_FILTERED_RE = /_filtered$/i;

export const stripTractFilteredSuffix = (name: string): { stripped: string; wasFiltered: boolean } => {
  let stripped = name;
  let wasFiltered = false;
  while (TRACT_FILTERED_RE.test(stripped)) {
    stripped = stripped.replace(TRACT_FILTERED_RE, '');
    wasFiltered = true;
  }
  return { stripped, wasFiltered };
};

export const isTractFilteredName = (rawName: string): boolean => {
  const base = rawName.replace(/\.(tck|trk)$/i, '');
  return TRACT_FILTERED_RE.test(base);
};

// Known version suffixes that indicate a derived copy rather than a distinct
// anatomical bundle. Used to decide whether a longer tract name is a version
// of a shorter one when no laterality is involved (e.g. CC_1_edited → CC_1).
export const TRACT_VERSION_TOKENS = new Set<string>([
  'filtered', 'edited', 'edit', 'copy', 'duplicate', 'duplicated', 'backup',
  'temp', 'tmp', 'old', 'new', 'final', 'clean', 'merged', 'combined',
  'rev', 'revised', 'version', 'v1', 'v2', 'v3', 'v4', 'v5',
]);

export const isVersionToken = (token: string): boolean => {
  const lower = token.toLowerCase();
  if (TRACT_VERSION_TOKENS.has(lower)) return true;
  if (/^v\d+$/i.test(lower)) return true;
  return false;
};

/** PYT (pyramidal tract, BundleSeg) and CST (corticospinal tract, TractSeg)
 * are the same anatomy from different pipelines — treat as one stem.
 * Only exception; keep as explicit alias (lowercased). */
export const applyPytCstAlias = (keyLower: string): string => {
  if (keyLower === 'pyt' || keyLower.startsWith('pyt_') || keyLower.startsWith('pyt-')) {
    return 'cst' + keyLower.slice(3);
  }
  if (keyLower === 'pyt_l' || keyLower === 'pyt_r') return keyLower.replace(/^pyt/, 'cst');
  return keyLower;
};

/** Whether the raw tract name contains a laterality token (L/R/left/right). */
export const hasLateralityToken = (rawName: string): boolean => {
  const baseNoExt = rawName.replace(/\.(tck|trk)$/i, '').trim();
  const { stripped } = stripTractFilteredSuffix(baseNoExt);
  const normalized = stripped.replace(/\s+/g, '_');
  const parts = normalized.split(/[_-]+/).filter(p => p.length > 0);
  return parts.some(p => {
    const lower = p.toLowerCase();
    return lower === 'l' || lower === 'r' || lower === 'left' || lower === 'right';
  });
};

/** Canonical stem key for grouping: bundle + normalized laterality, lowercased.
 * Any tokens after the laterality token are ignored (treated as versions).
 * PYT ↔ CST are aliased to the same canonical stem. */
export const getTractStemKey = (rawName: string): string => {
  const baseNoExt = rawName.replace(/\.(tck|trk)$/i, '').trim();
  const { stripped } = stripTractFilteredSuffix(baseNoExt);
  const normalized = stripped.replace(/\s+/g, '_');
  const parts = normalized.split(/[_-]+/).filter(p => p.length > 0);
  // Find first laterality token — anything after it is a version suffix
  let lateralityIdx = -1;
  let canon: string | null = null;
  for (let i = 0; i < parts.length; i++) {
    const lower = parts[i].toLowerCase();
    if (lower === 'l' || lower === 'left') { lateralityIdx = i; canon = 'L'; break; }
    if (lower === 'r' || lower === 'right') { lateralityIdx = i; canon = 'R'; break; }
  }
  if (lateralityIdx !== -1 && canon) {
    const bundleParts = parts.slice(0, lateralityIdx);
    let bundle = bundleParts.join('_').toLowerCase();
    // PYT ↔ CST alias on the bundle
    if (bundle === 'pyt') bundle = 'cst';
    else if (bundle.startsWith('pyt_') || bundle.startsWith('pyt-')) bundle = 'cst' + bundle.slice(3);
    if (bundle) return `${bundle}_${canon.toLowerCase()}`;
    return canon.toLowerCase();
  }
  const lower = normalized.toLowerCase();
  return applyPytCstAlias(lower);
};

export const compareTractEntriesForGrouping = (
  a: { name: string; path: string },
  b: { name: string; path: string },
): number => {
  const aBase = a.name.replace(/\.(tck|trk)$/i, '');
  const bBase = b.name.replace(/\.(tck|trk)$/i, '');
  const aF = isTractFilteredName(aBase);
  const bF = isTractFilteredName(bBase);
  if (aF !== bF) return aF ? 1 : -1;
  if (aBase.length !== bBase.length) return aBase.length - bBase.length;
  return aBase.localeCompare(bBase);
};

export type TractGroup = { key: string; tracts: { name: string; path: string }[] };

export const groupTractEntries = (entries: { name: string; path: string }[]): TractGroup[] => {
  // First pass: initial stem keys (laterality suffix already stripped)
  const initialKeys = entries.map(ent => {
    const base = ent.name.replace(/\.(tck|trk)$/i, '');
    return getTractStemKey(base);
  });
  const initialKeySet = new Set<string>(initialKeys);

  // For non-laterality tracts, a longer name that is exactly a known tract
  // plus version suffixes (e.g. CC_1_edited → CC_1) should be grouped under
  // the shorter tract. Only consider parents that actually exist as a tract.
  const getFinalKey = (rawName: string, initialKey: string): string => {
    // Laterality tracts already have suffix-after-laterality stripped, so no
    // further prefix merging is needed.
    if (hasLateralityToken(rawName)) return initialKey;
    // Find the longest existing key that is a proper prefix of initialKey
    // and where the remaining suffix consists solely of version tokens.
    let bestParent: string | null = null;
    for (const candidate of initialKeySet) {
      if (candidate === initialKey) continue;
      if (!initialKey.startsWith(candidate + '_') && !initialKey.startsWith(candidate + '-')) continue;
      const suffix = initialKey.slice(candidate.length + 1); // after separator
      const suffixTokens = suffix.split(/[_-]+/).filter(t => t.length > 0);
      if (suffixTokens.length === 0) continue;
      if (!suffixTokens.every(isVersionToken)) continue;
      if (!bestParent || candidate.length > bestParent.length) bestParent = candidate;
    }
    return bestParent ?? initialKey;
  };

  const map = new Map<string, { name: string; path: string }[]>();
  entries.forEach((ent, idx) => {
    const base = ent.name.replace(/\.(tck|trk)$/i, '');
    const initialKey = initialKeys[idx];
    const finalKey = getFinalKey(base, initialKey);
    const list = map.get(finalKey);
    if (list) list.push(ent);
    else map.set(finalKey, [ent]);
  });
  const groups: TractGroup[] = [];
  map.forEach((list, key) => {
    list.sort(compareTractEntriesForGrouping);
    groups.push({ key, tracts: list });
  });
  groups.sort((a, b) => {
    const aMain = a.tracts[0]?.name.replace(/\.(tck|trk)$/i, '') ?? '';
    const bMain = b.tracts[0]?.name.replace(/\.(tck|trk)$/i, '') ?? '';
    return aMain.localeCompare(bMain);
  });
  return groups;
};

// Baseline tract style: extract normalized bundle name for consistent coloring.
// Handles laterality (_L/_R, _left/_right), _filtered suffix and version tokens,
// and the PYT ↔ CST alias. Returns e.g. "cst", "fat", "af", "ifof", "or_ml".
export const getTractBaselineBundle = (tractPath: string): string => {
  const raw = (tractPath.split('/').pop() || tractPath).replace(/\.(tck|trk)$/i, '').trim();
  const { stripped } = stripTractFilteredSuffix(raw);
  const normalized = stripped.replace(/\s+/g, '_');
  const parts = normalized.split(/[_-]+/).filter(p => p.length > 0);
  let lateralityIdx = -1;
  for (let i = 0; i < parts.length; i++) {
    const lower = parts[i].toLowerCase();
    if (lower === 'l' || lower === 'left' || lower === 'r' || lower === 'right') { lateralityIdx = i; break; }
  }
  let bundleParts: string[];
  if (lateralityIdx !== -1) {
    bundleParts = parts.slice(0, lateralityIdx);
  } else {
    const tmp = [...parts];
    while (tmp.length > 0 && isVersionToken(tmp[tmp.length - 1])) tmp.pop();
    bundleParts = tmp;
  }
  let bundle = bundleParts.join('_').toLowerCase();
  if (bundle === 'pyt' || bundle.startsWith('pyt_') || bundle.startsWith('pyt-')) bundle = 'cst' + bundle.slice(3);
  if (bundle === 'pyt') bundle = 'cst';
  return bundle;
};

export const isBaselineDirectional = (tractPath: string): boolean => {
  const bundle = getTractBaselineBundle(tractPath);
  return TRACT_DIRECTIONAL_BUNDLES.has(bundle);
};

export const getBaselineTractColor = (tractPath: string): [number, number, number, number] | null => {
  const bundle = getTractBaselineBundle(tractPath);
  return TRACT_BASELINE_COLOR_MAP[bundle] ?? null;
};

// ROI groups are sidebar-only "tracts" backed by ROI masks on disk
// (segmentations/roi/<base>) — they have no streamline file to load.
export const isVirtualTractPath = (p: string) => p.startsWith('generated/roi_groups/');

/** Convert typed/pasted whitespace and path-unsafe characters to underscores immediately on input. */
export const sanitizeInputSpaces = (raw: string): string =>
  raw.replace(/\s+/g, '_').replace(/[<>:"/\\|?*]/g, '_');

/** Canonical disk/UI entity name (mirrors backend `sanitize_name`: no whitespaces, collapsed underscores). */
export const sanitizeEntityName = (raw: string): string =>
  raw
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
