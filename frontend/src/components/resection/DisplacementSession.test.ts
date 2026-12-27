import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisplacementSession } from './DisplacementSession';
import { DisplacementField } from './displacement';
import { VolumeResectionModel } from './VolumeResectionModel';
import type { VolumeRef } from './types';

const N = 16;
const idx = (x: number, y: number, z: number) => x + N * (y + N * z);

/** Fake volume on the shared grid (mm == voxel, shifted by `shift` mm). img(x,y,z) = x unless `labels`. */
function fake(opts: { labels?: boolean; shift?: number; perm?: Uint32Array } = {}) {
  const shift = opts.shift ?? 0;
  const n = N * N * N;
  const img = new Float32Array(n);
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    img[idx(x, y, z)] = opts.labels ? (x < 8 ? 1 : 2) : x;
  }
  const ras2nat = opts.perm ?? Uint32Array.from({ length: n }, (_, i) => i);
  const vol: VolumeRef = {
    id: 'v', dims: { nx: N, ny: N, nz: N }, pixDimsMm: [1, 1, 1],
    originalImg: img.slice(), liveImg: img, backgroundValue: -1e6, rasToNativeIndex: ras2nat,
    mm2frac: (mm) => [(mm[0] - shift) / (N - 1), (mm[1] - shift) / (N - 1), (mm[2] - shift) / (N - 1)],
    frac2mm: (f) => [f[0] * (N - 1) + shift, f[1] * (N - 1) + shift, f[2] * (N - 1) + shift],
  };
  return { v: { img, id: 'v' + Math.random() }, model: new VolumeResectionModel(vol), img, orig: img.slice() };
}

const make = (vols: ReturnType<typeof fake>[], meshes: any[] = []) => {
  const onWarped = vi.fn();
  const nv: any = { meshes, gl: {}, drawScene: vi.fn() };
  const session = new DisplacementSession({
    nv, mode: () => 'derivedVolume', onWarped,
    models: () => vols.map((f) => [f.v, f.model] as [any, VolumeResectionModel]),
    isNearest: (v) => v === vols[1]?.v,
  });
  return { session, onWarped, nv };
};

const push = (session: DisplacementSession, c: [number, number, number], n = 1, mode: 'radial' | 'smudge' = 'radial') => {
  for (let i = 0; i < n; i++) { session.sample({ center: c, mode, force: 1, radius: 8 }); session.flush(); }
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('DisplacementSession volumes', () => {
  it('warps same-grid volumes inside the pushed box only; labels stay labels; other grids are skipped', () => {
    const a = fake(), b = fake({ labels: true }), far = fake({ shift: 40 });
    const { session, onWarped } = make([a, b, far]);
    session.beginStroke();
    push(session, [8, 8, 8], 3);
    const box = onWarped.mock.calls[onWarped.mock.calls.length - 1][0];
    const outside = (x: number, y: number, z: number) => [0, 1, 2].some((ax, i) => [x, y, z][i] < box.min[ax] || [x, y, z][i] > box.max[ax]);
    let moved = 0;
    for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = idx(x, y, z);
      if (outside(x, y, z)) { expect(a.img[i]).toBe(a.orig[i]); expect(b.img[i]).toBe(b.orig[i]); }
      else if (a.img[i] !== a.orig[i]) moved++;
      expect([1, 2]).toContain(b.img[i]); // nearest: never an in-between label
    }
    expect(moved).toBeGreaterThan(0);
    expect(session.active).toBe(true);
    expect(session.has(far.model)).toBe(false);
    expect([...far.img].every((v, i) => v === far.orig[i])).toBe(true);
  });

  it('works with a native-order permutation', () => {
    const n = N * N * N;
    const rev = Uint32Array.from({ length: n }, (_, i) => n - 1 - i); // storage order reversed
    const f = fake({ perm: rev });
    const { session } = make([f]);
    const before = f.img.slice();
    session.beginStroke();
    push(session, [8, 8, 8], 2);
    expect(f.img.some((v, i) => v !== before[i])).toBe(true);
  });

  it('carving after displacing hits the tissue that is shown (base space), and the glass mask follows the display', () => {
    const a = fake();
    const { session } = make([a]);
    session.beginStroke();
    push(session, [8, 8, 8], 12);
    session.endStroke();
    // Display voxel right of the centre: it shows content from further left (intensity == original x).
    const dx = 12, d = idx(dx, 8, 8);
    const shownFrom = Math.round(a.img[d]);
    expect(shownFrom).toBeLessThan(dx); // pushed outward: the tissue shown here started nearer the centre
    const set = session.indexSet([d])!;
    a.model.beginStroke();
    const base = session.toBase(set);
    expect(base.length).toBeGreaterThan(0);
    expect(session.applyBase(a.model, base)).toBeGreaterThan(0);
    session.rewarp(session.pad(set.box));
    expect(base[0] % N).toBe(shownFrom);        // mask lives where the tissue originally was
    expect(a.model.mask[d]).toBe(0);            // ...not under the cursor
    expect(a.model.mask[base[0]]).toBe(1);
    expect(session.displayedMask(a.model)![d]).toBe(1); // glass carve is cut where it is displayed
    expect(a.img[d]).toBeLessThan(0);            // and the shown voxel is (almost) the sentinel, far below the intensity window
    expect(a.model.vol.liveImg).toBe(a.img);     // swap restored
  });

  it('snapshotBase returns the undisplaced carved tissue', () => {
    const a = fake();
    const { session } = make([a]);
    session.beginStroke();
    push(session, [8, 8, 8], 3);
    const snap = session.snapshotBase(a.model) as Float32Array;
    expect(snap.every((v, i) => v === a.orig[i])).toBe(true);
    expect(a.img.some((v, i) => v !== snap[i])).toBe(true);
  });

  it('rebuild restores the warp after NiiVue rewrote the image, repair notices it', () => {
    const a = fake();
    const { session } = make([a]);
    session.beginStroke();
    push(session, [8, 8, 8], 3);
    const shown = a.img.slice();
    a.img.set(a.orig); // NiiVue regenerated v.img
    expect(session.repair()).toBe(true);
    expect(a.img).toEqual(shown);
    expect(session.repair()).toBe(false);
  });
});

