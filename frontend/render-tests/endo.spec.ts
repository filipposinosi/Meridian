import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import { openHarness } from './harness';

// Endoscope camera: unlimited 3D zoom, the camera may sit INSIDE the volume box (and inside a
// carved cavity). NiiVue 0.69 rasterises the box's entry faces, which the eye plane clips once
// it is inside, so the render went blank past ~5x. Gate: the render stays filled at any zoom,
// in both looks. Outside-volume byte identity is the golden suite's job.
const OUT = process.env.ENDO_OUT;

// Draw and read back in ONE task: the drawing buffer is cleared once the frame is presented.
async function covered(page: import('@playwright/test').Page, zoom: number, shotName?: string) {
  const r = await page.evaluate((z) => {
    const nv = (window as any).__nv;
    nv.setScale(z);
    nv.drawScene();
    const gl = nv.gl as WebGL2RenderingContext;
    const { width: w, height: h } = gl.canvas;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const bg = [nv.opts.backColor[0], nv.opts.backColor[1], nv.opts.backColor[2]].map((v: number) => Math.round(v * 255));
    let on = 0;
    let luma = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (Math.abs(px[i] - bg[0]) + Math.abs(px[i + 1] - bg[1]) + Math.abs(px[i + 2] - bg[2]) > 24) on++;
      luma += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    }
    // Texture: luma variance and a count of strong neighbour steps (a flat fill has neither).
    const L = (i: number) => 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    const mean = luma / (w * h);
    let varSum = 0;
    let edges = 0;
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      const l = L(i);
      varSum += (l - mean) ** 2;
      if (Math.abs(l - L(i + 4)) > 12 || Math.abs(l - L(i + w * 4)) > 12) edges++;
    }
    return { covered: on / (w * h), meanLuma: mean, lumaStd: Math.sqrt(varSum / (w * h)), edges, png: (gl.canvas as HTMLCanvasElement).toDataURL('image/png') };
  }, zoom);
  if (OUT && shotName) fs.writeFileSync(`${OUT}/${shotName}.png`, Buffer.from(r.png.split(',')[1], 'base64'));
  return { covered: r.covered, meanLuma: r.meanLuma, lumaStd: r.lumaStd, edges: r.edges };
}

for (const preset of ['planning-safe', 'cinematic']) {
  test(`${preset}: render never goes blank as the camera enters the volume`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    for (const zoom of [1, 3, 5, 8, 20, 60]) {
      const s = await covered(page, zoom, `sweep-${preset}-${zoom}`);
      console.log(preset, 'zoom', zoom, JSON.stringify(s));
      // The phantom fills the view once the zoom passes ~3x; 8x and beyond used to be empty.
      if (zoom >= 3) {
        expect(s.covered, `zoom ${zoom}`).toBeGreaterThan(0.9);
        expect(s.meanLuma, `zoom ${zoom}`).toBeGreaterThan(20);
      }
    }
  });

  test(`${preset}: camera inside a carved cavity sees its walls`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    const solid: Record<number, number> = {};
    for (const zoom of [6, 10, 30]) solid[zoom] = (await covered(page, zoom)).meanLuma;
    // 14-voxel (~28 mm) cavity at the volume centre; the zoomed eye plane (1.44 R / zoom from the pivot) sits inside it.
    const voxels = await page.evaluate(() => (window as any).__carveSphere(0.5, 0.5, 0.5, 14, true));
    expect(voxels).toBeGreaterThan(5000);
    for (const zoom of [6, 10, 30]) {
      const s = await covered(page, zoom, `cavity-${preset}-${zoom}`);
      console.log(preset, 'cavity zoom', zoom, JSON.stringify(s));
      expect(s.covered, `zoom ${zoom}`).toBeGreaterThan(0.9);
      expect(s.meanLuma, `zoom ${zoom}`).toBeGreaterThan(20);
      // Not a flat fill: variance and edges from tissue, tracts and (cinematic) shading.
      // (At 30x the view is only smooth wall: no tracts, no lesion edge.)
      if (zoom <= 10) {
        expect(s.lumaStd, `zoom ${zoom}`).toBeGreaterThan(1.5);
        expect(s.edges, `zoom ${zoom}`).toBeGreaterThan(50);
      }
      // And it is the carved view: the solid phantom at the same zoom (lesion in the eye plane) looks different.
      expect(Math.abs(s.meanLuma - solid[zoom]), `zoom ${zoom}`).toBeGreaterThan(2);
    }
  });
}

// Depth parity inside the volume: the tract/mesh depth test is against NiiVue's own first hit in every look.
// __tractPixels draws the volume depth-only, so it holds exactly the tract fragments that pass the depth test.
test('inside a carved cavity the surviving tract pixels are identical in planning-safe and cinematic', async ({ page }) => {
  const probe = async (preset: string) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'dark' });
    await page.evaluate(() => (window as any).__carveSphere(0.5, 0.5, 0.5, 14, true));
    await page.evaluate(() => { (window as any).__nv.setScale(10); (window as any).__nv.drawScene(); });
    return page.evaluate(() => (window as any).__tractPixels() as string);
  };
  const plain = await probe('planning-safe');
  const cine = await probe('cinematic');
  const lit = (b64: string) => { const px = Buffer.from(b64, 'base64'); let n = 0; for (let i = 0; i < px.length; i += 4) if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2]) n++; return n; };
  console.log('tract pixels inside cavity', lit(plain), lit(cine));
  expect(lit(plain)).toBeGreaterThan(200);
  expect(cine).toBe(plain);
});
