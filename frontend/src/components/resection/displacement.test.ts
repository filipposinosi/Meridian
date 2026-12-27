import { describe, it, expect } from 'vitest';
import { DisplacementField } from './displacement';

const dims = { nx: 32, ny: 32, nz: 32 };
const idx = (x: number, y: number, z: number) => x + 32 * (y + 32 * z);
const fullBox = { min: [0, 0, 0] as [number, number, number], max: [31, 31, 31] as [number, number, number] };

function dot(x: number, y: number, z: number) {
  const a = new Float32Array(32 ** 3);
  a[idx(x, y, z)] = 100;
  return a;
}
function com(a: Float32Array, axis: number) {
  let s = 0, t = 0;
  for (let i = 0; i < a.length; i++) {
    if (!a[i]) continue;
    const c = [i % 32, Math.floor(i / 32) % 32, Math.floor(i / 1024)][axis];
    s += a[i] * c; t += a[i];
  }
  return s / t;
}

describe('DisplacementField', () => {
  it('zero field copies orig exactly', () => {
    const f = new DisplacementField(dims);
    const orig = Float32Array.from({ length: 32 ** 3 }, (_, i) => (i * 7) % 13);
    const out = new Float32Array(orig.length);
    f.warpInto(orig, out, fullBox, { interp: 'linear' });
    expect(out).toEqual(orig);
    expect(f.isEmpty).toBe(true);
    expect(f.bytes).toBe(0);
  });

  it('radial push moves content away from the centre', () => {
    const f = new DisplacementField(dims);
    const orig = dot(18, 16, 16);
    const box = f.push({ center: [16, 16, 16], radius: 8, force: 1, mode: 'radial' })!;
    const out = new Float32Array(orig.length);
    f.warpInto(orig, out, box, { interp: 'linear' });
    expect(com(out, 0)).toBeGreaterThan(18.2);
    expect(Math.abs(com(out, 1) - 16)).toBeLessThan(0.01);
    expect(f.bytes).toBeGreaterThan(0);
  });

  it('smudge moves along the direction', () => {
    const f = new DisplacementField(dims);
    const orig = dot(16, 16, 16);
    const box = f.push({ center: [16, 16, 16], radius: 8, force: 1, mode: 'smudge', direction: [0, 2, 0] })!;
    const out = new Float32Array(orig.length);
    f.warpInto(orig, out, box, { interp: 'linear' });
    expect(com(out, 1)).toBeGreaterThan(16.3);
    expect(Math.abs(com(out, 0) - 16)).toBeLessThan(0.01);
  });

  it('force 0 changes nothing; force scales monotonically', () => {
    const f0 = new DisplacementField(dims);
    expect(f0.push({ center: [16, 16, 16], radius: 8, force: 0, mode: 'radial' })).toBeNull();
    expect(f0.isEmpty).toBe(true);
    let last = 0;
    for (const force of [0.1, 0.3, 0.6, 1]) {
      const f = new DisplacementField(dims);
      f.push({ center: [16, 16, 16], radius: 8, force, mode: 'radial' });
      const m = f.displacementAt([19, 16, 16])[0];
      expect(m).toBeGreaterThan(last);
      last = m;
    }
  });

  it('nearest keeps label values and writes stay in box', () => {
    const f = new DisplacementField(dims);
    const orig = new Uint8Array(32 ** 3);
    for (let i = 0; i < orig.length; i++) orig[i] = [0, 3, 7][i % 3];
    const box = f.push({ center: [16, 16, 16], radius: 5, force: 1, mode: 'radial' })!;
    const out = new Uint8Array(orig.length).fill(255);
    f.warpInto(orig, out, box, { interp: 'nearest' });
    for (let z = 0; z < 32; z++) for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const v = out[idx(x, y, z)];
      const inside = x >= box.min[0] && x <= box.max[0] && y >= box.min[1] && y <= box.max[1] && z >= box.min[2] && z <= box.max[2];
      if (inside) expect([0, 3, 7]).toContain(v); else expect(v).toBe(255);
    }
  });

  it('integer linear output is rounded', () => {
    const f = new DisplacementField(dims);
    const orig = new Int16Array(32 ** 3).fill(10);
    const box = f.push({ center: [16, 16, 16], radius: 6, force: 1, mode: 'radial' })!;
    const out = new Int16Array(orig.length);
    f.warpInto(orig, out, box, { interp: 'linear' });
    expect(out[idx(16, 16, 16)]).toBe(10);
  });

  it('forwardPoint inverts the warp', () => {
    const f = new DisplacementField(dims);
    f.push({ center: [16, 16, 16], radius: 8, force: 1, mode: 'radial' });
    f.push({ center: [14, 17, 16], radius: 6, force: 0.8, mode: 'smudge', direction: [2, -1, 1] });
    let seed = 1;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 50; n++) {
      const p: [number, number, number] = [10 + rnd() * 12, 10 + rnd() * 12, 10 + rnd() * 12];
      const x = f.forwardPoint(p);
      const u = f.displacementAt(x);
      for (let a = 0; a < 3; a++) expect(Math.abs(x[a] - u[a] - p[a])).toBeLessThan(0.05);
    }
    const buf = new Float32Array([16, 16, 16, 99, 12, 13, 14, 99]);
    f.forwardPoints(buf, 4);
    expect(buf[3]).toBe(99);
    expect(buf[0]).not.toBe(16);
  });

  it('undo restores exactly, redo reapplies, reset empties', () => {
    const f = new DisplacementField(dims);
    f.push({ center: [10, 10, 10], radius: 5, force: 1, mode: 'radial' });
    const snap = (p: [number, number, number]) => f.displacementAt(p);
    const base = snap([11, 10, 10]);
    f.beginStroke();
    f.push({ center: [12, 10, 10], radius: 5, force: 1, mode: 'radial' });
    f.push({ center: [20, 20, 20], radius: 5, force: 1, mode: 'smudge', direction: [1, 1, 0] });
    const delta = f.endStroke()!;
    const after = snap([11, 10, 10]);
    const far = snap([20, 20, 20]);
    expect(after).not.toEqual(base);
    f.undo(delta);
    expect(snap([11, 10, 10])).toEqual(base);
    expect(snap([20, 20, 20])).toEqual([0, 0, 0]);
    f.redo(delta);
    expect(snap([11, 10, 10])).toEqual(after);
    expect(snap([20, 20, 20])).toEqual(far);
    expect(f.endStroke()).toBeNull();
    expect(f.reset()).toEqual(fullBox);
    expect(f.isEmpty).toBe(true);
    expect(f.reset()).toBeNull();
  });

  it('keeps the Jacobian bounded under repeated strong pushes', () => {
    const f = new DisplacementField(dims);
    for (let i = 0; i < 40; i++) f.push({ center: [16, 16, 16], radius: 6, force: 1, mode: 'radial' });
    for (let n = 0; n < 20; n++) {
      const p: [number, number, number] = [10 + n * 0.5, 16, 16];
      const q = f.forwardPoint(p);
      expect(Math.abs(q[0] - f.displacementAt(q)[0] - p[0])).toBeLessThan(0.05);
    }
  });

  it('tiny brush (radius < 2) still moves content', () => {
    for (const radius of [0.5, 1, 1.9]) {
      const f = new DisplacementField(dims);
      const orig = dot(17, 16, 16);
      const box = f.push({ center: [16, 16, 16], radius, force: 1, mode: 'radial' })!;
      const out = new Float32Array(orig.length);
      f.warpInto(orig, out, box, { interp: 'linear' });
      expect(com(out, 0)).toBeGreaterThan(17.003);
    }
  });

  it('stores the field at half resolution', () => {
    const f = new DisplacementField({ nx: 256, ny: 256, nz: 256 });
    f.push({ center: [128, 128, 128], radius: 10, force: 1, mode: 'radial' });
    expect(f.bytes).toBe(3 * 4 * 128 ** 3);
  });

  it('perf: 30-voxel-radius push + warp on 256^3 (median of 5)', () => {
    const f = new DisplacementField({ nx: 256, ny: 256, nz: 256 });
    const orig = new Uint8Array(256 ** 3), out = new Uint8Array(256 ** 3);
    f.push({ center: [100, 128, 128], radius: 30, force: 0.5, mode: 'radial' }); // warm + allocate
    const runs: number[] = [];
    for (let r = 0; r < 5; r++) {
      const t0 = performance.now();
      const box = f.push({ center: [128, 128, 128], radius: 30, force: 0.2, mode: 'radial' })!;
      f.warpInto(orig, out, box, { interp: 'linear' });
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    console.log(`push+warp r=30 on 256^3: median ${runs[2].toFixed(1)} ms (min ${runs[0].toFixed(1)})`);
    // Generous: CI runs under coverage with parallel workers (326 ms seen); isolated target is well under 30 ms.
    expect(runs[2]).toBeLessThan(1000);
  });
});
