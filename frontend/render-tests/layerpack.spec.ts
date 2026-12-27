import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// The value pack is built on the GPU (permuted layer uploaded in its own grid, resampled into one
// channel through NiiVue's overlay affine). The CPU implementations (layerTextures.ts, layerOracle.ts) are the oracle.
const TOL = 5e-3; // half-float storage of values up to 4

test('GPU value pack matches the CPU oracle on the oblique-affine case', async ({ page }) => {
  await openHarness(page, { case: 'case-c', view: 'render', theme: 'light', preset: 'cinematic' });
  const r = await page.evaluate(async () => {
    const lt: any = await import('/src/features/viewer/layerTextures.ts');
    const oracle: any = await import('/render-tests/layerOracle.ts');
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    const tex = host.textures;
    const layers = lt.selectCineLayers(nv);
    const dims = nv.volumes[0].dimsRAS.slice(1, 4);
    return layers.map((l: any, c: number) => {
      const own = lt.permuteToRAS(l);
      const cpu = oracle.resampleToBackground(own, dims, l.index === 0 ? null : lt.overlayAffine(nv, l.volume), l.discrete);
      const gpu = oracle.readChannel(nv.gl, tex, c);
      let max = 0, nonzero = 0;
      for (let i = 0; i < cpu.length; i++) { max = Math.max(max, Math.abs(cpu[i] - gpu[i])); if (cpu[i] > 0.01) nonzero++; }
      return { index: l.index, max, nonzero, n: cpu.length };
    });
  });
  expect(r.length).toBeGreaterThanOrEqual(2);
  for (const l of r) {
    expect(l.nonzero, `layer ${l.index} has content`).toBeGreaterThan(100);
    expect(l.max, `layer ${l.index} GPU vs CPU`).toBeLessThan(TOL);
  }
});

test('GPU resample matches the CPU oracle for a scaled, shifted, different-size grid', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', preset: 'cinematic' });
  const r = await page.evaluate(async () => {
    const oracle: any = await import('/render-tests/layerOracle.ts');
    const gl = (window as any).__nv.gl;
    const tex = (window as any).__cineHost().textures;
    const dims: [number, number, number] = (window as any).__nv.volumes[0].dimsRAS.slice(1, 4);
    const src = { dims: [20, 14, 17] as [number, number, number], data: new Float32Array(20 * 14 * 17) };
    for (let i = 0; i < src.data.length; i++) src.data[i] = (i % 20) / 20 + ((i * 7) % 5) / 10;
    const labels = { dims: src.dims, data: src.data.map((v: number) => Math.floor(v * 3)) };
    // bg fraction -> layer fraction: scale 0.8 about a shifted origin, with a small axis mix.
    const m = [0.8, 0.05, 0, 0.1, 0, 0.9, 0.02, 0.05, 0, 0, 0.7, 0.2];
    const out: Record<string, number> = {};
    for (const [name, data, discrete] of [['linear', src, false], ['nearest', labels, true]] as const) {
      tex.resampleInto(1, data.data, data.dims, m, discrete, dims);
      const gpu = oracle.readChannel(gl, tex, 1);
      const cpu = oracle.resampleToBackground(data, dims, m, discrete);
      let max = 0, bad = 0;
      for (let i = 0; i < cpu.length; i++) { const d = Math.abs(cpu[i] - gpu[i]); max = Math.max(max, d); if (d > 5e-3) bad++; }
      out[`${name}Max`] = max;
      out[`${name}BadFraction`] = bad / cpu.length;
    }
    return out;
  });
  expect(r.linearMax).toBeLessThan(TOL);
  // nearest differs only on exact voxel-boundary ties
  expect(r.nearestBadFraction).toBeLessThan(0.01);
});

test('GPU box resample equals the full resample inside the box and leaves the rest alone', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', preset: 'cinematic' });
  const r = await page.evaluate(async () => {
    const oracle: any = await import('/render-tests/layerOracle.ts');
    const gl = (window as any).__nv.gl;
    const tex = (window as any).__cineHost().textures;
    const dims: [number, number, number] = (window as any).__nv.volumes[0].dimsRAS.slice(1, 4);
    const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
    const data = new Float32Array(dims[0] * dims[1] * dims[2]).map((_, i) => ((i * 13) % 17) / 17);
    tex.resampleInto(1, data, dims, id, false, dims);
    const box = { min: [3, 4, 5], max: [dims[0] - 4, dims[1] - 6, dims[2] - 7] };
    const bd: [number, number, number] = [box.max[0] - box.min[0] + 1, box.max[1] - box.min[1] + 1, box.max[2] - box.min[2] + 1];
    const edited = data.slice();
    const sub = new Float32Array(bd[0] * bd[1] * bd[2]);
    let o = 0;
    for (let z = box.min[2]; z <= box.max[2]; z++) for (let y = box.min[1]; y <= box.max[1]; y++) for (let x = box.min[0]; x <= box.max[0]; x++) {
      const i = x + dims[0] * (y + dims[1] * z);
      edited[i] = 0.5; sub[o++] = 0.5;
    }
    tex.resampleInto(1, sub, bd, id, false, dims, box);
    const gpu = oracle.readChannel(gl, tex, 1);
    const cpu = oracle.resampleToBackground({ dims, data: edited }, dims, id, false);
    let max = 0;
    for (let i = 0; i < cpu.length; i++) max = Math.max(max, Math.abs(cpu[i] - gpu[i]));
    return { max };
  });
  expect(r.max).toBeLessThan(TOL);
});
