import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResectionController } from './ResectionController';

vi.mock('../../lib/cineProgram', () => ({ markCineVolumeDirty: vi.fn() }));

const N = 16;
const idx = (x: number, y: number, z: number) => x + N * (y + N * z);
const live: any[] = [];
afterEach(() => { while (live.length) live.pop().dispose(); });

/** A NiiVue-like volume (img == x) plus a tract-like mesh, driven through the real controller and models. */
function setup() {
  const img = new Float32Array(N * N * N);
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) img[idx(x, y, z)] = x;
  const v: any = {
    id: 'a', img, toRAS: true, cal_min: 0, cal_max: 15, hdr: { dims: [3, N, N, N], pixDims: [1, 1, 1, 1] },
    dimsRAS: [3, N, N, N], permRAS: [1, 2, 3],
    mm2frac: (mm: number[]) => mm.map((c) => c / (N - 1)),
    frac2mm: (f: number[]) => f.map((c) => c * (N - 1)),
  };
  const mesh: any = { pts: Float32Array.from([9, 5, 5]), updateMesh: vi.fn() };
  const nv: any = { volumes: [v], meshes: [mesh], gl: {}, drawScene: vi.fn(), refreshLayers: vi.fn(), updateGLVolume: vi.fn() };
  const canvas: any = { addEventListener() {}, removeEventListener() {}, style: {}, parentElement: null };
  const c: any = new ResectionController(nv, canvas as HTMLCanvasElement);
  live.push(c);
  const model = c.ensureModelForVolume(v);
  return { c, v, nv, mesh, model, orig: img.slice() };
}

const nvRedraw = (c: any) => { c.nv.drawScene(); c.nv.updateGLVolume(); };
const displaceStroke = (c: any, at: [number, number, number], n = 12) => {
  c.session.beginStroke();
  for (let i = 0; i < n; i++) { c.session.sample({ center: at, mode: 'radial', force: 1, radius: 8 }); c.session.flush(); }
  const d = c.session.endStroke();
  c.displaceUndo.push(d); c.order.push('displace');
};
const carveStroke = (c: any, model: any, voxels: number[]) => {
  model.beginStroke();
  model.applyIndices(voxels);
  model.endStroke();
  c.order.push('carve');
};

describe('one chronological history across both tools', () => {
  it('undo reverts the last action of whichever tool, redo replays in order', () => {
    const { c, v, mesh, model, orig } = setup();
    carveStroke(c, model, [idx(2, 2, 2)]);                   // 1: carve
    displaceStroke(c, [5, 5, 5]);                              // 2: displace
    carveStroke(c, model, [idx(3, 3, 3)]);                     // 3: carve
    const shown = v.img.slice(), moved = mesh.pts[0];
    expect(c.hasUndo).toBe(true);

    c.undo();                                                  // reverts 3 (carve), displacement stays
    expect(model.mask[idx(3, 3, 3)]).toBe(0);
    expect(model.mask[idx(2, 2, 2)]).toBe(1);
    expect(mesh.pts[0]).toBeCloseTo(moved, 4);
    c.undo();                                                  // reverts 2 (displace)
    expect(mesh.pts[0]).toBeCloseTo(9, 3);
    expect(v.img[idx(9, 5, 5)]).toBe(orig[idx(9, 5, 5)]);
    expect(model.mask[idx(2, 2, 2)]).toBe(1);
    c.undo();                                                  // reverts 1
    expect(model.mask[idx(2, 2, 2)]).toBe(0);
    expect(c.hasUndo).toBe(false);

    c.redo(); c.redo(); c.redo();
    expect(model.mask[idx(2, 2, 2)]).toBe(1);
    expect(model.mask[idx(3, 3, 3)]).toBe(1);
    expect(mesh.pts[0]).toBeCloseTo(moved, 3);
    expect(v.img[idx(9, 5, 5)]).toBeCloseTo(shown[idx(9, 5, 5)], 3);
    expect(c.hasRedo).toBe(false);
  });

  it('a new action drops the redo of both tools', () => {
    const { c, model } = setup();
    displaceStroke(c, [5, 5, 5]);
    c.undo();
    expect(c.hasRedo).toBe(true);
    c.clearRedoHistory(); // what a mouse-down does
    expect(c.hasRedo).toBe(false);
    void model;
  });
});

