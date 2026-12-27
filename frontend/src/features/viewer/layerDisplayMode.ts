// Per-layer display mode: solid, ghost (dimmed) or hidden. Hidden is the viewer's
// existing hide path (unloaded file, hiddenTracts); only ghost needs its own state.

export type DisplayMode = 'solid' | 'ghost' | 'hidden';

/** Ghost opacity as a fraction of the opacity the user chose for the layer. */
export const GHOST_FACTOR = 0.3;

const ORDER: DisplayMode[] = ['solid', 'ghost', 'hidden'];

/** solid -> ghost -> hidden -> solid. */
export const nextMode = (m: DisplayMode): DisplayMode => ORDER[(ORDER.indexOf(m) + 1) % ORDER.length];

export const modeOf = (hidden: boolean, ghost: boolean): DisplayMode => (hidden ? 'hidden' : ghost ? 'ghost' : 'solid');

/** Opacity to draw a volume or surface mesh at; `user` is the slider value and is never overwritten. */
export const effectiveOpacity = (user: number, ghost: boolean): number => (ghost ? user * GHOST_FACTOR : user);

/** Drops ghost entries whose layer is no longer loaded or selected; returns the same set when nothing changes. */
export const pruneGhost = (ghost: ReadonlySet<string>, live: Iterable<string>): ReadonlySet<string> => {
  const keep = new Set(live);
  const next = new Set([...ghost].filter(p => keep.has(p)));
  return next.size === ghost.size ? ghost : next;
};
