import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// Ambient occlusion + soft shadow (lib/cineProgram.ts, baked by features/viewer/layerTextures.ts).
// They multiply colour only: never alpha, opacity or depth.
//  - AO off (strength 0) and HD off (the plain sampling) is a pixel-exact golden (SwiftShader project only).
//  - AO only ever darkens, leaves the background untouched, and is clearly visible.
//  - The bake runs when the layers / transfer function change, never per frame or per strength change;
//    a resection carve rebakes it.
// Same colour tolerance as the other 3D goldens, but not one pixel may differ.
const EXACT_3D = { threshold: 0.02, maxDiffPixelRatio: 0 };

for (const [c, theme] of [['case-a', 'light'], ['case-a', 'dark'], ['case-b', 'light'], ['case-b', 'dark']] as const) {
  test(`AO off and HD off golden render ${c} ${theme}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader renders');
    await openHarness(page, { case: c, preset: 'cinematic', view: 'render', theme });
    await page.evaluate(() => (window as any).__setCineParams({ ao: 0, shadow: 0, hd: 0 }));
    await expect(page).toHaveScreenshot(`ao-off-hd-off-${c}-${theme}.png`, EXACT_3D);
  });
}

const frame = (page: import('@playwright/test').Page) => page.evaluate(() => {
  const nv = (window as any).__nv;
  const gl = nv.gl as WebGL2RenderingContext;
  nv.drawScene();
  const { width: w, height: h } = gl.canvas;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let s = '';
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
  return btoa(s);
}).then(b => Buffer.from(b, 'base64'));

for (const id of ['cinematic']) {
  test(`AO and shadow only darken, never touch the background, and are clearly visible (${id})`, async ({ page }, info) => {
    await openHarness(page, { case: 'case-a', preset: id, view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
    await page.evaluate(() => (window as any).__setCineParams({ ao: 0, shadow: 0 }));
    const off = await frame(page);
    await page.evaluate(i => (window as any).__applyPreset(i), id);
    const on = await frame(page);
    expect(on.length).toBe(off.length);
    let brighter = 0, darker = 0, changedBg = 0, solid = 0;
    for (let i = 0; i < on.length; i += 4) {
      const d = (on[i] + on[i + 1] + on[i + 2]) - (off[i] + off[i + 1] + off[i + 2]);
      const bg = off[i] === off[0] && off[i + 1] === off[1] && off[i + 2] === off[2];
      if (bg) { if (d !== 0) changedBg++; continue; }
      solid++;
      if (d > 6) brighter++;
      if (d < -24) darker++;
    }
    expect(changedBg, 'background pixels changed').toBe(0);
    // Contrast is part of the preset, not of AO: compare AO off vs on at the same contrast.
    expect(brighter / solid, `${id}: share of pixels AO brightened`).toBeLessThan(0.002);
    expect(darker / solid, `${id}: share of pixels visibly darkened`).toBeGreaterThan(0.01);
  });
}

test('the AO bake runs on layer changes only, not per frame, strength change or rotation', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  const bakes = () => page.evaluate(() => (window as any).__cineHost().textures.stats.aoBakes as number);
  const first = await bakes();
  expect(first).toBeGreaterThanOrEqual(1);
  await page.evaluate(async () => {
    const nv = (window as any).__nv;
    for (let i = 0; i < 6; i++) {
      nv.setRenderAzimuthElevation(100 + i * 9, 20);
      (window as any).__setCineParams({ ao: 0.2 + i * 0.1, shadow: i * 0.1 });
      await new Promise(r => requestAnimationFrame(r));
    }
    (window as any).__setCineParams({ contrast: 1.5 });
  });
  expect(await bakes(), 'rotation / strength / contrast changes rebaked').toBe(first);
  await page.evaluate(() => { const nv = (window as any).__nv; nv.setOpacity(2, 0.4); nv.drawScene(); });
  await page.waitForTimeout(300); // opacity-driven rebakes are debounced (150 ms trailing)
  await page.evaluate(() => (window as any).__nv.drawScene());
  expect(await bakes(), 'an opacity change must rebake').toBeGreaterThan(first);
});

test('a resection carve rebakes the AO and the carved cavity is no longer occupied', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  const read = (f: [number, number, number]) => page.evaluate(([fx, fy, fz]) => {
    const t = (window as any).__cineHost().textures;
    const gl: WebGL2RenderingContext = (window as any).__nv.gl;
    const dims = t.structure.split('|')[0].split('x').map(Number);
    const half = dims.map((d: number) => Math.ceil(d / 2));
    const fb = gl.createFramebuffer();
    const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t.ao, 0, Math.floor(fz * half[2]));
    const px = new Uint8Array(4);
    gl.readPixels(Math.floor(fx * half[0]), Math.floor(fy * half[1]), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
    gl.deleteFramebuffer(fb);
    return px[0] / 255;
  }, f);
  const bakes = () => page.evaluate(() => (window as any).__cineHost().textures.stats.aoBakes as number);
  const at: [number, number, number] = [0.62, 0.5, 0.45];
  const before = await read(at);
  const n0 = await bakes();
  const carved = await page.evaluate(() => (window as any).__carveSphere(0.62, 0.5, 0.45, 16));
  expect(carved).toBeGreaterThan(1000);
  // Carve AO rebakes are trailing-debounced (150 ms) alongside the settled refine timer.
  await page.evaluate(() => (window as any).__cineHost().whenSettled());
  expect(await bakes()).toBeGreaterThan(n0);
  const after = await read(at);
  expect(before, 'inside the solid before the carve').toBeGreaterThan(0.5);
  expect(after, 'cavity after the carve').toBeLessThan(before - 0.3);
});
