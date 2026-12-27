import { describe, expect, it } from 'vitest';
import { RoiHistory } from './roiHistory';

const u = (...v: number[]) => new Uint8Array(v);

describe('RoiHistory', () => {
  it('undoes and redoes through primed baseline', () => {
    const h = new RoiHistory();
    h.prime(u(0, 0));
    h.push(u(1, 0));
    h.push(u(1, 2));
    expect(Array.from(h.undo(u(1, 2))!)).toEqual([1, 0]);
    expect(Array.from(h.undo(u(1, 0))!)).toEqual([0, 0]);
    expect(h.undo(u(0, 0))).toBeNull();
    expect(Array.from(h.redo()!)).toEqual([1, 0]);
    expect(Array.from(h.redo()!)).toEqual([1, 2]);
    expect(h.redo()).toBeNull();
  });
  it('clears redo after a new push', () => {
    const h = new RoiHistory();
    h.prime(u(0));
    h.push(u(1));
    h.undo(u(1));
    h.push(u(2));
    expect(h.canRedo).toBe(false);
    expect(Array.from(h.undo(u(2))!)).toEqual([0]);
  });
  it('ignores unchanged pushes and prime when already primed', () => {
    const h = new RoiHistory();
    h.prime(u(0));
    h.prime(u(9));
    h.push(u(0));
    expect(h.size).toBe(1);
  });
  it('captures untracked edits on undo', () => {
    const h = new RoiHistory();
    h.prime(u(0));
    expect(Array.from(h.undo(u(5))!)).toEqual([0]);
    expect(Array.from(h.redo()!)).toEqual([5]);
  });
  it('caps entries and bytes', () => {
    const h = new RoiHistory(3, 1e9);
    h.prime(u(0));
    for (let i = 1; i < 10; i++) h.push(u(i));
    expect(h.size).toBe(3);
    const b = new RoiHistory(100, 4);
    b.prime(u(0, 0));
    for (let i = 1; i < 10; i++) b.push(u(i, i));
    expect(b.size).toBe(2);
  });
  it('resets on volume size change', () => {
    const h = new RoiHistory();
    h.prime(u(0, 0));
    h.push(u(1));
    expect(h.size).toBe(1);
    expect(h.canUndo).toBe(false);
  });
});
