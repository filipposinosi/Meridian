import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResectionController } from './ResectionController';
import { markCineVolumeDirty } from '../../lib/cineProgram';

vi.mock('../../lib/cineProgram', () => ({ markCineVolumeDirty: vi.fn() }));

const model = (n: number) => ({ mask: new Uint8Array(n * n * n), edgeWrites: new Map(), vol: { dims: { nx: n, ny: n, nz: n }, mm2frac: (mm: number[]) => mm } });

const live: any[] = [];
// The controller's rAF watchdog keeps ticking after the test ends; stop it so it cannot fire against torn-down state.
afterEach(() => { while (live.length) live.pop().dispose(); });

describe('carve publication follows the primary model', () => {
  it('removing the primary model while another remains republishes the new mask in full', () => {
    const v1 = { img: new Uint8Array(1) }, v2 = { img: new Uint8Array(1) };
    const nv: any = { volumes: [v1, v2], drawScene: vi.fn() };
    const c: any = new ResectionController(nv, {} as HTMLCanvasElement);
    live.push(c);
    const a = model(4), b = model(6);
    c.modelsByVolume.set(v1, a);
    c.modelsByVolume.set(v2, b);
    c.carveDirtyUnknown = false; // a stroke-tracking state: nothing pending, region known
    nv.volumes = [v2]; // v1 unloaded
    c.refreshActiveVolumeModels();
    expect(nv.__meridianCarve.mask).toBe(b.mask);
    expect(nv.__meridianCarve.dims).toEqual([6, 6, 6]);
    expect(nv.__meridianCarve.dirty).toBeUndefined(); // full upload
  });
  it('removing the last model clears the carve', () => {
    const v1 = { img: new Uint8Array(1) };
    const nv: any = { volumes: [v1], drawScene: vi.fn() };
    const c: any = new ResectionController(nv, {} as HTMLCanvasElement);
    live.push(c);
    c.modelsByVolume.set(v1, model(4));
    c.carveDirtyUnknown = false;
    nv.volumes = [];
    c.refreshActiveVolumeModels();
    expect(nv.__meridianCarve).toBeNull();
  });
});

describe('carve strokes tell the cinematic pack which box changed', () => {
  const setup = () => {
    const v1 = { img: new Uint8Array(1), toRAS: true }, v2 = { img: new Uint8Array(1), toRAS: true };
    const nv: any = { volumes: [v1, v2], drawScene: vi.fn(), refreshLayers: vi.fn() };
    const c: any = new ResectionController(nv, {} as HTMLCanvasElement);
    live.push(c);
    c.modelsByVolume.set(v1, model(8));
    c.modelsByVolume.set(v2, model(8));
    vi.mocked(markCineVolumeDirty).mockClear();
    return { v1, v2, nv, c };
  };
  it('forwards the pending box for the primary volume only, then consumes it', () => {
    const { v1, v2, nv, c } = setup();
    c.carveDirtyUnknown = false;
    c.noteCarved({ min: [1, 1, 1], max: [2, 2, 2] });
    c.uploadVolumes([v1, v2]);
    const calls = vi.mocked(markCineVolumeDirty).mock.calls;
    expect(calls).toEqual([[nv, v1, { min: [1, 1, 1], max: [2, 2, 2] }], [nv, v2, undefined]]);
    expect(c.carveDirty).toBeNull(); // published
  });
  it('an untracked change (first stroke, undo, redo) is unknown', () => {
    const { v1, nv, c } = setup();
    c.uploadVolumes([v1]);
    expect(vi.mocked(markCineVolumeDirty).mock.calls).toEqual([[nv, v1, undefined]]);
    vi.mocked(markCineVolumeDirty).mockClear();
    c.carveDirtyUnknown = false;
    c.noteCarved({ min: [0, 0, 0], max: [1, 1, 1] });
    c.markCarved(); // not a tracked stroke
    expect(vi.mocked(markCineVolumeDirty).mock.calls.every(call => call[2] === undefined)).toBe(true);
  });
});
