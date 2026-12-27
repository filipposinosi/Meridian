import { describe, expect, it, vi } from 'vitest';
import { effectiveReference, referenceOptionsFor } from './referenceStar';
import { applyRegistrationMatrix, composeMatrices, startLiveRegistration } from './liveRegistration';
import { LiveRegistrationController } from './liveRegistrationController';

const T = [1,0,0,5, 0,1,0,0, 0,0,1,0, 0,0,0,1];
const R = [1,0,0,0, 0,1,0,7, 0,0,1,0, 0,0,0,1];
const none = () => null;
const tx = (x: number, y: number, z: number) => [1,0,0,x, 0,1,0,y, 0,0,1,z, 0,0,0,1];
const I4 = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];

describe('referenceOptionsFor', () => {
  it('uses the backend default for the main volume or no reference', () => {
    expect(referenceOptionsFor('b', null, 'a', none)).toEqual({ referencePath: null, referenceMatrix: null });
    expect(referenceOptionsFor('b', 'a', 'a', none)).toEqual({ referencePath: null, referenceMatrix: null });
    expect(referenceOptionsFor('b', 'b', 'a', none)).toEqual({ referencePath: null, referenceMatrix: null });
  });
  it('passes the starred source path without a matrix when it has no display matrix', () => {
    expect(referenceOptionsFor('c', 'b', 'a', none)).toEqual({ referencePath: 'b', referenceMatrix: null });
  });
  it('returns the reference display matrix R, composed as R @ matrix', () => {
    const o = referenceOptionsFor('c', 'b', 'a', (p) => (p === 'b' ? R : null));
    expect(o.referenceMatrix).toEqual(R);
    const out = applyRegistrationMatrix(I4, T, o.referenceMatrix);
    expect([out[0][3], out[1][3]]).toEqual([5, 7]);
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

/** Controller + reference options wired the way SubjectRecap wires them ('main' = default reference). */
const rig = () => {
  FakeES.all = [];
  const post = vi.fn().mockResolvedValue({ data: { job_id: 'j', display_path: null } });
  let jobN = 0;
  post.mockImplementation(async (url: string) => (String(url).endsWith('/cancel')
    ? { data: { ok: true } } : { data: { job_id: `j${jobN++}`, display_path: null } }));
  const applied: Record<string, number[][]> = {};
  const c = new LiveRegistrationController({
    subject: 's', sessionId: 'x',
    applyAffine: (p, _i, a) => { applied[p] = a; },
    onChange: () => {}, schedule: () => 0, unschedule: () => {},
    start: (p) => startLiveRegistration(p, { post, EventSourceCtor: FakeES as any }),
  });
  const optsFor = (layer: string, ref: string | null) => referenceOptionsFor(layer, ref, 'main', (q) => c.getDisplayMatrix(q));
  const image = () => ({ getAffine: () => I4.map(r => r.slice()) });
  const done = (m: number[]) => FakeES.all[FakeES.all.length - 1].emit({ type: 'done', display_path: 'd', metric: -1, matrix: m });
  return { c, post, applied, optsFor, image, done };
};

describe('reference display matrix (star chains)', () => {
  it('(a) a cached (fast-path) starred reference supplies R @ M_cached', async () => {
    const { c, post, applied, optsFor, image, done } = rig();
    const Ma = tx(3, 0, 0);
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'a_live.nii.gz', registered: true, matrix: Ma } });
    c.attach('a', image(), await c.plan('a', optsFor('a', null)));
    expect(c.getDisplayMatrix('a')).toEqual(Ma);
    // B registered against starred A: backend gives M_b (B raw -> A raw); B lands at M_a @ M_b.
    const o = optsFor('b', 'a');
    expect(o).toEqual({ referencePath: 'a', referenceMatrix: Ma });
    c.attach('b', image(), await c.plan('b', o));
    done(tx(0, 2, 0));
    expect([applied.b[0][3], applied.b[1][3]]).toEqual([3, 2]);
  });

  it('(a) same-grid fast path under a starred reference records R; default reference records identity', async () => {
    const { c, post, image } = rig();
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'g', registered: false, matrix: null } });
    c.attach('g', image(), await c.plan('g'));
    expect(c.getDisplayMatrix('g')).toEqual(composeMatrices(null, null));
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'h', registered: false, matrix: null } });
    c.attach('h', image(), await c.plan('h', { referencePath: 'r', referenceMatrix: R }));
    expect(c.getDisplayMatrix('h')).toEqual(R);
  });

  it('(b) chained live references compose R_A @ M_B @ M_C', async () => {
    const { c, applied, optsFor, image, done } = rig();
    const Ma = tx(1, 0, 0); const Mb = tx(0, 2, 0); const Mc = tx(0, 0, 4);
    c.attach('a', image(), await c.plan('a', optsFor('a', null)));
    done(Ma);
    c.attach('b', image(), await c.plan('b', optsFor('b', 'a')));
    done(Mb);
    expect(c.getDisplayMatrix('b')).toEqual(composeMatrices(Ma, Mb));
    c.attach('c', image(), await c.plan('c', optsFor('c', 'b')));
    done(Mc);
    expect([applied.c[0][3], applied.c[1][3], applied.c[2][3]]).toEqual([1, 2, 4]);
    expect(c.getDisplayMatrix('c')).toEqual(composeMatrices(composeMatrices(Ma, Mb), Mc));
  });

  it('(b) a cached layer registered against a live-registered reference records R @ M_cached', async () => {
    const { c, post, optsFor, image, done } = rig();
    const Ma = tx(1, 0, 0); const Mb = tx(0, 5, 0);
    c.attach('a', image(), await c.plan('a', optsFor('a', null)));
    done(Ma);
    post.mockResolvedValueOnce({ data: { job_id: null, display_path: 'b_live', registered: true, matrix: Mb } });
    c.attach('b', image(), await c.plan('b', optsFor('b', 'a')));
    expect(c.getDisplayMatrix('b')).toEqual(composeMatrices(Ma, Mb));
  });

  it('(c) hiding the starred layer (forget) keeps its display matrix until the row leaves the rail', async () => {
    const { c, optsFor, image, done } = rig();
    const Ma = tx(1, 0, 0);
    c.attach('a', image(), await c.plan('a', optsFor('a', null)));
    done(Ma);
    c.forget('a');
    expect(c.getStates().a).toBeUndefined();
    expect(optsFor('b', 'a').referenceMatrix).toEqual(Ma);
    c.clearDisplay('a');
    expect(optsFor('b', 'a').referenceMatrix).toBeNull();
  });
});

describe('effectiveReference', () => {
  it('falls back to default when the star was removed', () => {
    expect(effectiveReference('b', ['a', 'b'], 'a')).toBe('b');
    expect(effectiveReference('b', ['a'], 'a')).toBe('a');
    expect(effectiveReference(null, ['a'], 'a')).toBe('a');
  });
});
