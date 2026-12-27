import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// Resection carve under the illuminated (lit) ray caster. NiiVue 0.69 never binds the lit
// shaders' `drawing` sampler (its uniform scan keeps only the last name of
// `uniform highp sampler3D drawing, gradient;`), so with a drawing bitmap allocated, which
// resection does, the overlay pass read volume texels as drawing labels: random colours.
// Fixed in lib/viewerDepth.ts (bindDrawingSampler).
//
// Metrics are computed on the 3D canvas and compared with the planning-safe carve of the
// same scene (the reference render):
//  - roughness: share of pixels whose 3x3 neighbourhood spans > 96 in some channel. Shading is
//    smooth and the scene has few hard edges, so a lit render must not be rougher than
//    the plain one; per-voxel random colours push it from ~1% to tens of percent.
//  - colour entropy: Shannon entropy (bits) of the 4-bit-per-channel histogram. Noise spreads
//    mass over thousands of bins; the shaded scene stays within a few bits of the plain one.
//  - silhouette IoU: occupancy (pixel differs from the background colour) is shading-independent.
//  - tract visibility: depth-only probe, byte-identical to planning-safe.
const SHADED = ['cinematic'] as const;

interface Shot { w: number; h: number; px: Uint8Array }

async function shot(page: import('@playwright/test').Page): Promise<Shot> {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const r = await page.evaluate(() => {
    const nv = (window as any).__nv;
    const gl = nv.gl as WebGL2RenderingContext;
    nv.drawScene();
    const { width: w, height: h } = gl.canvas;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let s = '';
    for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return { w, h, b64: btoa(s) };
  });
  return { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.b64, 'base64')) };
}

function roughness({ w, h, px }: Shot): number {
  let rough = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    for (let c = 0; c < 3; c++) {
      let lo = 255, hi = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const v = px[((y + dy) * w + x + dx) * 4 + c];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > 96) { rough++; break; }
    }
  }
  return rough / ((w - 2) * (h - 2));
}

function entropy({ w, h, px }: Shot): number {
  const bins = new Map<number, number>();
  for (let i = 0; i < w * h * 4; i += 4) {
    const k = ((px[i] >> 4) << 8) | ((px[i + 1] >> 4) << 4) | (px[i + 2] >> 4);
    bins.set(k, (bins.get(k) ?? 0) + 1);
  }
  let e = 0;
  for (const n of bins.values()) e -= (n / (w * h)) * Math.log2(n / (w * h));
  return e;
}

function occupancy({ w, h, px }: Shot): Uint8Array {
  const out = new Uint8Array(w * h);
  const [br, bg, bb] = [px[0], px[1], px[2]]; // corner = background colour
  for (let i = 0; i < w * h; i++) {
    out[i] = Math.abs(px[i * 4] - br) + Math.abs(px[i * 4 + 1] - bg) + Math.abs(px[i * 4 + 2] - bb) > 12 ? 1 : 0;
  }
  return out;
}

function iou(a: Uint8Array, b: Uint8Array): number {
  let both = 0, either = 0;
  for (let i = 0; i < a.length; i++) { if (a[i] && b[i]) both++; if (a[i] || b[i]) either++; }
  return both / either;
}

const tractPixels = async (page: import('@playwright/test').Page) =>
  Buffer.from(await page.evaluate(() => (window as any).__tractPixels() as string), 'base64');

for (const theme of ['light', 'dark'] as const) {
  test(`resection carve under lit presets is shading-only ${theme}`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', view: 'render', theme, preset: 'planning-safe' });
    const carved = await page.evaluate(() => (window as any).__carveSphere(0.62, 0.5, 0.45, 16));
    expect(carved, 'carve removed voxels').toBeGreaterThan(1000);
    const ref = await shot(page);
    const refRough = roughness(ref);
    const refEntropy = entropy(ref);
    const refOcc = occupancy(ref);
    const refTract = await tractPixels(page);
    expect(refRough, 'planning-safe reference is smooth').toBeLessThan(0.02);

    for (const id of SHADED) {
      await page.evaluate(i => (window as any).__applyPreset(i), id);
      const s = await shot(page);
      const rough = roughness(s);
      const ent = entropy(s);
      const sil = iou(occupancy(s), refOcc);
      expect(rough, `${id} roughness ${rough} vs planning-safe ${refRough}`).toBeLessThan(refRough + 0.01);
      expect(ent, `${id} colour entropy ${ent} vs planning-safe ${refEntropy}`).toBeLessThan(refEntropy + 2);
      // Occupancy is only shading-independent against a light backdrop: on the dark one the
      // plain render's dim anatomy is itself near the background colour.
      if (theme === 'light') expect(sil, `${id} silhouette IoU`).toBeGreaterThan(0.97);
      console.log(`[carve ${theme}] ${id}: roughness ${rough.toFixed(4)} (ref ${refRough.toFixed(4)}) entropy ${ent.toFixed(2)} (ref ${refEntropy.toFixed(2)}) IoU ${sil.toFixed(4)}`);
      const tract = await tractPixels(page);
      expect(tract.equals(refTract), `${id} tract visibility after carve`).toBe(true);
      await page.evaluate(i => (window as any).__applyPreset(i), 'planning-safe');
    }
  });
}

// Under the cinematic look a carve must repack the carved layer's values (NiiVue's own layer refreshes do not).
test('a carve under the cinematic look repacks the carved layer', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', preset: 'cinematic' });
  const writes = () => page.evaluate(() => { const nv = (window as any).__nv; nv.drawScene(); return [...nv.__meridianCine.textures.stats.channelWrites]; });
  const before = (await writes()).length;
  await page.evaluate(() => (window as any).__carveSphere(0.62, 0.5, 0.45, 16, false));
  expect((await writes()).slice(before)).toContain(0);
});
