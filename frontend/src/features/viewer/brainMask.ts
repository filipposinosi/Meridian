// Brain-mask discovery for tissue gating: picks the mask file for a layer from the subject's file list.
// Paths are subject-relative (forward or back slashes). The skull-stripped image (`*_desc-brain.nii.gz`)
// is never a mask.

const NII_GZ = /\.nii(\.gz)?$/;

const baseName = (p: string): string => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/**
 * Returns the brain mask for a layer, in priority order:
 * 1. `<layerStem>_desc-brainmask.nii.gz` (the layer's own mask)
 * 2. any `*_desc-brainmask.nii.gz`, preferring one with `T1w` in its name, else list order
 * 3. any `*desc-brain_mask.nii.gz`
 * 4. any `*.nii.gz` with `synthseg` (preferred) or `aseg` at a non-letter boundary
 * Tiers 2-4 only match a mask of the same session and the same space (`ses-` / `space-` entities equal, both absent
 * counts as equal), never one from a `dwi` folder: a post-op T1c never takes the pre-op mask, a native mask (no `space-`)
 * never gates an ACPC layer (QSIPrep's ACPC frame is a different world, so the mask lands shifted and cuts the brain), and
 * QSIPrep's diffusion-coverage `desc-brain_mask` (same name as the anatomical one) never gates a T1. Returns null when
 * none exists.
 */
const entity = (name: string, key: string): string | null => name.match(new RegExp(`(?:^|_)${key}-([A-Za-z0-9]+)`))?.[1] ?? null;

export function findBrainMask(layerPath: string, subjectFiles: string[]): string | null {
  const layerName = baseName(layerPath);
  const stem = layerName.replace(NII_GZ, '');
  const layerSes = entity(layerName, 'ses'), layerSpace = entity(layerName, 'space');
  const own = `${stem}_desc-brainmask.nii.gz`;
  const fromDwi = (p: string) => /(^|[\\/])dwi[\\/]/.test(p);
  const names = subjectFiles.filter(f => !fromDwi(f)).map(f => ({ path: f, name: baseName(f) }));
  const exact = names.find(f => f.name === own)?.path;
  if (exact) return exact;

  const compatible = (name: string) => {
    if (entity(name, 'ses') !== layerSes) return false;
    return entity(name, 'space') === layerSpace;
  };
  const first = (matches: (name: string) => boolean) => names.find(f => compatible(f.name) && matches(f.name))?.path ?? null;

  const maskSuffix = (name: string) => name.endsWith('_desc-brainmask.nii.gz');
  const t1Mask = first(name => maskSuffix(name) && name.includes('T1w'));
  const anyMask = t1Mask ?? first(maskSuffix);
  if (anyMask) return anyMask;

  const brainMask = first(name => name.endsWith('desc-brain_mask.nii.gz'));
  if (brainMask) return brainMask;

  const isNiiGz = (name: string) => name.endsWith('.nii.gz');
  return first(name => isNiiGz(name) && /(^|[^a-z])synthseg/i.test(name))
    ?? first(name => isNiiGz(name) && /(^|[^a-z])aseg/i.test(name));
}
