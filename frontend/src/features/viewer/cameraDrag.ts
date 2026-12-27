// NiiVue 0.69 drag-rotates with azimuth += dx, elevation += dy and never clamps elevation. Past +-90 deg
// the model is upside down and the same dx spins it the opposite way on screen. Flip the azimuth delta there.

/** -1 when the model is upside down (cos(elevation) < 0), else 1. Handles any elevation, including wrap-around. */
export function azimuthDragSign(elevationDeg: number): 1 | -1 {
  return Math.cos((elevationDeg * Math.PI) / 180) < -1e-9 ? -1 : 1;
}

/** Wrap a degree difference into [-180, 180). */
const shortestDelta = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

/** Make 3D drag rotation (mouse and touch both go through nv.mouseMove) follow the swipe regardless of flip. */
export function installTrackballAzimuth(nv: any): () => void {
  const orig = nv.mouseMove;
  if (typeof orig !== 'function') return () => {};
  nv.mouseMove = function (x: number, y: number) {
    const az0: number = nv.scene.renderAzimuth;
    const el0: number = nv.scene.renderElevation;
    orig.call(nv, x, y);
    if (azimuthDragSign(el0) === 1 || nv.scene.renderAzimuth === az0) return;
    const d = shortestDelta(nv.scene.renderAzimuth - az0);
    nv.setRenderAzimuthElevation((((az0 - d) % 360) + 360) % 360, nv.scene.renderElevation);
  };
  return () => { nv.mouseMove = orig; };
}
