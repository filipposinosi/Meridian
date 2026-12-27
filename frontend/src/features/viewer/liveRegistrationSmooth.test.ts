import { describe, it, expect, vi } from 'vitest';
import { startLiveRegistration } from './liveRegistration';
import { composeMatrices } from './liveRegistration';
import { LiveRegistrationController, matrixStepIsVisible } from './liveRegistrationController';

const orig = [[2,0,0,-90],[0,2,0,-126],[0,0,2,-72],[0,0,0,1]];
const tx = (x: number) => [1,0,0,x, 0,1,0,0, 0,0,1,0, 0,0,0,1];

class FakeES {
  static all: FakeES[] = [];
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeES.all.push(this); }
  close() {}
  emit(ev: unknown) { this.onmessage?.({ data: JSON.stringify(ev) }); }
}

const setup = (applyCost = 0) => {
  FakeES.all = [];
  let clock = 0;
  const frames: (() => void)[] = [];
  const applied: number[] = [];
  const byPath: Record<string, number[]> = {};
  const post = vi.fn().mockResolvedValue({ data: { job_id: 'j', display_path: null } });
  const onChange = vi.fn();
  const c = new LiveRegistrationController({
    subject: 's', sessionId: 'x',
    applyAffine: (p, _i, a) => { (byPath[p] ??= []).push(a[0][3]); if (p === 't') applied.push(a[0][3]); clock += applyCost; },
    onChange,
    now: () => clock,
    schedule: (cb) => frames.push(cb),
    unschedule: () => {},
    start: (p) => startLiveRegistration(p, { post, EventSourceCtor: FakeES as any }),
  });
  /** advance the fake clock one 16 ms frame and run the pending callback */
  const frame = () => { clock += 16; frames.splice(0).forEach(f => f()); };
  return { c, frames, frame, applied, onChange, byPath, post };
};
const image = { getAffine: () => orig.map(r => r.slice()) };
const iter = (i: number, x: number) => ({ type: 'iter', level: 0, iteration: i, metric: -i, matrix: tx(x) });

describe('smooth live registration', () => {
  it('replays a burst of matrices over several frames and lands exactly on the done matrix', async () => {
    const { c, frame, applied } = setup(20);
    c.attach('t', image, await c.plan('t'));
    const es = FakeES.all[0];
    es.emit({ type: 'level', level: 0, levels: 1, shrink: 1 });
    for (let i = 0; i < 40; i++) es.emit(iter(i, i * 0.5));
    es.emit({ type: 'done', display_path: 'd', metric: -9, matrix: tx(20.123456789) });
    frame();
    expect(applied.length).toBeGreaterThan(0);
    expect(applied[applied.length - 1]).not.toBe(-90 + 20.123456789); // not jumped straight to the end
    for (let i = 0; i < 200; i++) frame();
    expect(applied.length).toBeGreaterThan(3); // visibly progressive...
    expect(applied.length).toBeLessThan(42); // ...but not one apply per received event
    expect(applied[applied.length - 1]).toBe(-90 + 20.123456789); // exact, no interpolation residue
    expect(c.getStates()['t'].status).toBe('registered');
    expect([...applied].sort((a, b) => a - b)).toEqual(applied); // monotone path
  });

  it('done with no backlog applies the exact matrix synchronously', async () => {
    const { c, applied } = setup(20);
    c.attach('t', image, await c.plan('t'));
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -1, matrix: tx(7.000001) });
    expect(applied[applied.length - 1]).toBe(-90 + 7.000001);
  });

  it('streaming iterations are throttled by the cost of the previous apply, newest wins', async () => {
    const { c, frame, applied } = setup(100); // each apply costs 100 ms
    c.attach('t', image, await c.plan('t'));
    const es = FakeES.all[0];
    es.emit(iter(0, 1)); frame();
    expect(applied).toHaveLength(1);
    es.emit(iter(1, 2)); frame();
    es.emit(iter(2, 3)); frame();
    expect(applied).toHaveLength(1); // still cooling down
    for (let i = 0; i < 10; i++) frame();
    expect(applied).toEqual([-89, -87]); // iteration at x=2 skipped, newest (x=3) applied once cooled down
  });

  it('getDisplayMatrix settles a pending animation to the final matrix', async () => {
    const { c } = setup(20);
    c.attach('t', image, await c.plan('t'));
    const es = FakeES.all[0];
    for (let i = 0; i < 30; i++) es.emit(iter(i, i));
    es.emit({ type: 'done', display_path: 'd', metric: -1, matrix: tx(31) });
    expect(c.getDisplayMatrix('t')![3]).toBe(31);
  });

  it('coarse states keep their identity across iterations; fine store notifies once per frame', async () => {
    const { c, frame, onChange } = setup(0);
    const coarse = vi.fn(); const fine = vi.fn();
    c.attach('t', image, await c.plan('t'));
    const es = FakeES.all[0];
    es.emit({ type: 'level', level: 0, levels: 1, shrink: 1 });
    frame();
    c.subscribeCoarse(coarse); c.subscribe(fine);
    const before = c.getCoarseStates();
    for (let f = 0; f < 5; f++) { for (let i = 0; i < 3; i++) es.emit(iter(f * 3 + i, f)); frame(); }
    expect(fine).toHaveBeenCalledTimes(5);
    expect(coarse).not.toHaveBeenCalled();
    expect(c.getCoarseStates()).toBe(before);
    expect(c.getStates()['t'].curves[0].points).toHaveLength(15);
    es.emit({ type: 'done', display_path: 'd', metric: -1, matrix: tx(9) });
    expect(coarse).toHaveBeenCalledTimes(1);
    expect(c.getCoarseStates()['t'].status).toBe('registered');
    expect(onChange).toHaveBeenCalled();
  });

  it('matrixStepIsVisible uses 0.05 mm / ~0.05 degree thresholds', () => {
    expect(matrixStepIsVisible(tx(0.04), tx(0))).toBe(false);
    expect(matrixStepIsVisible(tx(0.06), tx(0))).toBe(true);
    const r = tx(0); r[1] = 4e-4;
    expect(matrixStepIsVisible(r, tx(0))).toBe(false);
    r[1] = 6e-4;
    expect(matrixStepIsVisible(r, tx(0))).toBe(true);
  });
});

