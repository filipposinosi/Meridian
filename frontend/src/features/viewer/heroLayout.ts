/** Share of the canvas width the hero 3D view takes beside the single slice column. The one source:
 *  NiiVue's `heroImageFraction` and the `--hero-frac` CSS var (inspector placement) both read it. */
export const HERO_FRACTION = 0.7;

/** Hero layout on a landscape stage (3D left, axial/coronal/sagittal in one column right); the plain
 *  2x2 grid on a portrait stage (or when the user prefers the grid), where NiiVue would stack the hero above the slices instead. */
export const heroLayoutFor = (w: number, h: number, mode: 'hero' | 'grid' = 'hero') =>
  mode === 'grid' || h > w
    ? { multiplanarLayout: 2, heroImageFraction: 0, heroFrac: 1 }
    : { multiplanarLayout: 1, heroImageFraction: HERO_FRACTION, heroFrac: HERO_FRACTION };
