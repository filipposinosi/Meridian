// Pure geometry for the 3D "slice planes" overlay: the axial / coronal / sagittal levels drawn as
// rectangles through the volume's bounding box at the crosshair, projected into the 3D pane.
//
// Convention (verified in NiiVue 0.69 calculateMvpMatrix): `mvp` is column-major (gl-matrix), maps
// WORLD MM straight to clip space (the model matrix already subtracts the pivot), and ltwh is the
// pane rect [left, top, width, height] in canvas pixels, top-down (screenSlices.leftTopWidthHeight).

/**
 * Plane colours: the one place they are defined (also exposed as CSS custom properties) and shared
 * by the 3D planes and the 2D crosshair lines. A cool blue / green / purple family with matching
 * lightness and chroma, readable on grey MRI and on light and dark backgrounds.
 */
export const SLICE_PLANE_COLORS = {
  axial: '#3b82f6',
  coronal: '#22c55e',
  sagittal: '#a855f7',
} as const;
export type SlicePlaneAxis = keyof typeof SLICE_PLANE_COLORS;
export const SLICE_PLANE_CSS_VARS: Record<SlicePlaneAxis, string> = {
  axial: '--slice-plane-axial',
  coronal: '--slice-plane-coronal',
  sagittal: '--slice-plane-sagittal',
};

export type V3 = readonly [number, number, number];
export type Ltwh = readonly [number, number, number, number];

export interface ProjectedPlane {
  axis: SlicePlaneAxis;
  /** Pane polygon vertices in canvas pixels (empty when not visible). */
  polygon: Array<[number, number]>;
  visible: boolean;
}
export interface SlicePlanes3D {
  planes: ProjectedPlane[];
  point: { x: number; y: number; visible: boolean };
}

const W_EPS = 1e-6;

type Clip = [number, number, number, number];

function toClip(m: ArrayLike<number>, p: V3): Clip {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

/** Sutherland-Hodgman against the near half-space w > W_EPS (vertices behind the eye are dropped). */
function clipNear(poly: Clip[]): Clip[] {
  const out: Clip[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ain = a[3] > W_EPS, bin = b[3] > W_EPS;
    if (ain) out.push(a);
    if (ain !== bin) {
      const t = (W_EPS - a[3]) / (b[3] - a[3]);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, W_EPS]);
    }
  }
  return out;
}

function toPixel(c: Clip, ltwh: Ltwh): [number, number] {
  const nx = c[0] / c[3], ny = c[1] / c[3];
  return [ltwh[0] + (nx + 1) * 0.5 * ltwh[2], ltwh[1] + (1 - ny) * 0.5 * ltwh[3]];
}

export function computeSlicePlanes(
  mvp: ArrayLike<number>, ltwh: Ltwh, crosshair: V3, min: V3, max: V3,
): SlicePlanes3D {
  const [cx, cy, cz] = crosshair;
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const quads: Record<SlicePlaneAxis, V3[]> = {
    axial: [[x0, y0, cz], [x1, y0, cz], [x1, y1, cz], [x0, y1, cz]],
    coronal: [[x0, cy, z0], [x1, cy, z0], [x1, cy, z1], [x0, cy, z1]],
    sagittal: [[cx, y0, z0], [cx, y1, z0], [cx, y1, z1], [cx, y0, z1]],
  };
  const planes = (Object.keys(quads) as SlicePlaneAxis[]).map((axis): ProjectedPlane => {
    const clipped = clipNear(quads[axis].map(p => toClip(mvp, p)));
    if (clipped.length < 3) return { axis, polygon: [], visible: false };
    return { axis, polygon: clipped.map(c => toPixel(c, ltwh)), visible: true };
  });
  const c = toClip(mvp, crosshair);
  const visible = c[3] > W_EPS;
  const [x, y] = visible ? toPixel(c, ltwh) : [0, 0];
  return { planes, point: { x, y, visible } };
}

/** Per-axis 2D crosshair segments for one NiiVue 2D tile, in canvas pixels. */
export interface TileCrossLine { axis: SlicePlaneAxis; x0: number; y0: number; x1: number; y1: number }

// Which plane each tile's in-plane axes show: [mm index for screen x, mm index for screen y,
// plane drawn as the vertical line (constant x), plane drawn as the horizontal line (constant y)].
const TILE_AXES: Record<number, [number, number, SlicePlaneAxis, SlicePlaneAxis]> = {
  0: [0, 1, 'sagittal', 'coronal'], // axial tile: x = R/L, y = A/P
  1: [0, 2, 'sagittal', 'axial'], // coronal tile: x = R/L, y = S/I
  2: [1, 2, 'coronal', 'axial'], // sagittal tile: x = A/P, y = S/I
};

/**
 * The two crosshair lines of a 2D tile, each coloured by the plane it is. Uses NiiVue 0.69's own
 * tile mapping (drawCrossLines mm2screen): leftTopMM + fovMM over leftTopWidthHeight, y flipped.
 */
export function tileCrossLines(
  tile: { axCorSag: number; leftTopWidthHeight: ArrayLike<number>; leftTopMM: ArrayLike<number>; fovMM: ArrayLike<number> },
  mm: V3,
): TileCrossLine[] {
  const ax = TILE_AXES[tile.axCorSag];
  const [l, t, w, h] = Array.from(tile.leftTopWidthHeight);
  if (!ax || !(w > 0) || !(h > 0) || !tile.fovMM[0] || !tile.fovMM[1]) return [];
  const x = l + ((mm[ax[0]] - tile.leftTopMM[0]) / tile.fovMM[0]) * w;
  const y = t + h - ((mm[ax[1]] - tile.leftTopMM[1]) / tile.fovMM[1]) * h;
  if (![x, y].every(Number.isFinite)) return [];
  return [
    { axis: ax[2], x0: x, y0: t, x1: x, y1: t + h },
    { axis: ax[3], x0: l, y0: y, x1: l + w, y1: y },
  ];
}
