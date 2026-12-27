import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  animateView, easeOutExpo, shortestTurn, startAutoRotate, VIEW_PRESETS, VIEW_TWEEN_MS, wrapDegrees,
} from './cameraViews';

// Manual rAF queue: frame(t) runs every callback requested so far, at timestamp t.
let queue = new Map<number, FrameRequestCallback>();
let nextId = 1;
const frame = (t: number) => {
  const cbs = [...queue.values()];
  queue = new Map();
  cbs.forEach(cb => cb(t));
};
const reduceMotion = (matches: boolean) => vi.stubGlobal('matchMedia', () => ({ matches }));

const fakeNv = (az = 0, el = 0) => {
  const canvas = document.createElement('canvas');
  const nv: any = {
    canvas,
    scene: { renderAzimuth: az, renderElevation: el },
    setRenderAzimuthElevation: vi.fn((a: number, e: number) => { nv.scene.renderAzimuth = a; nv.scene.renderElevation = e; }),
  };
  return nv;
};

beforeEach(() => {
  queue = new Map();
  nextId = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = nextId++; queue.set(id, cb); return id; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { queue.delete(id); });
  reduceMotion(false);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('wrapDegrees', () => {
  it('wraps into [0, 360)', () => {
    expect(wrapDegrees(-10)).toBe(350);
    expect(wrapDegrees(370)).toBe(10);
    expect(wrapDegrees(360)).toBe(0);
    expect(wrapDegrees(0)).toBe(0);
    expect(wrapDegrees(-720)).toBe(0);
  });
});

describe('shortestTurn', () => {
  it('takes the short arc across the 0/360 seam', () => {
    expect(shortestTurn(350, 10)).toBe(20);
    expect(shortestTurn(10, 350)).toBe(-20);
  });
  it('turns the short way round and reports 180 for opposite views', () => {
    expect(shortestTurn(0, 270)).toBe(-90);
    expect(shortestTurn(90, 270)).toBe(180);
    expect(shortestTurn(0, 180)).toBe(180);
    expect(shortestTurn(45, 45)).toBe(0);
  });
});

describe('easeOutExpo', () => {
  it('has exact endpoints and is monotonic in between', () => {
    expect(easeOutExpo(0)).toBe(0);
    expect(easeOutExpo(1)).toBe(1);
    expect(easeOutExpo(2)).toBe(1);
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const v = easeOutExpo(i / 20);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
});

describe('animateView', () => {
  it('ends exactly on the target after the tween, with the azimuth wrapped', () => {
    const nv = fakeNv(350, 10);
    animateView(nv, { azimuth: 10, elevation: 90 });
    frame(1000);
    frame(1000 + VIEW_TWEEN_MS);
    const last = nv.setRenderAzimuthElevation.mock.calls.at(-1);
    expect(last).toEqual([10, 90]);
    expect(queue.size).toBe(0);
  });

  it('takes the short path: never sweeps through the far side of the circle', () => {
    const nv = fakeNv(350, 0);
    animateView(nv, { azimuth: 10, elevation: 0 });
    frame(0);
    for (let t = 30; t <= VIEW_TWEEN_MS; t += 30) frame(t);
    const azs: number[] = nv.setRenderAzimuthElevation.mock.calls.map((c: number[]) => c[0]);
    for (const a of azs) {
      const near0 = a >= 340 || a <= 20;
      expect(near0).toBe(true);
    }
  });

  it('eases toward the target: the first frame moves a large share of the way', () => {
    const nv = fakeNv(0, 0);
    animateView(nv, { azimuth: 90, elevation: 0 });
    frame(0);
    frame(VIEW_TWEEN_MS / 2);
    const mid = nv.setRenderAzimuthElevation.mock.calls.at(-1)[0];
    // ease-out-expo at t = 0.5 is 1 - 2^-5, so the camera is already past 90% of the way.
    expect(mid).toBeCloseTo(90 * (1 - 2 ** -5), 6);
  });

  it('cancel stops the tween where it is and leaves no frame pending', () => {
    const nv = fakeNv(0, 0);
    const cancel = animateView(nv, { azimuth: 90, elevation: 0 });
    frame(0);
    frame(100);
    const calls = nv.setRenderAzimuthElevation.mock.calls.length;
    cancel();
    expect(queue.size).toBe(0);
    frame(200);
    expect(nv.setRenderAzimuthElevation.mock.calls.length).toBe(calls);
  });

  it('a pointerdown on the canvas cancels the tween where it is', () => {
    const nv = fakeNv(0, 0);
    animateView(nv, { azimuth: 90, elevation: 0 });
    frame(0);
    frame(100);
    const calls = nv.setRenderAzimuthElevation.mock.calls.length;
    nv.canvas.dispatchEvent(new Event('pointerdown'));
    expect(queue.size).toBe(0);
    frame(200);
    expect(nv.setRenderAzimuthElevation.mock.calls.length).toBe(calls);
  });

  it('a finished tween no longer listens for canvas presses', () => {
    const nv = fakeNv(0, 0);
    animateView(nv, { azimuth: 90, elevation: 0 });
    frame(0);
    frame(VIEW_TWEEN_MS);
    const calls = nv.setRenderAzimuthElevation.mock.calls.length;
    nv.canvas.dispatchEvent(new Event('pointerdown'));
    expect(nv.setRenderAzimuthElevation.mock.calls.length).toBe(calls);
    expect(queue.size).toBe(0);
  });

  it('a new call cancels the previous tween', () => {
    const nv = fakeNv(0, 0);
    animateView(nv, { azimuth: 90, elevation: 0 });
    frame(0);
    animateView(nv, { azimuth: 180, elevation: 0 });
    expect(queue.size).toBe(1);
    frame(50);
    frame(VIEW_TWEEN_MS + 50);
    expect(nv.setRenderAzimuthElevation.mock.calls.at(-1)).toEqual([180, 0]);
    expect(queue.size).toBe(0);
  });

  it('reduced motion jumps straight to the target with no frame requested', () => {
    reduceMotion(true);
    const nv = fakeNv(0, 0);
    animateView(nv, VIEW_PRESETS.right);
    expect(nv.setRenderAzimuthElevation).toHaveBeenCalledTimes(1);
    expect(nv.setRenderAzimuthElevation).toHaveBeenCalledWith(270, 0);
    expect(queue.size).toBe(0);
  });

  it('ms of 0 is instant too', () => {
    const nv = fakeNv(0, 0);
    animateView(nv, { azimuth: 45, elevation: 10 }, 0);
    expect(nv.setRenderAzimuthElevation).toHaveBeenCalledWith(45, 10);
    expect(queue.size).toBe(0);
  });
});

describe('startAutoRotate', () => {
  it('advances the azimuth by degPerSec, with the elevation untouched', () => {
    const nv = fakeNv(0, 15);
    startAutoRotate(nv, 12);
    frame(1000); // first frame only sets the clock
    frame(1100); // 100 ms later: 12 deg/s gives 1.2 deg
    expect(nv.setRenderAzimuthElevation).toHaveBeenLastCalledWith(expect.closeTo(1.2, 9), 15);
  });

  it('clamps a stalled frame gap to 100 ms so the camera does not jump', () => {
    const nv = fakeNv(0, 0);
    startAutoRotate(nv, 12);
    frame(0);
    frame(5000);
    expect(nv.setRenderAzimuthElevation).toHaveBeenLastCalledWith(expect.closeTo(1.2, 9), 0);
  });

  it('wraps the azimuth into [0, 360)', () => {
    const nv = fakeNv(359.5, 0);
    startAutoRotate(nv, 12);
    frame(0);
    frame(100);
    expect(nv.setRenderAzimuthElevation).toHaveBeenLastCalledWith(expect.closeTo(0.7, 9), 0);
  });

  it('stop cancels the pending frame, detaches the canvas listener and is idempotent', () => {
    const nv = fakeNv(0, 0);
    const onStop = vi.fn();
    const stop = startAutoRotate(nv, 12, onStop);
    frame(0);
    stop();
    stop();
    expect(queue.size).toBe(0);
    nv.canvas.dispatchEvent(new Event('pointerdown'));
    expect(onStop).not.toHaveBeenCalled();
  });

  it('a pointerdown on the canvas stops the spin and reports it', () => {
    const nv = fakeNv(0, 0);
    const onStop = vi.fn();
    startAutoRotate(nv, 12, onStop);
    frame(0);
    nv.canvas.dispatchEvent(new Event('pointerdown'));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(queue.size).toBe(0);
  });
});
