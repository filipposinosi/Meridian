import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// case-c stores its arrays permuted and flipped against RAS. If the cinematic value pack were not
// reoriented the way NiiVue reorients its own texture, the recoloured layers would land elsewhere.
// Compared with planning-safe at the same view: the silhouette and the label (red/yellow) centroid.
async function shot(page: import('@playwright/test').Page) {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const r = await page.evaluate(() => {
    const gl = (window as any).__nv.gl as WebGL2RenderingContext;
    (window as any).__nv.drawScene();
    const { width: w, height: h } = gl.canvas;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let s = '';
    for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return { w, h, b64: btoa(s) };
  });
  return { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.b64, 'base64')) };
}

function stats({ w, h, px }: { w: number; h: number; px: Uint8Array }) {
  let occ = 0, n = 0, cx = 0, cy = 0;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const [r, g, b] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
    if (Math.abs(r - px[0]) + Math.abs(g - px[1]) + Math.abs(b - px[2]) > 12) { occ++; mask[i] = 1; }
    if (r - b > 40 && r - g > 40) { n++; cx += i % w; cy += Math.floor(i / w); } // tumour overlay (red)
  }
  return { occ, mask, n, cx: cx / Math.max(n, 1), cy: cy / Math.max(n, 1) };
}

for (const [az, el] of [[120, 20], [300, -25]] as const) {
  test(`cinematic layers follow NiiVue's orientation on an oblique-affine volume (${az}/${el})`, async ({ page }) => {
    await openHarness(page, { case: 'case-c', view: 'render', theme: 'light', preset: 'planning-safe' });
    await page.evaluate(([a, e]) => (window as any).__nv.setRenderAzimuthElevation(a, e), [az, el]);
    const ref = stats(await shot(page));
    await page.evaluate(() => (window as any).__applyPreset('cinematic'));
    expect(await page.evaluate(() => (window as any).__renderStatus().applied)).toBe('cinematic');
    const got = stats(await shot(page));
    expect(ref.n, 'overlay visible in the reference').toBeGreaterThan(300);
    let both = 0, either = 0;
    for (let i = 0; i < ref.mask.length; i++) { if (ref.mask[i] && got.mask[i]) both++; if (ref.mask[i] || got.mask[i]) either++; }
    expect(both / either, 'silhouette IoU').toBeGreaterThan(0.95);
    expect(Math.abs(got.cx - ref.cx), 'overlay x centroid').toBeLessThan(4);
    expect(Math.abs(got.cy - ref.cy), 'overlay y centroid').toBeLessThan(4);
    expect(got.n / ref.n, 'overlay area ratio').toBeGreaterThan(0.7);
  });
}
