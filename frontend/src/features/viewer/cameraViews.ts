// 3D camera presets, tweens and auto-rotate for the render view. Angles are NiiVue's
// azimuth/elevation in degrees; the camera is driven through the public setRenderAzimuthElevation.

export interface ViewAngles { azimuth: number; elevation: number }

/**
 * Standard views in NiiVue 0.69 convention. Checked on the render harness (synthetic case-a, whose
 * tumour sits at patient right, anterior and superior): az 90 shows anterior on screen-left, the usual
 * left lateral view; front and back are the anterior and posterior faces; top is superior with anterior
 * up; bottom is inferior with anterior up and patient right on screen-left (the radiological axial).
 */
export const VIEW_PRESETS = {
  left: { azimuth: 90, elevation: 0 },
  right: { azimuth: 270, elevation: 0 },
  front: { azimuth: 180, elevation: 0 },
  back: { azimuth: 0, elevation: 0 },
  top: { azimuth: 0, elevation: 90 },
  bottom: { azimuth: 180, elevation: -90 },
} as const satisfies Record<string, ViewAngles>;

export type ViewPresetId = keyof typeof VIEW_PRESETS;

export const VIEW_TWEEN_MS = 300;
export const AUTO_ROTATE_DEG_PER_SEC = 12;

/** Wraps an angle into [0, 360). */
export const wrapDegrees = (deg: number): number => ((deg % 360) + 360) % 360;

/** Signed turn from `from` to `to` along the shorter arc, in (-180, 180]. */
export const shortestTurn = (from: number, to: number): number => {
  const d = wrapDegrees(to - from);
  return d > 180 ? d - 360 : d;
};

/** ease-out-expo: 0 at t=0, 1 at t>=1. */
export const easeOutExpo = (t: number): number => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

const reducedMotion = (): boolean =>
  typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// One tween per viewer: a new call cancels the previous one.
const activeTween = new WeakMap<object, () => void>();

/**
 * Tweens the 3D camera to `target` over `ms`, taking the shorter azimuth arc. Returns a cancel
 * function that stops the tween where it is. Reduced motion, or ms <= 0, jumps straight there.
 */
export function animateView(nv: any, target: ViewAngles, ms = VIEW_TWEEN_MS): () => void {
  activeTween.get(nv)?.();
  const endAz = wrapDegrees(target.azimuth);
  if (ms <= 0 || reducedMotion()) {
    nv.setRenderAzimuthElevation(endAz, target.elevation);
    return () => {};
  }
  const fromAz = nv.scene.renderAzimuth;
  const fromEl = nv.scene.renderElevation;
  const turn = shortestTurn(fromAz, target.azimuth);
  let raf = 0;
  let start: number | undefined;
  let done = false;
  const canvas: HTMLElement | undefined = nv.canvas;
  // A press on the 3D canvas hands the camera to the user: the tween stops where it is.
  const onDown = () => cancel();
  const finish = () => {
    done = true;
    canvas?.removeEventListener('pointerdown', onDown);
    if (activeTween.get(nv) === cancel) activeTween.delete(nv);
  };
  const cancel = () => {
    if (done) return;
    cancelAnimationFrame(raf);
    finish();
  };
  const step = (now: number) => {
    start ??= now;
    const t = Math.min(1, (now - start) / ms);
    if (t >= 1) {
      nv.setRenderAzimuthElevation(endAz, target.elevation);
      finish();
      return;
    }
    const e = easeOutExpo(t);
    nv.setRenderAzimuthElevation(wrapDegrees(fromAz + turn * e), fromEl + (target.elevation - fromEl) * e);
    raf = requestAnimationFrame(step);
  };
  activeTween.set(nv, cancel);
  canvas?.addEventListener('pointerdown', onDown);
  raf = requestAnimationFrame(step);
  return cancel;
}

/**
 * Spins the 3D camera about the vertical axis at `degPerSec`. Stops (and calls `onStop`) on a
 * pointerdown on the canvas, so a drag to orbit takes over. Returns the stop function, which is
 * idempotent. No frame is requested while stopped.
 */
// Auto-rotate runs under reduced motion too: it is an explicit user toggle, and it stops on a canvas press.
export function startAutoRotate(nv: any, degPerSec = AUTO_ROTATE_DEG_PER_SEC, onStop?: () => void): () => void {
  const canvas: HTMLElement | undefined = nv.canvas;
  let az: number = nv.scene.renderAzimuth;
  let raf = 0;
  let last: number | undefined;
  let running = true;
  const stop = () => {
    if (!running) return;
    running = false;
    cancelAnimationFrame(raf);
    canvas?.removeEventListener('pointerdown', onDown);
  };
  const onDown = () => {
    stop();
    onStop?.();
  };
  const step = (now: number) => {
    if (last !== undefined) {
      // Clamp the step so a stalled tab does not jump the camera.
      az += degPerSec * Math.min(now - last, 100) / 1000;
      nv.setRenderAzimuthElevation(wrapDegrees(az), nv.scene.renderElevation);
    }
    last = now;
    raf = requestAnimationFrame(step);
  };
  canvas?.addEventListener('pointerdown', onDown);
  raf = requestAnimationFrame(step);
  return stop;
}
