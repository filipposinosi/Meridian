// 2D screen-space hit testing for tract editing.
//
// In screen-space mode the user drags a primitive directly on the overlay
// canvas. Streamline points are projected to canvas pixels via the
// recomputed Niivue 3D MVP (see projection.ts), then each consecutive
// 2D segment is tested against the primitive. This mirrors DSI Studio's
// 3D-window selection behaviour (selection follows what you see, not the
// underlying 3D geometry).

export interface ScreenRect {
  x0: number; y0: number; x1: number; y1: number;
}

export interface ScreenLine {
  x0: number; y0: number; x1: number; y1: number;
  radius: number; // pixels
}

export function normalizeRect(r: ScreenRect): ScreenRect {
  return {
    x0: Math.min(r.x0, r.x1),
    y0: Math.min(r.y0, r.y1),
    x1: Math.max(r.x0, r.x1),
    y1: Math.max(r.y0, r.y1),
  };
}

// ---------------------------------------------------------------------------
// 2D segment vs axis-aligned rectangle (Liang–Barsky clipping)
// ---------------------------------------------------------------------------
export function segmentIntersectsRect(
  ax: number, ay: number, bx: number, by: number, r: ScreenRect,
): boolean {
  const R = normalizeRect(r);
  // Trivial accept: either endpoint inside.
  if (ax >= R.x0 && ax <= R.x1 && ay >= R.y0 && ay <= R.y1) return true;
  if (bx >= R.x0 && bx <= R.x1 && by >= R.y0 && by <= R.y1) return true;
  // Liang–Barsky parametric clip
  const dx = bx - ax, dy = by - ay;
  const p = [-dx, dx, -dy, dy];
  const q = [ax - R.x0, R.x1 - ax, ay - R.y0, R.y1 - ay];
  let u1 = 0, u2 = 1;
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > u1) u1 = t; }
      else          { if (t < u2) u2 = t; }
      if (u1 > u2) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// 2D segment vs capsule (segment with radius)
// ---------------------------------------------------------------------------
function segSegDist2D(
  p1x: number, p1y: number, q1x: number, q1y: number,
  p2x: number, p2y: number, q2x: number, q2y: number,
): number {
  const d1x = q1x - p1x, d1y = q1y - p1y;
  const d2x = q2x - p2x, d2y = q2y - p2y;
  const rx = p1x - p2x, ry = p1y - p2y;
  const a = d1x*d1x + d1y*d1y;
  const e = d2x*d2x + d2y*d2y;
  const f = d2x*rx + d2y*ry;
  let s = 0, t = 0;
  const EPS = 1e-12;
  if (a <= EPS && e <= EPS) return Math.hypot(rx, ry);
  if (a <= EPS) {
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x*rx + d1y*ry;
    if (e <= EPS) {
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x*d2x + d1y*d2y;
      const denom = a*e - b*b;
      if (denom !== 0) s = Math.min(1, Math.max(0, (b*f - c*e) / denom));
      t = (b*s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); }
      else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }
  const cx = p1x + d1x*s - (p2x + d2x*t);
  const cy = p1y + d1y*s - (p2y + d2y*t);
  return Math.hypot(cx, cy);
}

export function segmentIntersectsCapsule2D(
  ax: number, ay: number, bx: number, by: number, line: ScreenLine,
): boolean {
  return segSegDist2D(ax, ay, bx, by, line.x0, line.y0, line.x1, line.y1) <= line.radius;
}
