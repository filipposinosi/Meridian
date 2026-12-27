import { expect, test, type Page } from '@playwright/test';
import { openHarness } from './harness';

// Brain-mask gate (layerTextures.ts setGateMask / cineProgram.ts setCineGateMask): a tissue preset with a `gate` draws
// only inside the brain mask (or, with no mask, behind a per-layer peel on the hull). Property assertions, no goldens.
// case-a: the head is an ellipsoid (semi-axes 52 x 60 x 48 mm), brainmask.nii.gz a 24 mm-radius sphere inside it.

const STOPS = [
  { at: 1, color: '#FF0000', alpha: 0 },
  { at: 40, color: '#FF0000', alpha: 0.9 },
  { at: 99, color: '#FF0000', alpha: 0.9 },
];
const preset = (id: string, gate?: unknown) => ({
  id, labelKey: id, modalities: ['t1', 't1c', 't2', 'flair', 'mri'], unit: 'percentile', stops: STOPS,
  material: { specular: 0, ao: 1 }, ...(gate ? { gate } : {}),
});
const GATE = { mask: 'brain', dilateMm: 0, fallbackPeelMm: 35 };

const grab = (page: Page) => page.evaluate(async () => {
  const nv = (window as any).__nv;
  await (window as any).__cineHost().whenSettled();
  const gl = nv.gl as WebGL2RenderingContext;
  nv.drawScene();
  const { width: w, height: h } = gl.canvas;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let s = '';
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
  return { b64: btoa(s), w, h };
}).then(r => ({ px: Buffer.from(r.b64, 'base64'), w: r.w, h: r.h }));

type Frame = Awaited<ReturnType<typeof grab>>;
// Pixels with the preset's red cast (the light background and NiiVue's gray are neutral).
const isRed = (px: Buffer, i: number) => px[i] - px[i + 2] > 40;
const redCount = (f: Frame) => { let n = 0; for (let i = 0; i < f.px.length; i += 4) if (isRed(f.px, i)) n++; return n; };
const redBox = (f: Frame) => {
  let x0 = f.w, x1 = -1, y0 = f.h, y1 = -1;
  for (let i = 0; i < f.px.length; i += 4) {
    if (!isRed(f.px, i)) continue;
    const p = i / 4, x = p % f.w, y = Math.floor(p / f.w);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { w: x1 - x0 + 1, h: y1 - y0 + 1 };
};
const countDiff = (a: Frame, b: Frame) => { let n = 0; for (let i = 0; i < a.px.length; i += 4) if (a.px[i] !== b.px[i] || a.px[i + 1] !== b.px[i + 1] || a.px[i + 2] !== b.px[i + 2]) n++; return n; };

async function open(page: Page, bgPreset: string) {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: bgPreset });
  await page.evaluate(() => (window as any).__cineHost().whenSettled());
}
const register = (page: Page) => page.evaluate(([a, b]) => { (window as any).__registerTissue(a); (window as any).__registerTissue(b); }, [preset('test-open'), preset('test-gated', GATE)]);
const useOpen = async (page: Page, id: string) => {
  await page.evaluate(i => (window as any).__setTissue(0, i), id);
};

test('gate: a gated background preset draws only inside the brain mask', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  await register(page);
  // The labels overlay (NiiVue colours, never gated) and the tract bundle (red-ish too) would widen the red box: hide both.
  await page.evaluate(async () => {
    await (window as any).__setLayerOpacity('labels.nii.gz', 0);
    const nv = (window as any).__nv;
    for (const m of nv.meshes) m.visible = false;
    nv.drawScene();
  });
  await useOpen(page, 'test-open');
  const open0 = await grab(page);
  await useOpen(page, 'test-gated');
  await page.evaluate(() => (window as any).__setGateMask('brainmask.nii.gz'));
  const gated = await grab(page);
  expect(redCount(open0), 'the ungated preset paints the head').toBeGreaterThan(5000);
  expect(redCount(gated), 'something is left inside the mask').toBeGreaterThan(200);
  expect(redCount(gated)).toBeLessThan(redCount(open0) * 0.5);
  // The 24 mm sphere is under half the head's extent on screen; nothing red is left outside its projection.
  const bo = redBox(open0), bg = redBox(gated);
  expect(bg.w, 'gated width vs ungated').toBeLessThan(bo.w * 0.65);
  expect(bg.h, 'gated height vs ungated').toBeLessThan(bo.h * 0.65);
  // Clearing the mask restores the peel fallback; the same frame comes back when it is set again.
  await page.evaluate(() => (window as any).__setGateMask(null));
  const peeled = await grab(page);
  expect(countDiff(gated, peeled), 'mask vs peel fallback').toBeGreaterThan(500);
  await page.evaluate(() => (window as any).__setGateMask('brainmask.nii.gz'));
  const again = await grab(page);
  expect(countDiff(gated, again)).toBe(0);
});

