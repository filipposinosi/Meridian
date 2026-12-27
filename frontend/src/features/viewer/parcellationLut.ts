import { classifyVolume, type RGB } from './glassPlan';

export interface CompactLabelLutResult {
  cmap: {
    R: number[];
    G: number[];
    B: number[];
    A: number[];
    I: number[];
    labels: string[];
  };
  /** Original non-zero label ID -> compact integer voxel/LUT slot stored in vol.img. */
  slotOf: Map<number, number>;
  /** True/faded RGB for every label in `labels` keyed by the original label ID. */
  labelColors: Map<number, RGB>;
  visibleIds: number[];
}

export interface CompactLabelLutInput {
  labels: readonly number[];
  selected?: ReadonlySet<number>;
  getRgb: (id: number) => RGB;
  formatName: (id: number) => string;
  /** Maximum representable voxel code in the destination buffer (e.g. 255 for Uint8Array). */
  maxSlotValue?: number;
}

export interface LabelVolumeLike {
  img?: ArrayLike<number> & { [index: number]: number };
  hdr?: { scl_slope?: number; scl_inter?: number };
  colormapLabel?: {
    min?: number;
    max?: number;
    lut?: ArrayLike<number>;
    labels?: string[];
  } | null;
  colormapType?: number;
  trustCalMinMax?: boolean;
  setColormapLabel?: (cm: CompactLabelLutResult['cmap']) => void;
  __meridianLabelSlot?: ReadonlyMap<number, number>;
  __meridianLabelColors?: ReadonlyMap<number, RGB>;
  __meridianGlassClass?: unknown;
}

/**
 * Build a compact, non-negative (`min = 0`) NiiVue label colormap with empty guard slots.
 *
 * Why:
 * 1) NiiVue's `fragOrientShaderAtlas` (used when `intent_code === 1002`, e.g. `.mgz`)
 *    indexes `lut[voxelValue]` from 0 directly, so negative padding indices shift every label.
 * 2) NiiVue's `fragOrientShader` (`intent_code !== 1002`) samples the colormap texture with
 *    `GL_LINEAR` + `step(0.00001, alpha)`. Even tiny float32 texel coordinate drift on wide
 *    sparse ID ranges (0..2035+) blends an active neighbor into adjacent inactive labels and
 *    promotes them to 100% opaque. Putting empty `(0,0,0,0)` guard slots around `0` (slot `1`)
 *    and around every visible code (`2, 4, 6, ...` with odd guard slots) prevents any bleed.
 */
export function buildCompactLabelLut({
  labels,
  selected,
  getRgb,
  formatName,
  maxSlotValue = 32767,
}: CompactLabelLutInput): CompactLabelLutResult {
  const visibleIds = selected ? labels.filter(id => selected.has(id)) : [...labels];
  const labelColors = new Map<number, RGB>();
  for (const id of labels) labelColors.set(id, getRgb(id));

  const slotOf = new Map<number, number>();
  const R = [0, 0];
  const G = [0, 0];
  const B = [0, 0];
  const A = [0, 0];
  const I = [0, 1];
  const cmapLabels = ['background', ''];

  const pushEmpty = (slot: number) => {
    I.push(slot);
    R.push(0);
    G.push(0);
    B.push(0);
    A.push(0);
    cmapLabels.push('');
  };

  // Prefer stride-2 (empty guard before & after every active label). Fall back to
  // contiguous codes >= 2 only when the destination dtype cannot fit 2*N + 1 (e.g. >127 labels in uint8).
  const useStride2 = 2 * visibleIds.length + 1 <= maxSlotValue;
  const maxEntries = useStride2 ? visibleIds.length : Math.max(0, maxSlotValue - 1);
  const cappedVisible = visibleIds.slice(0, maxEntries);

  cappedVisible.forEach((id, idx) => {
    const rgb = labelColors.get(id) ?? getRgb(id);
    const slot = useStride2 ? 2 + 2 * idx : 2 + idx;
    slotOf.set(id, slot);
    I.push(slot);
    R.push(rgb[0]);
    G.push(rgb[1]);
    B.push(rgb[2]);
    A.push(255);
    cmapLabels.push(`${id} ${formatName(id)}`);
    if (useStride2) pushEmpty(slot + 1);
  });

  if (!useStride2 && cappedVisible.length > 0) {
    // Trailing zero guard prevents upper-edge clamping from reaching the last active bin cleanly.
    const lastSlot = 1 + cappedVisible.length;
    if (lastSlot + 1 <= maxSlotValue) pushEmpty(lastSlot + 1);
  }

  return {
    cmap: { R, G, B, A, I, labels: cmapLabels },
    slotOf,
    labelColors,
    visibleIds: cappedVisible,
  };
}

/**
 * Remap original integer voxel labels into compact LUT slot codes in-place.
 * Preserves the destination TypedArray instance so NiiVue `hdr.datatypeCode` and
 * `layerTextures.isLabelVolume` remain consistent.
 */
export function remapLabelVoxels(
  orig: ArrayLike<number>,
  dst: { [index: number]: number; length: number },
  slotOf: ReadonlyMap<number, number>,
): void {
  let maxKey = 0;
  let denseOk = true;
  for (const id of slotOf.keys()) {
    if (!Number.isInteger(id) || id < 0 || id > 65535) {
      denseOk = false;
      break;
    }
    if (id > maxKey) maxKey = id;
  }

  if (denseOk) {
    const table = new Uint16Array(maxKey + 1);
    for (const [id, slot] of slotOf) table[id] = slot;
    for (let i = 0; i < dst.length; i++) {
      const v = orig[i];
      dst[i] = v > 0 && v <= maxKey ? (table[v] ?? 0) : 0;
    }
    return;
  }

  for (let i = 0; i < dst.length; i++) {
    const v = orig[i];
    dst[i] = v === 0 ? 0 : (slotOf.get(v) ?? 0);
  }
}

/**
 * Cache original unremapped labels + voxels and apply a compact isolated label LUT to `vol`.
 * Always resets `colormapType = 0` so NiiVue honors `cal_min = -0.5` without shifting labels.
 */
export function applyCompactParcellationLut(
  vol: LabelVolumeLike,
  origImg: ArrayLike<number>,
  opts: CompactLabelLutInput,
): CompactLabelLutResult | null {
  if (!vol.img || origImg.length !== vol.img.length) return null;

  // Freeze original classification (`kind: 'labels'`) before mutating `vol.img`.
  classifyVolume(vol as any);

  const maxSlotValue = vol.img instanceof Uint8Array
    ? 255
    : vol.img instanceof Int16Array
      ? 32767
      : 65535;

  const built = buildCompactLabelLut({ ...opts, maxSlotValue });
  remapLabelVoxels(origImg, vol.img, built.slotOf);

  vol.__meridianLabelSlot = built.slotOf;
  vol.__meridianLabelColors = built.labelColors;
  vol.trustCalMinMax = false;
  vol.colormapType = 0;

  if (typeof vol.setColormapLabel === 'function') {
    vol.setColormapLabel(built.cmap);
  }
  vol.colormapType = 0;
  return built;
}