describe('DisplacementSession meshes', () => {
  const mk = () => ({ pts: Float32Array.from([9, 5, 5, 15, 15, 15]), updateMesh: vi.fn() });

  it('moves points near the push, leaves far ones, and restores on undo, redo and reset', () => {
    const mesh = mk();
    const a = fake();
    const { session } = make([a], [mesh]);
    session.beginStroke();
    push(session, [5, 5, 5], 12);
    const delta = session.endStroke()!;
    const moved = mesh.pts.slice();
    expect(moved[0]).toBeGreaterThan(9.5);          // pushed away from the brush centre
    moved.slice(3).forEach((v) => expect(v).toBeCloseTo(15, 4));
    expect(mesh.updateMesh).toHaveBeenCalled();
    session.undo(delta);
    expect(mesh.pts[0]).toBeCloseTo(9, 2);
    session.redo(delta);
    expect(mesh.pts[0]).toBeCloseTo(moved[0], 3);
    session.reset();
    expect(Array.from(mesh.pts)).toEqual([9, 5, 5, 15, 15, 15]);
    expect(session.active).toBe(false);
  });

  it('re-snapshots a mesh whose points were rebuilt elsewhere instead of overwriting the edit', () => {
    const mesh = mk();
    const { session } = make([fake()], [mesh]);
    session.beginStroke();
    push(session, [5, 5, 5], 12);
    session.endStroke();
    mesh.pts = Float32Array.from([15, 15, 15, 9, 5, 5]); // e.g. tract editor rebuilt it with different streamlines
    session.watchMeshes();
    mesh.pts.slice(0, 3).forEach((v) => expect(v).toBeCloseTo(15, 4));
    expect(mesh.pts[3]).toBeGreaterThan(9.5);
    session.reset();
    expect(Array.from(mesh.pts)).toEqual([15, 15, 15, 9, 5, 5]); // restored to what the editor produced
  });
});

describe('DisplacementSession frame coalescing', () => {
  const frames: (() => void)[] = [];
  const stubRaf = () => vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { frames.push(fn); return frames.length; });
  const run = () => frames.splice(0).forEach((f) => f());

  it('runs one push and one warp per frame however many samples arrive', () => {
    stubRaf();
    const a = fake();
    const { session, onWarped } = make([a]);
    const pushSpy = vi.spyOn(DisplacementField.prototype, 'push');
    const warpSpy = vi.spyOn(DisplacementField.prototype, 'warpInto');
    session.beginStroke();
    for (let i = 0; i < 5; i++) session.sample({ center: [8 + i * 0.1, 8, 8], mode: 'radial', force: 1, radius: 4 });
    expect(pushSpy).not.toHaveBeenCalled();
    run();
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(warpSpy).toHaveBeenCalledTimes(2); // the volume + the displayed mask
    expect(onWarped).toHaveBeenCalledTimes(1);
    run(); // nothing queued
    expect(pushSpy).toHaveBeenCalledTimes(1);
  });

  it('smudge direction covers the travel across skipped samples', () => {
    stubRaf();
    const { session } = make([fake()]);
    const pushSpy = vi.spyOn(DisplacementField.prototype, 'push');
    session.beginStroke();
    session.sample({ center: [6, 8, 8], mode: 'smudge', force: 1, radius: 4 });
    run(); // first frame only records the start
    expect(pushSpy).not.toHaveBeenCalled();
    for (const x of [7, 8, 9]) session.sample({ center: [x, 8, 8], mode: 'smudge', force: 1, radius: 4 });
    run();
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy.mock.calls[0][0].direction).toEqual([3, 0, 0]);
  });
});
