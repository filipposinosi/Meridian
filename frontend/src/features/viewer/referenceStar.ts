import type { LiveRegistrationOptions } from './liveRegistrationController';

/**
 * Registration options for a layer, given the starred reference volume.
 * The default reference (the main anatomical volume) maps to `referencePath: null` so the backend
 * keeps using its own default. A non-default reference is passed by source path (the backend registers
 * against that RAW file), so the reference's DISPLAY matrix R (raw source world -> displayed world, from
 * `controller.getDisplayMatrix`) is returned and the controller composes `R @ matrix`. R already folds in
 * the reference's own reference chain and cached (fast-path) placement.
 */
export function referenceOptionsFor(
  layerPath: string,
  referencePath: string | null,
  defaultReference: string | null,
  displayMatrixOf: (path: string) => number[] | null | undefined,
): Pick<LiveRegistrationOptions, 'referencePath' | 'referenceMatrix'> {
  if (!referencePath || referencePath === defaultReference || referencePath === layerPath) {
    return { referencePath: null, referenceMatrix: null };
  }
  const m = displayMatrixOf(referencePath);
  return { referencePath, referenceMatrix: m && m.length === 16 ? m : null };
}

/** Starred layer if it is still on the rail, else the default. */
export function effectiveReference(starred: string | null, layerPaths: string[], defaultReference: string | null): string | null {
  return starred && layerPaths.includes(starred) ? starred : defaultReference;
}
