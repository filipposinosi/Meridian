import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// 3D clip plane (ClipPlaneToggle -> nv.setClipPlane([depth, azimuth, elevation])). Property gates, no goldens:
// the volume loses its top half, tracts stay whole, and a camera inside the volume still draws.
// Axial at 50 % is [0, 0, 90]; "off" is [2, 0, 0] (see features/viewer/clipPlane.ts).
const AXIAL_50 = [0, 0, 90];
const OFF = [2, 0, 0];

// Draw and read back in ONE task (the drawing buffer is cleared once presented).
// Returns the vertical extent (lo..hi rows) and coverage of everything that differs from the backdrop.
async function extent(page: import('@playwright/test').Page, clip: number[], scale = 1) {
  return page.evaluate(([c, z]) => {
    const nv = (window as any).__nv;
    nv.setRenderAzimuthElevation(0, 0); // side-on: an axial cut is a horizontal edge
    nv.setScale(z);
    for (const m of nv.meshes) m.visible = false; // tracts are never clipped: measure the volume alone
    nv.opts.isClipAllVolumes = true; // what ClipPlaneToggle sets while a plane is on
    nv.setClipPlane(c);
    nv.drawScene();
    const gl = nv.gl as WebGL2RenderingContext;
    const { width: w, height: h } = gl.canvas;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const bg = [nv.opts.backColor[0], nv.opts.backColor[1], nv.opts.backColor[2]].map((v: number) => Math.round(v * 255));
    let on = 0;
    let lo = h; // readPixels rows run bottom-up: lo is the lowest screen row with volume, hi the highest
    let hi = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]) > 24) {
          on++;
          if (y > hi) hi = y;
          if (y < lo) lo = y;
        }
      }
    }
    return { covered: on / (w * h), lo, hi };
  }, [clip, scale] as [number[], number]);
}

const litTract = (b64: string) => {
  const px = Buffer.from(b64, 'base64');
  let n = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2]) n++;
  return n;
};

for (const preset of ['planning-safe', 'cinematic']) {
  test(`${preset}: an axial clip at 50 % removes the top half of the volume`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    const full = await extent(page, OFF);
    const cut = await extent(page, AXIAL_50);
    const fullH = full.hi - full.lo;
    expect(fullH, 'volume visible before the clip').toBeGreaterThan(50);
    // Rows run bottom-up (y = 0 is the bottom of the screen): the lowest edge stays, the top comes down.
    expect(Math.abs(cut.lo - full.lo), 'bottom of the volume stays put').toBeLessThanOrEqual(2);
    expect(full.hi - cut.hi, 'the top moves down by roughly half the height').toBeGreaterThan(fullH * 0.3);
    expect(cut.covered, 'less of the screen is volume').toBeLessThan(full.covered * 0.85);
    // Turning it off restores the full extent.
    const back = await extent(page, OFF);
    expect(back.hi).toBe(full.hi);
    expect(back.covered).toBeCloseTo(full.covered, 3);
  });

  test(`${preset}: tracts stay drawn across the cut`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    await page.evaluate(() => (window as any).__nv.setRenderAzimuthElevation(0, 0));
    const base = litTract(await page.evaluate(() => (window as any).__tractPixels() as string));
    expect(base, 'tract fixture visible').toBeGreaterThan(100);
    await page.evaluate((c) => (window as any).__nv.setClipPlane(c), AXIAL_50);
    const clipped = litTract(await page.evaluate(() => (window as any).__tractPixels() as string));
    // __tractPixels draws the volume depth-only: a cut volume occludes less, so tract pixels can only grow.
    expect(clipped, 'a clip never removes tract fragments').toBeGreaterThanOrEqual(base);
  });

  test(`${preset}: a camera inside the volume still draws with the clip on`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    const s = await extent(page, AXIAL_50, 8);
    expect(s.covered, 'not blank').toBeGreaterThan(0.2);
  });
}
