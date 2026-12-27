import { describe, it, expect, vi } from 'vitest';
import {
  applyRegistrationMatrix, initialRegistrationState, isLiveRegistrationEligible, reduceRegistrationEvent, startLiveRegistration,
  type LiveRegistrationEvent,
} from './liveRegistration';
import { LiveRegistrationController } from './liveRegistrationController';

const I = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
const orig = [[2,0,0,-90],[0,2,0,-126],[0,0,2,-72],[0,0,0,1]];

describe('applyRegistrationMatrix', () => {
  it('identity matrix keeps the affine', () => {
    expect(applyRegistrationMatrix(orig, I)).toEqual(orig);
  });
  it('computes matrix @ original (translation + rotation about z)', () => {
    // 90deg about z, then +5 in x:  x' = -y + 5, y' = x
    const m = [0,-1,0,5, 1,0,0,0, 0,0,1,0, 0,0,0,1];
    const out = applyRegistrationMatrix([[1,0,0,10],[0,1,0,20],[0,0,1,30],[0,0,0,1]], m);
    expect(out).toEqual([[0,-1,0,-15],[1,0,0,10],[0,0,1,30],[0,0,0,1]]);
  });
  it('composes a reference matrix on the left', () => {
    const t = [1,0,0,3, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    const out = applyRegistrationMatrix(orig, t, t);
    expect(out[0][3]).toBe(-90 + 6);
  });
  it('rejects malformed matrices', () => {
    expect(() => applyRegistrationMatrix(orig, [1, 2])).toThrow();
  });
});

describe('reduceRegistrationEvent', () => {
  it('tracks levels, iterations and metric history', () => {
    let s = initialRegistrationState();
    const evs: LiveRegistrationEvent[] = [
      { type: 'stage', stage: 'init' },
      { type: 'level', level: 0, levels: 3, shrink: 4 },
      { type: 'iter', level: 0, iteration: 0, metric: -0.1, matrix: I },
      { type: 'iter', level: 0, iteration: 1, metric: -0.2, matrix: I },
      { type: 'level', level: 1, levels: 3, shrink: 2 },
      { type: 'iter', level: 1, iteration: 0, metric: -0.3, matrix: I },
    ];
    for (const e of evs) s = reduceRegistrationEvent(s, e);
    expect(s.status).toBe('registering');
    expect(s.level).toBe(1);
    expect(s.levels).toBe(3);
    expect(s.curves).toEqual([
      { level: 0, shrink: 4, points: [[0, -0.1], [1, -0.2]] },
      { level: 1, shrink: 2, points: [[0, -0.3]] },
    ]);
    s = reduceRegistrationEvent(s, { type: 'done', display_path: 'x', metric: -0.4, matrix: I });
    expect(s.status).toBe('registered');
    expect(s.lastMetric).toBe(-0.4);
  });
  it('maps error and cancelled', () => {
    const s = initialRegistrationState();
    expect(reduceRegistrationEvent(s, { type: 'error', detail: 'boom' })).toMatchObject({ status: 'failed', error: 'boom' });
    expect(reduceRegistrationEvent(s, { type: 'cancelled' }).status).toBe('native');
  });
});

class FakeES {
  static all: FakeES[] = [];
  onmessage: ((m: any) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeES.all.push(this); }
  close() { this.closed = true; }
  emit(ev: unknown) { this.onmessage?.({ data: JSON.stringify(ev) }); }
}

describe('startLiveRegistration', () => {
  it('returns the fast path when there is no job', async () => {
    const post = vi.fn().mockResolvedValue({ data: { job_id: null, display_path: 'a/b.nii.gz', registered: true } });
    const r = await startLiveRegistration({ subject: 's1', sourcePath: 'p', sessionId: 'sess' }, { post });
    expect(r).toEqual({ kind: 'fast', displayPath: 'a/b.nii.gz', registered: true, matrix: null });
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'c.nii.gz', registered: true, matrix: I } });
    expect(await startLiveRegistration({ subject: 's1', sourcePath: 'p', sessionId: 'sess' }, { post }))
      .toMatchObject({ kind: 'fast', matrix: I });
    expect(post.mock.calls[0][1]).toEqual({
      source_path: 'p', session_id: 'sess', reference_path: null, transform: 'affine', metric: 'mi',
    });
  });

  it('streams events from EventSource, closes on terminal, and cancels via POST', async () => {
    FakeES.all = [];
    const post = vi.fn().mockResolvedValue({ data: { job_id: 'j1', display_path: null } });
    const r = await startLiveRegistration(
      { subject: 's1', sourcePath: 'p', sessionId: 'sess', transform: 'rigid', metric: 'ncc', referencePath: 'ref' },
      { post, EventSourceCtor: FakeES as any },
    );
    expect(post.mock.calls[0][1]).toMatchObject({ reference_path: 'ref', transform: 'rigid', metric: 'ncc' });
    if (r.kind !== 'job') throw new Error('expected job');
    const got: LiveRegistrationEvent[] = [];
    r.subscribe(e => got.push(e));
    const es = FakeES.all[0];
    expect(es.url).toContain('/subjects/s1/live-registration/j1/events');
    es.emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    es.emit({ type: 'done', display_path: 'd', metric: -1, matrix: I });
    expect(got.map(e => e.type)).toEqual(['level', 'done']);
    expect(es.closed).toBe(true);
    await r.cancel();
    expect(post.mock.calls[1][0]).toContain('/live-registration/j1/cancel');
  });

  it('surfaces a dropped stream as an error', async () => {
    FakeES.all = [];
    const post = vi.fn().mockResolvedValue({ data: { job_id: 'j2' } });
    const r = await startLiveRegistration({ subject: 's', sourcePath: 'p', sessionId: 'x' }, { post, EventSourceCtor: FakeES as any });
    if (r.kind !== 'job') throw new Error();
    const got: LiveRegistrationEvent[] = [];
    r.subscribe(e => got.push(e));
    FakeES.all[0].onerror?.();
    expect(got[0].type).toBe('error');
  });
});