test('gate: with no mask a layer peels by its own fallback (35 mm hides the head) and the output differs from ungated', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  await register(page);
  await useOpen(page, 'test-open');
  const open0 = await grab(page);
  await useOpen(page, 'test-gated');
  const peeled = await grab(page);
  expect(countDiff(open0, peeled), 'ungated vs fallback peel').toBeGreaterThan(1000);
  expect(redCount(peeled)).toBeLessThan(redCount(open0) * 0.5);
});

test('gate: a mask on an ungated background changes nothing; a gated overlay leaves the background tissue as it was', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: 'mri-skin' }); // an ungated bundled preset (t1c-tumour carries a gate now)
  await register(page);
  await page.evaluate(() => (window as any).__cineHost().whenSettled());
  const base = await grab(page);
  await page.evaluate(() => (window as any).__setGateMask('brainmask.nii.gz'));
  const masked = await grab(page);
  expect(countDiff(base, masked), 'a mask nobody gates with').toBe(0);
  // an opaque skin preset would hide the overlay: drop the background's preset (NiiVue gray) for the overlay comparison
  await page.evaluate(() => (window as any).__setTissue(0, null));
  const base2 = await grab(page);
  // overlay (flair) with an open preset vs the same preset gated: the gated one only removes alpha
  await page.evaluate(async () => { await (window as any).__setLayerOpacity('flair.nii.gz', 1); (window as any).__setTissue(1, 'test-open'); });
  const open1 = await grab(page);
  await page.evaluate(() => (window as any).__setTissue(1, 'test-gated'));
  const gated1 = await grab(page);
  expect(countDiff(open1, gated1), 'gating the overlay changes the frame').toBeGreaterThan(200);
  expect(countDiff(base2, gated1), 'closer to the background-only frame than the open overlay is').toBeLessThan(countDiff(base2, open1));
  expect(redCount(gated1)).toBeLessThan(redCount(open1));
});

// Gated samples never set depth: a tract in the gated-away region (here: under the head's outer layers) stays visible,
// while the same preset ungated occludes it. __tractPixels draws the volume depth-only (no colour), so the frame holds
// exactly the tract fragments that pass the depth test against the volume.
test('gate: tracts inside the gated-away region stay visible (gated samples never set depth)', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  await register(page);
  const litTract = (b64: string) => {
    const px = Buffer.from(b64, 'base64');
    let n = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] !== px[0] || px[i + 1] !== px[1] || px[i + 2] !== px[2]) n++;
    return n;
  };
  const tracts = async () => {
    await page.evaluate(() => (window as any).__cineHost().whenSettled());
    return litTract(await page.evaluate(() => (window as any).__tractPixels() as string));
  };
  await useOpen(page, 'test-open');
  const open0 = await tracts();
  await useOpen(page, 'test-gated');
  await page.evaluate(() => (window as any).__setGateMask('brainmask.nii.gz'));
  const gated = await tracts();
  expect(gated, 'tract fixture visible with the gate').toBeGreaterThan(100);
  expect(gated, 'gating the head away reveals tracts the ungated preset occludes').toBeGreaterThan(open0);
  console.log(`gate tract pixels: open ${open0}, gated ${gated}`);
});
