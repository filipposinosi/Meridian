import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResectionController } from './ResectionController';
import { storedValueOf } from './niivueAdapter';

vi.mock('../../lib/cineProgram', () => ({ markCineVolumeDirty: vi.fn() }));

const live: any[] = [];
afterEach(() => { while (live.length) live.pop().dispose(); });

// The sentinel the adapter picks for float data: calMin - range * 1e6, not representable in float32.
const FLOAT_SENTINEL = 219.7812802734375 - 460.05 * 1e6;

const CASES: Array<[string, new (n: number) => any, number, number]> = [
  ['float32', Float32Array, FLOAT_SENTINEL, Math.fround(FLOAT_SENTINEL)],
  ['float64', Float64Array, FLOAT_SENTINEL, FLOAT_SENTINEL],
  ['int16', Int16Array, -32768, -32768],
  ['int16 out of range wraps', Int16Array, -40000, 25536],
  ['uint8', Uint8Array, 0, 0],
  ['uint8 clamped', Uint8ClampedArray, -5, 0],
];

describe('storedValueOf', () => {
  it.each(CASES)('%s: the value the buffer holds after the write', (_n, Ctor, raw, stored) => {
    expect(storedValueOf(new Ctor(2), raw)).toBe(stored);
  });
  it('float32 sentinel is not itself representable (the bug)', () => {
    expect(Math.fround(FLOAT_SENTINEL)).not.toBe(FLOAT_SENTINEL);
  });
});

function setup(Ctor: new (n: number) => any, bg: number) {
  const img = new Ctor(8);
  const upd = vi.fn();
  const nv: any = { volumes: [] as any[], drawScene: vi.fn(), updateGLVolume: upd };
  const volume = { img };
  nv.volumes = [volume];
  const c: any = new ResectionController(nv, {} as HTMLCanvasElement);
  live.push(c);
  c._mode = 'derivedVolume';
  const ras2nat = Uint32Array.from({ length: 8 }, (_, i) => i);
  const m: any = { canaryRasIdx: 3, mask: new Uint8Array(8), edgeWrites: new Map(), vol: { liveImg: img, rasToNativeIndex: ras2nat, backgroundValue: bg, dims: { nx: 2, ny: 2, nz: 2 }, mm2frac: (x: number[]) => x } };
  m.mask[3] = 1;
  img[3] = bg; // what the carve wrote
  c.modelsByVolume.set(volume, m);
  const reapply = vi.spyOn(c, 'reapplyMaskToModel');
  const markCarved = vi.spyOn(c, 'markCarved');
  return { c, nv, upd, volume, m, img, reapply, markCarved };
}

describe('watchdog canary', () => {
  it.each(CASES)('%s: an intact carve is left alone (no mask scan, no upload, no repack)', (_n, Ctor, raw) => {
    const { c, upd, reapply, markCarved } = setup(Ctor, raw);
    for (let i = 0; i < 5; i++) c.watchdogTick();
    expect(reapply).not.toHaveBeenCalled();
    expect(upd).not.toHaveBeenCalled();
    expect(markCarved).not.toHaveBeenCalled();
  });

  it.each(CASES)('%s: a reverted canary voxel re-applies the mask once and uploads', (_n, Ctor, raw) => {
    const { c, upd, reapply, markCarved, img } = setup(Ctor, raw);
    img[3] = 7; // NiiVue regenerated the voxel
    c.watchdogTick();
    expect(reapply).toHaveBeenCalledTimes(1);
    expect(upd).toHaveBeenCalledTimes(1);
    expect(markCarved).toHaveBeenCalledTimes(1);
    expect(img[3]).toBe(storedValueOf(img, raw));
    c.watchdogTick();
    expect(reapply).toHaveBeenCalledTimes(1);
  });

  it('a swapped v.img buffer is re-warped even when its canary voxel looks fine', () => {
    const { c, volume, m, reapply } = setup(Float32Array, FLOAT_SENTINEL);
    volume.img = new Float32Array(8).fill(Math.fround(FLOAT_SENTINEL));
    c.watchdogTick();
    expect(reapply).toHaveBeenCalledTimes(1);
    expect(m.vol.liveImg).toBe(volume.img);
  });
});
