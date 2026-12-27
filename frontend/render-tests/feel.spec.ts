import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// The 3D feel sliders (specular, rim, depth cue, exposure) shade colour only: never alpha, never depth.
const MAX = { specular: 1, rim: 1, depthCue: 1, exposure: 2 };
const DEFAULTS = { specular: 0, rim: 0, depthCue: 0, exposure: 1 };

type P = import('@playwright/test').Page;
const set = (page: P, p: Record<string, number>) => page.evaluate(q => (window as any).__setCineParams(q), p);
const tractPixels = async (page: P) => Buffer.from(await page.evaluate(() => (window as any).__tractPixels() as string), 'base64');
// Draws the view over a transparent background and returns the canvas pixels, so the alpha channel is the render's own.
const frame = async (page: P) => Buffer.from(await page.evaluate(() => {
  const nv = (window as any).__nv;
  nv.opts.backColor = [nv.opts.backColor[0], nv.opts.backColor[1], nv.opts.backColor[2], 0];
  nv.drawScene();
  const gl = nv.gl as WebGL2RenderingContext;
  const { width: w, height: h } = gl.canvas;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let s = '';
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
  return btoa(s);
}), 'base64');

test('max feel sliders change colour only: alpha identical, tract visibility identical, depth cue visible', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  const base = await frame(page);
  await set(page, { ...MAX, depthCue: 0 });
  const noCue = await frame(page);
  await set(page, MAX);
  const max = await frame(page);
  expect(max.length).toBe(base.length);
  let colour = 0, cue = 0, alpha = 0, lit = 0;
  for (let i = 0; i < base.length; i += 4) {
    if (base[i + 3] !== max[i + 3]) alpha++;
    if (base[i + 3] > 0) lit++;
    if (base[i] !== max[i] || base[i + 1] !== max[i + 1] || base[i + 2] !== max[i + 2]) colour++;
    if (noCue[i] !== max[i] || noCue[i + 1] !== max[i + 1] || noCue[i + 2] !== max[i + 2]) cue++;
  }
  expect(lit, 'something is drawn').toBeGreaterThan(1000);
  expect(alpha, 'alpha channel changed').toBe(0);
  expect(colour, 'max sliders changed nothing').toBeGreaterThan(1000);
  expect(cue, 'depth cue changed nothing').toBeGreaterThan(100);

  // Tract visibility (depth) gate against planning-safe, at max sliders.
  await set(page, DEFAULTS);
  await page.evaluate(() => (window as any).__applyPreset('planning-safe'));
  const safe = await tractPixels(page);
  await page.evaluate(() => (window as any).__applyPreset('cinematic'));
  await set(page, MAX);
  const shaded = await tractPixels(page);
  expect(shaded.equals(safe), 'tract pixels changed with max sliders').toBe(true);
});