describe('LiveRegistrationController', () => {
  const makeImage = () => ({ getAffine: () => orig.map(r => r.slice()) });

  const setup = () => {
    FakeES.all = [];
    const frames: (() => void)[] = [];
    const applied: { path: string; affine: number[][] }[] = [];
    const onChange = vi.fn();
    const post = vi.fn().mockResolvedValue({ data: { job_id: 'j', display_path: null } });
    const c = new LiveRegistrationController({
      subject: 's', sessionId: 'x',
      applyAffine: (path, _i, affine) => applied.push({ path, affine }),
      onChange,
      schedule: (cb) => frames.push(cb),
      unschedule: () => {},
      start: (p) => startLiveRegistration(p, { post, EventSourceCtor: FakeES as any }),
    });
    return { c, frames, applied, post };
  };

  it('coalesces iter events per frame and applies the last matrix', async () => {
    const { c, frames, applied } = setup();
    const img = makeImage();
    const plan = await c.plan('t1.nii.gz');
    expect(plan.loadPath).toBe('t1.nii.gz');
    c.attach('t1.nii.gz', img, plan);
    const es = FakeES.all[0];
    es.emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    es.emit({ type: 'iter', level: 0, iteration: 0, metric: -1, matrix: [1,0,0,1, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    es.emit({ type: 'iter', level: 0, iteration: 1, metric: -2, matrix: [1,0,0,4, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    expect(applied).toHaveLength(0);
    expect(frames).toHaveLength(1);
    frames[0]();
    expect(applied).toHaveLength(1);
    expect(applied[0].affine[0][3]).toBe(-90 + 4);
    expect(c.getStates()['t1.nii.gz'].curves[0].points).toHaveLength(2);
    expect(c.getStates()['t1.nii.gz'].status).toBe('registering');
  });

  it('applies the final matrix synchronously on done and releases the stream', async () => {
    const { c, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -3, matrix: [1,0,0,7, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    expect(applied[applied.length - 1].affine[0][3]).toBe(-90 + 7);
    expect(c.getStates()['t1.nii.gz'].status).toBe('registered');
    expect(FakeES.all[0].closed).toBe(true);
  });

  it('reverts to the original on error', async () => {
    const { c, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'error', detail: 'bad' });
    expect(applied[applied.length - 1].affine).toEqual(orig);
    expect(c.getStates()['t1.nii.gz'].status).toBe('failed');
  });

  it('forget cancels the job, closes the stream and clears state', async () => {
    const { c, post } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    c.forget('t1.nii.gz');
    expect(FakeES.all[0].closed).toBe(true);
    expect(post.mock.calls.some(([u]) => String(u).endsWith('/cancel'))).toBe(true);
    expect(c.getStates()['t1.nii.gz']).toBeUndefined();
  });

  it('marks fast-path layers as registered or native (never the star\'s reference) without a job', async () => {
    const { c, post } = setup();
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'cached.nii.gz', registered: true } });
    const plan = await c.plan('a.nii.gz');
    expect(plan.loadPath).toBe('cached.nii.gz');
    expect(plan.job).toBeNull();
    expect(c.getStates()['a.nii.gz'].status).toBe('registered');
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'a.nii.gz', registered: false } });
    await c.plan('b.nii.gz');
    expect(c.getStates()['b.nii.gz'].status).toBe('native');
    expect(c.getStates()['a.nii.gz'].live).toBe(false);
    expect(c.getStates()['b.nii.gz'].live).toBe(false);
    await c.plan('c.nii.gz');
    expect(c.getStates()['c.nii.gz'].live).toBe(true);
  });

  it('rerun and cancel keep working after done', async () => {
    const { c, post, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -3, matrix: [1,0,0,7, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'ssd' });
    expect(FakeES.all).toHaveLength(2);
    expect(applied[applied.length - 1].affine).toEqual(orig);
    expect(post.mock.calls.filter(([u]) => !String(u).endsWith('/cancel')).pop()![1]).toMatchObject({ transform: 'rigid', metric: 'ssd' });
    FakeES.all[1].emit({ type: 'done', display_path: 'd', metric: -3, matrix: I });
    c.cancel('t1.nii.gz');
    expect(c.getStates()['t1.nii.gz'].status).toBe('native');
  });

  it('stop keeps the last applied matrix and marks the layer failed without error', async () => {
    const { c, post, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    FakeES.all[0].emit({ type: 'iter', level: 0, iteration: 1, metric: -1, matrix: [1,0,0,5, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    c.stop('t1.nii.gz');
    const st = c.getStates()['t1.nii.gz'];
    expect(st.status).toBe('failed');
    expect(st.error).toBeNull();
    expect(st.matrix?.[3]).toBe(5);
    expect(applied[applied.length - 1].affine).not.toEqual(orig); // not reverted
    expect(post.mock.calls.some(([u]) => String(u).endsWith('/cancel'))).toBe(true);
    expect(c.canRerun('t1.nii.gz')).toBe(true);
    expect(c.canRerun('other')).toBe(false);
  });

  it('rerun works after failure', async () => {
    const { c } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'error', detail: 'bad' });
    expect(c.getStates()['t1.nii.gz'].status).toBe('failed');
    await c.rerun('t1.nii.gz', { transform: 'affine', metric: 'mi' });
    expect(FakeES.all).toHaveLength(2);
    expect(c.getStates()['t1.nii.gz'].status).toBe('registering');
  });

  it('rerun fast-path result keeps placement and previous state', async () => {
    const { c, post, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -3, matrix: I });
    const n = applied.length;
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'x', registered: true } });
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'mi' });
    expect(applied).toHaveLength(n);
    expect(c.getStates()['t1.nii.gz'].status).toBe('registered');
    expect(c.getStates()['t1.nii.gz'].lastMetric).toBe(-3);
  });

  it('re-attach cancels the previous server job', async () => {
    const { c, post } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    post.mockResolvedValueOnce({ data: { job_id: 'j-other', display_path: null } });
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    expect(FakeES.all[0].closed).toBe(true);
    expect(post.mock.calls.filter(([u]) => String(u).endsWith('/cancel'))).toHaveLength(1);
  });

  it('attach and rerun do not cancel a deduped job with the same id', async () => {
    const { c, post } = setup();
    const cancels = () => post.mock.calls.filter(([u]) => String(u).endsWith('/cancel')).length;
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz')); // same job_id 'j'
    expect(cancels()).toBe(0);
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'mi' });
    expect(cancels()).toBe(0);
    FakeES.all[FakeES.all.length - 1].emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    expect(c.getStates()['t1.nii.gz'].status).toBe('registering');
  });

  it('rerun stops the old job when planning throws', async () => {
    const { c, post } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    post.mockRejectedValueOnce(new Error('nope'));
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'mi' });
    expect(c.getStates()['t1.nii.gz'].status).toBe('failed');
    FakeES.all[0].emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    expect(c.getStates()['t1.nii.gz'].status).toBe('failed');
  });

  it('forgetAllExcept drops other layers', async () => {
    const { c } = setup();
    c.attach('a', makeImage(), await c.plan('a'));
    c.attach('b', makeImage(), await c.plan('b'));
    c.forgetAllExcept('b');
    expect(c.getStates()['a']).toBeUndefined();
    expect(c.getStates()['b']).toBeDefined();
  });

  it('rerun restarts from the original with new settings', async () => {
    const { c, post, applied } = setup();
    const plan = await c.plan('t1.nii.gz');
    c.attach('t1.nii.gz', makeImage(), plan);
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'ncc' });
    expect(applied[applied.length - 1].affine).toEqual(orig);
    expect(FakeES.all[0].closed).toBe(true);
    expect(FakeES.all).toHaveLength(2);
    expect(post.mock.calls.filter(([u]) => !String(u).endsWith('/cancel')).pop()![1]).toMatchObject({ transform: 'rigid', metric: 'ncc' });
    expect(c.getStates()['t1.nii.gz']).toMatchObject({ status: 'registering', transform: 'rigid', metric: 'ncc' });
  });
  it('fast path with a reference display matrix R lands the layer at R @ file affine', async () => {
    const { c, post, applied } = setup();
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'd.nii.gz', registered: true } });
    const R = [1,0,0,0, 0,1,0,7, 0,0,1,0, 0,0,0,1];
    const plan = await c.plan('t1.nii.gz', { referencePath: 'ref', referenceMatrix: R });
    c.attach('t1.nii.gz', makeImage(), plan);
    expect(applied).toHaveLength(1);
    expect(applied[0].affine[1][3]).toBe(orig[1][3] + 7);
  });

  it('fast path without R does not touch the affine', async () => {
    const { c, post, applied } = setup();
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'd.nii.gz', registered: true } });
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    expect(applied).toHaveLength(0);
  });

  it('rerun refreshes the reference options from current state', async () => {
    FakeES.all = [];
    const post = vi.fn().mockResolvedValue({ data: { job_id: 'j', display_path: null } });
    const applied: number[][][] = [];
    let ref: { referencePath: string | null; referenceMatrix: number[] | null } = { referencePath: 'r', referenceMatrix: [1,0,0,0, 0,1,0,3, 0,0,1,0, 0,0,0,1] };
    const c = new LiveRegistrationController({
      subject: 's', sessionId: 'x', applyAffine: (_p, _i, a) => applied.push(a), onChange: vi.fn(),
      schedule: () => 0, unschedule: () => {}, getReferenceOptions: () => ref,
      start: (p) => startLiveRegistration(p, { post, EventSourceCtor: FakeES as any }),
    });
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz', ref));
    ref = { referencePath: 'r', referenceMatrix: [1,0,0,0, 0,1,0,9, 0,0,1,0, 0,0,0,1] };
    await c.rerun('t1.nii.gz', { transform: 'affine', metric: 'mi' });
    FakeES.all[1].emit({ type: 'done', display_path: 'd', metric: -1, matrix: I });
    expect(applied[applied.length - 1][1][3]).toBe(orig[1][3] + 9);
  });

  it('markReference cancels a running job and marks the layer reference', async () => {
    const { c, post } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    c.markReference('t1.nii.gz');
    expect(c.getStates()['t1.nii.gz'].status).toBe('reference');
    expect(c.getStates()['t1.nii.gz'].matrix).toBeNull();
    expect(post.mock.calls.some(([u]) => String(u).endsWith('/cancel'))).toBe(true);
  });

  it('markReference keeps the matrix of a registered layer; unmarkReference restores the prior state', async () => {
    const { c } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -3, matrix: [1,0,0,7, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    c.markReference('t1.nii.gz');
    expect(c.getStates()['t1.nii.gz']).toMatchObject({ status: 'reference' });
    expect(c.getStates()['t1.nii.gz'].matrix?.[3]).toBe(7);
    c.unmarkReference('t1.nii.gz');
    expect(c.getStates()['t1.nii.gz'].status).toBe('registered');
  });

  it('markReference on a running layer: unmark restores native, never a stale registering spinner', async () => {
    const { c } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    FakeES.all[0].emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    expect(c.getStates()['t1.nii.gz'].status).toBe('registering');
    c.markReference('t1.nii.gz');
    c.unmarkReference('t1.nii.gz');
    expect(c.getStates()['t1.nii.gz'].status).toBe('native');
  });

  it('an unrequested cancelled event fails the layer with an error instead of going native', async () => {
    const { c, applied } = setup();
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    FakeES.all[0].emit({ type: 'cancelled' });
    expect(c.getStates()['t1.nii.gz']).toMatchObject({ status: 'failed', error: 'Registration was cancelled' });
    expect(applied[applied.length - 1].affine).toEqual(orig);
    expect(c.getDisplayMatrix('t1.nii.gz')).toEqual(I);
  });

  it('uses the configured message for an unrequested cancel', async () => {
    FakeES.all = [];
    const post = vi.fn().mockResolvedValue({ data: { job_id: 'j', display_path: null } });
    const c = new LiveRegistrationController({
      subject: 's', sessionId: 'x', applyAffine: () => {}, onChange: vi.fn(), schedule: () => 0, unschedule: () => {},
      cancelledMessage: () => 'annullata',
      start: (p) => startLiveRegistration(p, { post, EventSourceCtor: FakeES as any }),
    });
    c.attach('t1.nii.gz', makeImage(), await c.plan('t1.nii.gz'));
    FakeES.all[0].emit({ type: 'cancelled' });
    expect(c.getStates()['t1.nii.gz'].error).toBe('annullata');
  });

  it('a mask on the parent grid follows the parent display matrix now and on every update', async () => {
    const { c, frames, applied } = setup();
    const grid = (aff: number[][]) => ({ hdr: { dims: [3, 10, 10, 10, 1], affine: aff }, getAffine: () => aff.map(r => r.slice()) });
    c.attach('t1.nii.gz', grid(orig), await c.plan('t1.nii.gz'));
    expect(c.hasFollowCandidates()).toBe(true);
    FakeES.all[0].emit({ type: 'level', level: 0, levels: 3, shrink: 4 });
    FakeES.all[0].emit({ type: 'iter', level: 0, iteration: 0, metric: -1, matrix: [1,0,0,2, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    frames.splice(0).forEach(f => f());
    const mask = grid(orig);
    expect(c.findGridParent({ dims: [10, 10, 10], affine: orig })).toBe('t1.nii.gz');
    expect(c.findGridParent({ dims: [10, 10, 9], affine: orig })).toBeNull();
    const shifted = orig.map(r => r.slice()); shifted[0][3] += 0.01;
    expect(c.findGridParent({ dims: [10, 10, 10], affine: shifted })).toBeNull();
    c.follow('lesion.nii.gz', mask, 't1.nii.gz');
    const last = (p: string) => applied.filter(a => a.path === p).pop()!.affine;
    expect(last('lesion.nii.gz')[0][3]).toBe(orig[0][3] + 2);
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -2, matrix: [1,0,0,6, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    expect(last('lesion.nii.gz')[0][3]).toBe(orig[0][3] + 6);
    c.forget('lesion.nii.gz');
    await c.rerun('t1.nii.gz', { transform: 'rigid', metric: 'mi' });
    expect(last('lesion.nii.gz')[0][3]).toBe(orig[0][3] + 6); // a forgotten mask no longer follows
  });

  it('a skull-stripped brain (derived file) can follow its registering source and ends on the done matrix', async () => {
    const { c, frames, applied } = setup();
    const grid = (aff: number[][]) => ({ hdr: { dims: [3, 10, 10, 10, 1], affine: aff }, getAffine: () => aff.map(r => r.slice()) });
    expect(c.canFollow('t1.nii.gz')).toBe(false);
    c.attach('t1.nii.gz', grid(orig), await c.plan('t1.nii.gz'));
    expect(c.canFollow('t1.nii.gz')).toBe(true); // registration still running
    c.follow('processed/skullstrip/t1_desc-brain.nii.gz', grid(orig), 't1.nii.gz');
    FakeES.all[0].emit({ type: 'done', display_path: 'd', metric: -2, matrix: [1,0,0,5, 0,1,0,0, 0,0,1,0, 0,0,0,1] });
    frames.splice(0).forEach(f => f());
    const brain = applied.filter(a => a.path === 'processed/skullstrip/t1_desc-brain.nii.gz').pop()!.affine;
    expect(brain[0][3]).toBe(orig[0][3] + 5);
  });

  it('a native (never-registered) or errored layer is not a follow parent', async () => {
    const { c } = setup();
    const img = { hdr: { dims: [3, 10, 10, 10] }, getAffine: () => orig.map(r => r.slice()) };
    c.attach('t1.nii.gz', img, await c.plan('t1.nii.gz'));
    FakeES.all[0].emit({ type: 'error', detail: 'x' });
    expect(c.hasFollowCandidates()).toBe(false);
    expect(c.findGridParent({ dims: [10, 10, 10], affine: orig })).toBeNull();
  });

  it('unmarkReference falls back to native for a layer that was never registered', () => {
    const { c } = setup();
    c.markReference('x');
    c.unmarkReference('x');
    expect(c.getStates()['x'].status).toBe('native');
  });
});

describe('isLiveRegistrationEligible', () => {
  it('excludes tracts, mif and processed outputs', () => {
    expect(isLiveRegistrationEligible('sub/anat/t1.nii.gz')).toBe(true);
    expect(isLiveRegistrationEligible('processed/tracts/a.tck')).toBe(false);
    expect(isLiveRegistrationEligible('sub/dwi/x.mif')).toBe(false);
    expect(isLiveRegistrationEligible('subject/processed\\segmentations/a.nii.gz')).toBe(false);
  });
  it('excludes label and mask volumes', () => {
    for (const p of ['sub/anat/aseg.nii.gz', 'x/aparc+aseg.mgz', 'a_dseg.nii.gz', 'a_label-x.nii.gz', 'atlas.nii.gz', 'sub-01_seg-brain.nii.gz', 'lesion_mask.nii.gz', 'edema.nii.gz'])
      expect(isLiveRegistrationEligible(p)).toBe(false);
  });
});
