// Hover/select focus: the focused item keeps its colour, everything else fades.
// Fading rides on state the viewer already has (label LUT alpha, tract colour);
// nothing here owns the hidden-label sets, so a hidden label stays hidden.

/** Blend factor toward the background: 0.8 on light backgrounds, 0.6 on dark ones (an 80% blend vanishes there). */
export const fadeFactor = (back: ArrayLike<number>): number =>
  (0.2126 * back[0] + 0.7152 * back[1] + 0.0722 * back[2]) < 0.5 ? 0.6 : 0.8;

export type LabelFocus = { path: string; id: number; name: string };

/** Blend an RGB(A) 0..255 colour toward the viewer background (`back`, NiiVue's 0..1 backColor). */
export const fadeRgb = (rgb: ArrayLike<number>, back: ArrayLike<number>): [number, number, number] => {
  const k = fadeFactor(back);
  return [0, 1, 2].map(i => Math.round(rgb[i] + (back[i] * 255 - rgb[i]) * k)) as [number, number, number];
};

/**
 * Colour a label is drawn with: faded toward the background when another label is
 * focused. NiiVue 0.69 treats LUT alpha as on/off for labels (38/255 renders solid,
 * and cine ignores it), so alpha cannot fade; colour can. Alpha is never touched, so
 * a hidden label (alpha 0 / left out of the map) stays hidden. Applies to 2D and 3D
 * alike, as both read the same LUT.
 */
export const focusRgb = (
  focus: LabelFocus | null, path: string, id: number, rgb: [number, number, number], back: ArrayLike<number>,
): [number, number, number] => (focus && focus.path === path && focus.id !== id ? fadeRgb(rgb, back) : rgb);

/** A fibre mesh's colour state; NiiVue 0.69 draws fibres with a global alpha, so opacity cannot fade them. */
export type FiberLook = { fiberColor: string; rgba255: Uint8Array };
type Fiber = { fiberColor?: string; rgba255?: ArrayLike<number> };
export type SavedLooks = Map<string, FiberLook>;
/**
 * Single source of truth for tract display colour: raw colour, then a ghost dim
 * (per-tract display mode), then a focus dim (every tract but `keep`). Each dim
 * blends toward the viewer background (`fadeFactor`; `back` is NiiVue's 0..1
 * backColor). Everything previously dimmed is first restored to its exact raw
 * state, then recomputed from raw, so ghost, focus and theme never fight and
 * clearing both restores exactly. Idempotent: paints only meshes whose look changes; gone tracts are dropped from the store.
 */
export function applyTractFocus<M extends Fiber>(
  meshes: Record<string, M | undefined>,
  keep: string | null,
  saved: SavedLooks,
  back: ArrayLike<number>,
  paint: (mesh: M, look: FiberLook) => void,
  ghost: ReadonlySet<string> = new Set(),
): void {
  for (const path of [...saved.keys()]) if (!meshes[path]) saved.delete(path);
  for (const [path, mesh] of Object.entries(meshes)) {
    if (!mesh) continue;
    // Raw look: what was saved before dimming, else what the mesh shows now (a recolour drops its entry).
    const raw = saved.get(path) ?? { fiberColor: mesh.fiberColor ?? 'fixed', rgba255: Uint8Array.from(mesh.rgba255 ?? [255, 255, 255, 255]) };
    const dims = (ghost.has(path) ? 1 : 0) + (keep !== null && path !== keep ? 1 : 0);
    let target = raw;
    if (dims) {
      const rgba = Uint8Array.from(raw.rgba255);
      for (let i = 0; i < dims; i++) rgba.set(fadeRgb(rgba, back));
      target = { fiberColor: 'fixed', rgba255: rgba };
      saved.set(path, raw);
    } else saved.delete(path);
    const cur = mesh.rgba255;
    if (mesh.fiberColor !== target.fiberColor || !cur || cur.length !== target.rgba255.length || target.rgba255.some((v, k) => v !== cur[k])) paint(mesh, target);
  }
}

const TEXT_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Escape clears focus unless a text field has focus or a popover is open. */
export function bindEscapeClear(
  doc: Document,
  opts: { isActive: () => boolean; popoverOpen: () => boolean; clear: () => void },
): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !opts.isActive() || opts.popoverOpen()) return;
    if ((e.target as Element | null)?.closest?.(TEXT_TARGET)) return;
    opts.clear();
  };
  doc.addEventListener('keydown', onKey);
  return () => doc.removeEventListener('keydown', onKey);
}

/**
 * Primary-button click without drag on the canvas. `onClick(x, y)` gets CSS
 * pixels relative to the canvas; `onEmptyDoubleClick` fires on dblclick and
 * decides itself whether the spot is empty.
 */
export function bindCanvasFocusClicks(
  canvas: HTMLElement,
  opts: {
    toolActive: () => boolean;
    onClick: (x: number, y: number) => void;
    onDoubleClick: (x: number, y: number) => void;
  },
): () => void {
  let down: { x: number; y: number } | null = null;
  const rel = (e: MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  const onDown = (e: MouseEvent) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; };
  const onUp = (e: MouseEvent) => {
    const d = down;
    down = null;
    if (!d || e.button !== 0 || opts.toolActive()) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
    opts.onClick(...rel(e));
  };
  const onDbl = (e: MouseEvent) => { if (!opts.toolActive()) opts.onDoubleClick(...rel(e)); };
  canvas.addEventListener('mousedown', onDown);
  canvas.addEventListener('mouseup', onUp);
  canvas.addEventListener('dblclick', onDbl);
  return () => {
    canvas.removeEventListener('mousedown', onDown);
    canvas.removeEventListener('mouseup', onUp);
    canvas.removeEventListener('dblclick', onDbl);
  };
}
