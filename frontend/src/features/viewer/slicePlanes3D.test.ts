import { describe, expect, it } from 'vitest';
import { SLICE_PLANE_COLORS, SLICE_PLANE_CSS_VARS, computeSlicePlanes } from './slicePlanes3D';

// Orthographic: x,y in [-10,10] -> ndc [-1,1]; z ignored. Column-major.
const ortho = new Float64Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1]);
const ltwh = [100, 50, 200, 200] as const;
const min = [-10, -10, -10] as const, max = [10, 10, 10] as const;

describe('computeSlicePlanes', () => {
  it('axial plane is the full bbox rectangle in the pane (y flipped, top-down)', () => {
    const r = computeSlicePlanes(ortho, ltwh, [0, 0, 0], min, max);
    const ax = r.planes.find(p => p.axis === 'axial')!;
    expect(ax.visible).toBe(true);
    [[100, 250], [300, 250], [300, 50], [100, 50]].forEach(([x, y], i) => {
      expect(ax.polygon[i][0]).toBeCloseTo(x, 3);
      expect(ax.polygon[i][1]).toBeCloseTo(y, 3);
    });
  });
  it('crosshair point maps to pane coords', () => {
    const r = computeSlicePlanes(ortho, ltwh, [5, -5, 0], min, max);
    expect(r.point.visible).toBe(true);
    expect(r.point.x).toBeCloseTo(250, 3);
    expect(r.point.y).toBeCloseTo(200, 3);
  });
  it('coronal and sagittal edge-on planes collapse to lines through the crosshair', () => {
    const r = computeSlicePlanes(ortho, ltwh, [0, 5, 0], min, max);
    const cor = r.planes.find(p => p.axis === 'coronal')!;
    expect(cor.polygon.every(p => Math.abs(p[1] - 100) < 1e-3)).toBe(true);
    const sag = r.planes.find(p => p.axis === 'sagittal')!;
    expect(sag.polygon.every(p => Math.abs(p[0] - 200) < 1e-3)).toBe(true);
  });
  it('clips vertices behind the eye (w <= 0) and skips fully hidden planes', () => {
    // w = 1 + z/10: negative for z < -10... use w = z/10 so z in [-10,10] straddles 0.
    const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
    m[11] = 0.1; // w = 0.1 * z
    const r = computeSlicePlanes(m, [0, 0, 100, 100], [0, 0, 5], min, max);
    const cor = r.planes.find(p => p.axis === 'coronal')!;
    expect(cor.visible).toBe(true);
    expect(cor.polygon.length).toBe(4); // z in (0,10] half kept
    expect(r.planes.find(p => p.axis === 'axial')!.visible).toBe(true);
    const behind = computeSlicePlanes(m, [0, 0, 100, 100], [0, 0, -5], [-10, -10, -10], [10, 10, -1]);
    expect(behind.planes.find(p => p.axis === 'axial')!.visible).toBe(false);
    expect(behind.point.visible).toBe(false);
  });
});

describe('plane colours', () => {
  it('are three distinct palette hexes, one per axis', () => {
    const vals = Object.values(SLICE_PLANE_COLORS);
    expect(new Set(vals).size).toBe(3);
    vals.forEach(v => expect(v).toMatch(/^#[0-9a-f]{6}$/));
    expect(Object.keys(SLICE_PLANE_COLORS).sort()).toEqual(Object.keys(SLICE_PLANE_CSS_VARS).sort());
  });
});
