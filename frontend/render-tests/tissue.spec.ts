import { expect, test, type Page } from '@playwright/test';
import { openHarness } from './harness';

// Tissue presets (features/viewer/tissue.ts): per-layer PACS-style colour / opacity transfer functions for the
// cinematic look, on a synthetic CT (HU) and the synthetic MRI case. Cinematic goldens per preset, plus the
// invariants: tracts, 2D and planning-safe never see them; bricks and the AO follow the preset's own function.
const TIGHT_3D = { threshold: 0.02, maxDiffPixelRatio: 0.001 };

const CT_PRESETS = ['ct-bone', 'ct-angio', 'ct-soft-tissue', 'ct-skin', 'ct-brain'] as const;
// case-a's background is named t1c.nii.gz (detected T1c); the other sequences are exercised through the override.
const MRI_PRESETS: Array<[string, string | undefined]> = [
  ['mri-skin', undefined], ['t1-brain', 't1'], ['t1c-vessels', undefined], ['t1c-tumour', undefined],
  ['t2-brain-csf', 't2'], ['flair-lesion', 'flair'],
];

for (const preset of CT_PRESETS) {
  test(`tissue golden ct-a ${preset}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
    await openHarness(page, { case: 'ct-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: preset });
    await expect(page).toHaveScreenshot(`ct-a-${preset}-render-light.png`, TIGHT_3D);
  });
}

// Bone-subtracted CTA (cta.nii.gz): the filename says angiography, and contrast-filled vessels are the only thing >120 HU.
test('tissue golden ct-cta ct-angio', async ({ page }, info) => {
  test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
  await openHarness(page, { case: 'ct-cta', preset: 'cinematic', view: 'render', theme: 'light', tissue: 'ct-angio' });
  await expect(page).toHaveScreenshot('ct-cta-ct-angio-render-light.png', TIGHT_3D);
});

for (const [preset, modality] of MRI_PRESETS) {
  test(`tissue golden case-a ${preset}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
    await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: preset, ...(modality ? { modality } : {}) });
    await expect(page).toHaveScreenshot(`case-a-${preset}-render-light.png`, TIGHT_3D);
  });
}

// --- invariants ---------------------------------------------------------------------------------------------

const grab = (page: Page) => page.evaluate(() => {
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

const countDiff = (a: Buffer, b: Buffer) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++; return n; };
const nonBackground = (a: Buffer) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== a[0] || a[i + 1] !== a[1] || a[i + 2] !== a[2]) n++; return n; };
// Pixels with a colour cast: the presets under test are tinted, NiiVue's own gray colormap is not.
const tinted = (a: Buffer) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (a[i] - a[i + 2] > 15) n++; return n; };
const nozero = (info: { project: { name: string } }) => (info.project.name === 'gpu' ? { nozerofill: '1' } : {});

test('modality detection in the viewer: CT by name, 0-based CT shifted, MRI sequence by name, labels', async ({ page }) => {
  await openHarness(page, { case: 'ct-a', preset: 'planning-safe', view: 'render', theme: 'light' });
  expect(await page.evaluate(() => (window as any).__detect(0))).toMatchObject({ modality: 'ct', zeroBasedCT: false, source: 'name' });
  await openHarness(page, { case: 'ct-zero', preset: 'planning-safe', view: 'render', theme: 'light' });
  expect(await page.evaluate(() => (window as any).__detect(0))).toMatchObject({ modality: 'ct', zeroBasedCT: true });
  await openHarness(page, { case: 'ct-cta', preset: 'planning-safe', view: 'render', theme: 'light' });
  expect(await page.evaluate(() => (window as any).__detect(0))).toMatchObject({ modality: 'ct', ctaByName: true, cta: true });
  await openHarness(page, { case: 'case-a', preset: 'planning-safe', view: 'render', theme: 'light' });
  const kinds = await page.evaluate(() => [0, 1, 2].map(i => (window as any).__detect(i).modality));
  expect(kinds).toEqual(['t1c', 'flair', 'label']);
  // a label map takes no tissue preset
  expect(await page.evaluate(() => (window as any).__setTissue(2, 'ct-bone'))).toBe(false);
});