describe('replay lifecycle', () => {
  /** Attach 't', receive a 40-iteration burst and flush it: a replay is now in progress. */
  const midReplay = async (ctx: ReturnType<typeof setup>, opts = {}) => {
    ctx.c.attach('t', image, await ctx.c.plan('t', opts));
    const es = FakeES.all[FakeES.all.length - 1];
    for (let i = 0; i < 40; i++) es.emit(iter(i, i * 0.5));
    ctx.frame();
    expect(ctx.frames.length).toBeGreaterThan(0); // replay still scheduled
    return es;
  };

  it('forget during a replay applies nothing further', async () => {
    const ctx = setup(20);
    await midReplay(ctx);
    const n = ctx.applied.length;
    ctx.c.forget('t');
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });

  it('cancel during a replay reverts once and applies nothing further', async () => {
    const ctx = setup(20);
    await midReplay(ctx);
    ctx.c.cancel('t');
    const n = ctx.applied.length;
    expect(ctx.applied[n - 1]).toBe(-90);
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });

  it('stop mid-stream keeps the newest received matrix, state failed without error', async () => {
    const ctx = setup(20);
    await midReplay(ctx);
    ctx.c.stop('t');
    expect(ctx.applied[ctx.applied.length - 1]).toBe(-90 + 39 * 0.5);
    const st = ctx.c.getStates()['t'];
    expect(st.status).toBe('failed');
    expect(st.error).toBeNull();
    const n = ctx.applied.length;
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });

  it('rerun mid-replay never applies the old queue after the revert', async () => {
    const ctx = setup(20);
    await midReplay(ctx);
    await ctx.c.rerun('t', { transform: 'affine', metric: 'mi' });
    const n = ctx.applied.length;
    expect(ctx.applied[n - 1]).toBe(-90); // reverted to native
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });

  it('rerun failing mid-replay drops the old replay', async () => {
    const ctx = setup(20);
    await midReplay(ctx);
    const n = ctx.applied.length;
    ctx.post.mockRejectedValueOnce(new Error('boom'));
    await ctx.c.rerun('t', { transform: 'affine', metric: 'mi' });
    expect(ctx.c.getStates()['t'].status).toBe('failed');
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });

  it('a mask follower during a replay ends on the exact done matrix', async () => {
    const ctx = setup(20);
    ctx.c.attach('t', image, await ctx.c.plan('t'));
    ctx.c.follow('m', image, 't');
    const es = FakeES.all[0];
    for (let i = 0; i < 40; i++) es.emit(iter(i, i * 0.5));
    es.emit({ type: 'done', display_path: 'd', metric: -9, matrix: tx(20.123456789) });
    ctx.frame();
    expect(ctx.byPath.m[ctx.byPath.m.length - 1]).not.toBe(-90 + 20.123456789); // still mid-replay
    for (let i = 0; i < 200; i++) ctx.frame();
    expect(ctx.byPath.m[ctx.byPath.m.length - 1]).toBe(-90 + 20.123456789);
    expect(ctx.byPath.t[ctx.byPath.t.length - 1]).toBe(-90 + 20.123456789);
  });

  it('forget during a replay leaves the exact final matrix as display (hidden reference stays correct)', async () => {
    const ctx = setup(20);
    const R = tx(5);
    ctx.c.attach('t', image, await ctx.c.plan('t', { referenceMatrix: R }));
    const es = FakeES.all[0];
    for (let i = 0; i < 40; i++) es.emit(iter(i, i * 0.5));
    es.emit({ type: 'done', display_path: 'd', metric: -9, matrix: tx(20.123456789) });
    ctx.frame();
    const n = ctx.applied.length;
    ctx.c.forget('t');
    expect(ctx.c.getDisplayMatrix('t')).toEqual(composeMatrices(R, tx(20.123456789)));
    for (let i = 0; i < 100; i++) ctx.frame();
    expect(ctx.applied).toHaveLength(n);
  });
});

describe('store accessors', () => {
  it('are bound, so they can be passed straight to useSyncExternalStore', () => {
    const { c } = setup();
    const { getStates, getCoarseStates, subscribe, subscribeCoarse } = c;
    expect(getStates()).toEqual({});
    expect(getCoarseStates()).toEqual({});
    subscribe(() => {})(); subscribeCoarse(() => {})();
  });
});