describe('displacement is visual only', () => {
  it('exports and the plan mask see undisplaced data; the glass carve gets the displayed mask', () => {
    const { c, v, nv, model, orig } = setup();
    carveStroke(c, model, [idx(2, 2, 2)]);
    displaceStroke(c, [5, 5, 5]);
    expect(v.img.some((x: number, i: number) => x !== orig[i] && i !== idx(2, 2, 2))).toBe(true);
    const snap = c.snapshotDerivedVolume() as Float32Array;
    const expected = orig.slice(); expected[idx(2, 2, 2)] = model.vol.backgroundValue;
    expect(Array.from(snap)).toEqual(Array.from(expected));       // carved, not displaced
    // The mask the plan saves is in base space; the one the glass pass uses follows the warp.
    c.redraw();
    expect(nv.__meridianCarve.mask).toBe(c.session.displayedMask(model));
    expect(nv.__meridianCarve.mask).not.toBe(model.mask);
    expect(model.mask[idx(2, 2, 2)]).toBe(1);
  });

  it('carving after displacing writes the base-space mask and survives the rebuild', () => {
    const { c, v, model } = setup();
    displaceStroke(c, [8, 8, 8]);
    const d = idx(12, 8, 8);
    const from = Math.round(v.img[d]);
    expect(from).toBeLessThan(12);
    const set = c.session.indexSet([d]);
    model.beginStroke();
    c.session.applyBase(model, c.session.toBase(set));
    model.endStroke();
    c.session.rewarp(c.session.pad(set.box));
    c.syncDrawingLayer(); // mouse-up: rebuild every image from original + mask through the warp
    expect(model.mask[idx(from, 8, 8)]).toBe(1);
    expect(model.mask[d]).toBe(0);
    expect(v.img[d]).toBeLessThan(0);
  });

  it('leaving resection mode KEEPS the displacement (volumes, meshes, history); re-entering continues with it', () => {
    const { c, v, mesh, model, orig } = setup();
    carveStroke(c, model, [idx(2, 2, 2)]);
    displaceStroke(c, [5, 5, 5]);
    const shown = v.img.slice(), moved = mesh.pts[0];
    expect(moved).not.toBeCloseTo(9, 2);
    c.setEnabled(true);
    c.setEnabled(false);
    expect(c.session.active).toBe(true);
    expect(mesh.pts[0]).toBeCloseTo(moved, 5);
    expect(Array.from(v.img)).toEqual(Array.from(shown));
    expect(c.order).toEqual(['carve', 'displace']);
    // rotate-style redraws with the mode off do not revert anything
    nvRedraw(c);
    expect(mesh.pts[0]).toBeCloseTo(moved, 5);
    expect(Array.from(v.img)).toEqual(Array.from(shown));
    // re-entering: same field, same history, undo still works
    c.setEnabled(true);
    expect(c.session.active).toBe(true);
    c.undo();
    expect(mesh.pts[0]).toBeCloseTo(9, 3);
    expect(v.img[idx(9, 5, 5)]).toBe(orig[idx(9, 5, 5)]);
    c.setEnabled(false);
  });

  it('with the mode off, a swapped NiiVue image is re-warped, a new mesh is displaced, no rAF loop is left running idle', () => {
    const { c, v, nv, mesh } = setup();
    displaceStroke(c, [5, 5, 5]);
    c.setEnabled(true);
    c.setEnabled(false);
    const shown = v.img.slice();
    // NiiVue regenerated the image from the pristine data (new array identity)
    v.img = new Float32Array(N * N * N);
    for (let i = 0; i < v.img.length; i++) v.img[i] = i % N;
    c.watchdogTick();
    expect(Array.from(v.img)).toEqual(Array.from(shown));
    // a tract loaded later joins the warp
    const late: any = { pts: Float32Array.from([9, 5, 5]), updateMesh: vi.fn() };
    nv.meshes.push(late);
    c.watchdogTick();
    expect(late.pts[0]).toBeCloseTo(mesh.pts[0], 4);
    expect(late.updateMesh).toHaveBeenCalled();
  });

  it('the watchdog stops once the mode is off and nothing is carved or displaced', () => {
    const { c, mesh } = setup();
    c.setEnabled(true);
    expect(c.watchdogRaf).not.toBe(0);
    displaceStroke(c, [5, 5, 5]);
    c.setEnabled(false);
    c.watchdogTick();
    expect(c.watchdogNeeded()).toBe(true);
    c.reset();
    expect(c.watchdogNeeded()).toBe(false);
    expect(mesh.pts[0]).toBe(9);
  });

  it('a displacement whose background volume was replaced by another one is dropped, not applied to it', () => {
    const { c, v, nv, mesh } = setup();
    displaceStroke(c, [5, 5, 5]);
    nv.volumes = [{ ...v, id: 'other', img: new Float32Array(N * N * N) }];
    c.watchdogTick();
    expect(c.session.active).toBe(false);
    expect(mesh.pts[0]).toBe(9);
    expect(c.order).toEqual([]);
  });

  it('reset clears displacement, carve and history', () => {
    const { c, v, mesh, model, orig } = setup();
    carveStroke(c, model, [idx(2, 2, 2)]);
    displaceStroke(c, [5, 5, 5]);
    c.reset();
    expect(Array.from(v.img)).toEqual(Array.from(orig));
    expect(mesh.pts[0]).toBe(9);
    expect(c.hasUndo).toBe(false);
    expect(c.hasRedo).toBe(false);
  });
});