test('a CT stored 0-based (HU + 1024) renders the same as the HU one, through the -1024 shift', async ({ page }, info) => {
  await openHarness(page, { case: 'ct-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: 'ct-bone', ...nozero(info) });
  const hu = await grab(page);
  await openHarness(page, { case: 'ct-zero', preset: 'cinematic', view: 'render', theme: 'light', tissue: 'ct-bone', ...nozero(info) });
  const zero = await grab(page);
  expect(nonBackground(hu)).toBeGreaterThan(5000);
  expect(countDiff(hu, zero) / (hu.length / 4), 'share of pixels that differ').toBeLessThan(0.001);
});

test('a tissue preset decides what is visible, not NiiVue baked alpha (bricks and gating follow the preset)', async ({ page }, info) => {
  // Raise the layer window to bone only: NiiVue bakes zero alpha for the brain / soft tissue. Planning-safe then
  // shows (almost) nothing there; the tissue presets must still draw it, with and without empty-space skipping.
  await openHarness(page, { case: 'ct-a', preset: 'planning-safe', view: 'render', theme: 'light', ...nozero(info) });
  await page.evaluate(() => {
    const nv = (window as any).__nv;
    nv.volumes[0].cal_min = 900; nv.volumes[0].cal_max = 1100;
    nv.updateGLVolume();
  });
  const safe = await grab(page);
  for (const [preset, min] of [['ct-brain', 3000], ['ct-soft-tissue', 3000], ['ct-angio', 500]] as const) {
    await page.evaluate(async id => {
      await (window as any).__applyPreset('cinematic');
      (window as any).__setTissue(0, id);
      await (window as any).__cineHost().whenSettled();
    }, preset);
    const on = await page.evaluate(() => { const h = (window as any).__cineHost(); h.bricksEnabled = true; return null; }).then(() => grab(page));
    await page.evaluate(() => { (window as any).__cineHost().bricksEnabled = false; });
    const off = await grab(page);
    await page.evaluate(() => { (window as any).__cineHost().bricksEnabled = true; });
    expect(tinted(on), `${preset}: tinted pixels drawn (the gray skull NiiVue baked is not one)`).toBeGreaterThan(min);
    expect(countDiff(on, off), `${preset}: bricks on vs off, pixels that differ`).toBe(0);
  }
  // planning-safe at this window draws the (gray) bone shell only: nothing tinted
  expect(nonBackground(safe)).toBeGreaterThan(0);
  expect(tinted(safe)).toBe(0);
});

test('the brick occupancy follows the preset: a TF band between two empty voxel values is not skipped', async ({ page }) => {
  // ct-brain is a 20-45 HU band; with the noise, many cell neighbourhoods hold values on both sides of it.
  await openHarness(page, { case: 'ct-a', preset: 'cinematic', view: 'render', theme: 'light', tissue: 'ct-brain' });
  const r = await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    const grabNow = () => {
      nv.drawScene();
      const gl = nv.gl as WebGL2RenderingContext;
      const { width: w, height: h } = gl.canvas;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    let worst = 0;
    for (const [az, el] of [[120, 20], [40, 10], [250, -20], [190, 70]]) {
      nv.setRenderAzimuthElevation(az, el);
      await host.whenSettled();
      host.bricksEnabled = true; const a = grabNow();
      host.bricksEnabled = false; const b = grabNow();
      host.bricksEnabled = true;
      let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
      worst = Math.max(worst, n);
    }
    return worst;
  });
  expect(r).toBe(0);
});

test('tissue presets change only the 3D cinematic pixels: 2D slices and planning-safe are untouched', async ({ page }, info) => {
  for (const view of ['axial', 'coronal', 'sagittal'] as const) {
    await openHarness(page, { case: 'ct-a', preset: 'planning-safe', view, theme: 'light', ...nozero(info) });
    const base = await page.screenshot();
    for (const id of ['cinematic']) {
      await page.evaluate(async i => { await (window as any).__applyPreset(i); (window as any).__setTissue(0, 'ct-bone'); }, id);
      expect((await page.screenshot()).equals(base), `${id} + ct-bone changed the ${view} slice`).toBe(true);
    }
    await page.evaluate(async () => { await (window as any).__applyPreset('planning-safe'); });
    expect((await page.screenshot()).equals(base), `planning-safe did not restore ${view}`).toBe(true);
  }
  // planning-safe 3D is the same with and without a stored tissue preset
  await openHarness(page, { case: 'ct-a', preset: 'planning-safe', view: 'render', theme: 'light', ...nozero(info) });
  const plain = await grab(page);
  await page.evaluate(() => (window as any).__setTissue(0, 'ct-skin'));
  expect((await grab(page)).equals(plain)).toBe(true);
});

test('with cine.tissue off every layer keeps its colormap as the transfer function (a stored tissue preset is ignored)', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...nozero(info) });
  await page.evaluate(() => (window as any).__setCineParams({ tissue: 0 }));
  const base = await grab(page);
  await page.evaluate(() => (window as any).__setTissue(0, 't1c-vessels'));
  expect((await grab(page)).equals(base)).toBe(true);
  await page.evaluate(() => (window as any).__setCineParams({ tissue: 1 }));
  expect(countDiff(await grab(page), base), 'tissue on differs').toBeGreaterThan(1000);
});

// A tissue preset decides what is visible, so tracts are occluded by that (its first drawn sample, NiiVue's depth rule),
// not by the anatomy NiiVue's own colormap would show. Without a preset the cinematic look keeps NiiVue's depth exactly.
test('tracts are occluded by what a tissue preset shows: a tract inside the head stays visible with t1c-tumour / ct-bone', async ({ page }, info) => {
  const tractPixels = async () => Buffer.from(await page.evaluate(() => (window as any).__tractPixels() as string), 'base64');
  const on = (b: Buffer, i: number) => b[i] !== b[0] || b[i + 1] !== b[1] || b[i + 2] !== b[2];
  // Tract pixels the tissue preset shows that planning-safe's anatomy hides.
  const exposed = async (tissue: string) => {
    await page.evaluate(() => (window as any).__applyPreset('planning-safe'));
    const safe = await tractPixels();
    await page.evaluate(() => (window as any).__applyPreset('cinematic'));
    expect(countDiff(await tractPixels(), safe), 'cinematic without a tissue preset keeps NiiVue depth').toBe(0);
    await page.evaluate(i => (window as any).__setTissue(0, i), tissue);
    const shown = await tractPixels();
    await page.evaluate(() => (window as any).__setTissue(0, null));
    let n = 0;
    for (let i = 0; i < shown.length; i += 4) if (on(shown, i) && !on(safe, i)) n++;
    return n;
  };
  await openHarness(page, { case: 'case-a', preset: 'planning-safe', view: 'render', theme: 'light', ...nozero(info) });
  expect(await exposed('t1c-tumour'), 't1c-tumour: the tract inside the (undrawn) scalp is visible').toBeGreaterThan(1000);
  // ct-a shares case-a's grid: bring its tract in. Under ct-bone the tract between scalp and skull is visible.
  await openHarness(page, { case: 'ct-a', preset: 'planning-safe', view: 'render', theme: 'light', ...nozero(info) });
  await page.evaluate(async () => {
    const nv = (window as any).__nv;
    await nv.loadMeshes([{ url: '/render-tests/.fixtures/case-a/bundle.tck', name: 'bundle.tck', rgba255: [255, 140, 0, 255] }]);
    for (const m of nv.meshes) { m.fiberDither = 0; m.updateMesh(nv.gl); }
  });
  expect(await exposed('ct-bone'), 'ct-bone: the tract under the (undrawn) soft tissue is visible').toBeGreaterThan(100);
});

test('the AO bake follows the tissue transfer function, and only when it changes', async ({ page }) => {
  await openHarness(page, { case: 'ct-a', preset: 'cinematic', view: 'render', theme: 'light' });
  const bakes = () => page.evaluate(() => (window as any).__cineHost().textures.stats.aoBakes as number);
  const n0 = await bakes();
  await page.evaluate(() => (window as any).__setTissue(0, 'ct-skin'));
  const n1 = await bakes();
  expect(n1, 'a new tissue preset rebakes').toBeGreaterThan(n0);
  await page.evaluate(async () => {
    const nv = (window as any).__nv;
    for (let i = 0; i < 4; i++) { nv.setRenderAzimuthElevation(100 + 12 * i, 20); await new Promise(r => requestAnimationFrame(r)); }
    (window as any).__setCineParams({ contrast: 1.4, ao: 0.6 });
  });
  expect(await bakes(), 'rotation / contrast / strength do not rebake').toBe(n1);
  await page.evaluate(() => (window as any).__setTissue(0, 'ct-bone'));
  expect(await bakes(), 'another preset rebakes').toBeGreaterThan(n1);
});

test('a tissue preset changes the bricks it builds (the background occupancy is its own)', async ({ page }) => {
  await openHarness(page, { case: 'ct-a', preset: 'cinematic', view: 'render', theme: 'light' });
  const builds = () => page.evaluate(() => (window as any).__cineHost().textures.stats.brickBuilds as number);
  const n0 = await builds();
  await page.evaluate(() => (window as any).__setTissue(0, 'ct-bone'));
  expect(await builds()).toBeGreaterThan(n0);
});
