import { expect, test } from '@playwright/test';
import { CASES, THEMES, VIEWS, openHarness, pixelsEqual } from './harness';

// Glass surfaces gates (binary and label layers are glass by default in 3D). Meshes are analytic fixtures (what /nifti-mesh returns), drawn through
// the app's own GlassSurfaces controller.
const TIGHT_3D = { threshold: 0.02, maxDiffPixelRatio: 0.001 };
const gpu = (info: { project: { name: string } }) => (info.project.name === 'gpu' ? { nozerofill: '1' } : {});
const ready = async (page: import('@playwright/test').Page) => {
  await page.waitForFunction(() => (window as any).__renderReady === true || (window as any).__renderError, null, { timeout: 60_000 });
  expect(await page.evaluate(() => (window as any).__renderError)).toBeFalsy();
};
const tractPixels = async (page: import('@playwright/test').Page) =>
  Buffer.from(await page.evaluate(() => (window as any).__tractPixels() as string), 'base64');

// Planning-safe renders today's frame; glass off restores it byte for byte.
for (const theme of THEMES) {
  test(`glass on then off restores the planning-safe 3D render ${theme}`, async ({ page }, info) => {
    await openHarness(page, { case: 'case-a', view: 'render', theme, ...gpu(info) });
    const base = await page.screenshot();
    await page.evaluate(() => (window as any).__setGlass(true));
    expect(pixelsEqual(await page.screenshot(), base), 'glass must change the 3D render').toBe(false);
    await page.evaluate(() => (window as any).__setGlass(false));
    expect(pixelsEqual(await page.screenshot(), base), 'glass off did not restore planning-safe').toBe(true);
  });
}

// Synthetic golden: glass on, planning-safe look, label layer (SwiftShader only).
for (const c of CASES) {
  for (const theme of THEMES) {
    test(`golden glass ${c} render ${theme}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
      await openHarness(page, { case: c, view: 'render', theme });
      await page.evaluate(() => (window as any).__setGlass(true));
      await expect(page).toHaveScreenshot(`${c}-glass-render-${theme}.png`, TIGHT_3D);
    });
  }
}

// 2D slices are pixel-identical with glass on (glass meshes never reach 2D, overlay colour untouched).
for (const c of CASES) {
  for (const theme of THEMES) {
    for (const view of VIEWS.filter(v => v !== 'render')) {
      test(`2D identical with glass on ${c} ${view} ${theme}`, async ({ page }, info) => {
        await openHarness(page, { case: c, view, theme, ...gpu(info) });
        const base = await page.screenshot();
        await page.evaluate(() => (window as any).__setGlass(true));
        expect(pixelsEqual(await page.screenshot(), base), `glass changed ${view} pixels`).toBe(true);
        await page.evaluate(() => (window as any).__setGlassLabels([2], 2));
        expect(pixelsEqual(await page.screenshot(), base), `label state changed ${view} pixels`).toBe(true);
      });
    }
  }
}

// Fresh load with ?glass=1 gives the same 2D bytes as a fresh planning-safe load.
for (const view of VIEWS.filter(v => v !== 'render')) {
  test(`2D fresh-load identical with glass ${view}`, async ({ page }, info) => {
    await openHarness(page, { case: 'case-a', view, theme: 'light', ...gpu(info) });
    const base = await page.screenshot();
    const qs = new URLSearchParams({ case: 'case-a', preset: 'planning-safe', view, theme: 'light', glass: '1', ...gpu(info) });
    await page.goto(`/render-harness.html?${qs}`);
    await ready(page);
    expect(pixelsEqual(await page.screenshot(), base)).toBe(true);
  });
}

// Tract visibility: the probe (volume writes depth only, glass hidden) is byte-identical with glass on.
const ANGLES: [number, number][] = [[120, 20], [30, 10], [250, -15], [180, 60]];
for (const c of CASES) {
  for (const theme of THEMES) {
    test(`3D tract visibility identical with glass on ${c} ${theme}`, async ({ page }, info) => {
      await openHarness(page, { case: c, view: 'render', theme, ...gpu(info) });
      for (const [az, el] of ANGLES) {
        await page.evaluate(([a, e]) => (window as any).__nv.setRenderAzimuthElevation(a, e), [az, el]);
        await page.evaluate(() => (window as any).__setGlass(false));
        const base = await tractPixels(page);
        let tract = 0;
        for (let i = 0; i < base.length; i += 4) if (base[i] !== base[0] || base[i + 1] !== base[1] || base[i + 2] !== base[2]) tract++;
        expect(tract, `no tract pixels at ${az}/${el}`).toBeGreaterThan(100);
        await page.evaluate(() => (window as any).__setGlass(true));
        const glass = await tractPixels(page);
        expect(glass.equals(base), `glass changed tract pixels at az ${az} el ${el}`).toBe(true);
      }
    });
  }
}

// Negative control: without hiding glass the probe sees it, so the gate above can fail.
test('tract probe gate detects visible glass', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light' });
  const base = await tractPixels(page);
  await page.evaluate(() => (window as any).__setGlass(true));
  const unhidden = await page.evaluate(() => {
    const w = window as any;
    const orig = w.__tractPixels;
    // The harness probe hides glass; emulate a broken probe by forcing the flag back off mid-draw.
    const nv = w.__nv;
    const draw = nv.drawImage3D;
    nv.drawImage3D = function (...args: unknown[]) { nv.__meridianHideGlass = false; return draw.apply(this, args); };
    try { return orig() as string; } finally { nv.drawImage3D = draw; }
  });
  expect(Buffer.from(unhidden, 'base64').equals(base)).toBe(false);
});

// Binary layer (lesion mask) as glass, in the planning-safe look: golden plus 2D neutrality.
for (const theme of THEMES) {
  test(`golden glass binary lesion ${theme}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
    await openHarness(page, { case: 'case-a', view: 'render', theme, lesion: true });
    await page.evaluate(() => (window as any).__setGlass(true));
    await expect(page).toHaveScreenshot(`case-a-glass-lesion-${theme}.png`, TIGHT_3D);
  });
}
test('lesion glass leaves the 2D slice untouched', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', view: 'axial', theme: 'light', lesion: true, ...gpu(info) });
  const base = await page.screenshot();
  await page.evaluate(() => (window as any).__setGlass(true));
  expect(pixelsEqual(await page.screenshot(), base)).toBe(true);
});

// Per-label visibility, focus and layer opacity: each changes the 3D render and restores byte for byte.
test('hidden labels, focus and layer opacity act on the glass and restore exactly', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', ...gpu(info) });
  await page.evaluate(() => (window as any).__setGlass(true));
  const all = await page.screenshot();
  const set = (v: number[] | null, f: number | null = null) => page.evaluate(([vis, foc]) => (window as any).__setGlassLabels(vis, foc), [v, f] as const);
  await set([1, 3]);
  const noMid = await page.screenshot();
  expect(pixelsEqual(noMid, all), 'hiding label 2 must change the render').toBe(false);
  await set([1, 2, 3], 1);
  expect(pixelsEqual(await page.screenshot(), all), 'focus must dim the other labels').toBe(false);
  await set(null);
  expect(pixelsEqual(await page.screenshot(), all), 'showing every label did not restore').toBe(true);
  await set([1, 3]);
  expect(pixelsEqual(await page.screenshot(), noMid), 'hide is not deterministic').toBe(true);
  await set([]);
  const none = await page.screenshot();
  expect(pixelsEqual(none, noMid)).toBe(false);
  await set(null);
  await page.evaluate(() => (window as any).__setLayerOpacity('labels.nii.gz', 0.35));
  expect(pixelsEqual(await page.screenshot(), all), 'layer opacity must fade the glass').toBe(false);
});

// Resection carve cuts the glass surfaces (GPU discard against the RAS mask); undo and reset restore them.
const carve = (page: import('@playwright/test').Page) => page.evaluate(() => (window as any).__carveSphere(0.6, 0.56, 0.53, 9, false));
const frames = (page: import('@playwright/test').Page) =>
  page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
test('carving cuts the glass; undo and reset restore it byte for byte', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', ...gpu(info) });
  await page.evaluate(() => (window as any).__setGlass(true));
  const before = await page.screenshot();
  expect(await carve(page), 'carve removed voxels').toBeGreaterThan(500);
  await frames(page);
  const carved = await page.screenshot();
  expect(pixelsEqual(carved, before), 'carve must change the 3D render').toBe(false);
  const published = await page.evaluate(() => {
    const c = (window as any).__nv.__meridianCarve;
    return !!c && c.mask.some((v: number) => v);
  });
  expect(published, 'the controller published the mask to the glass pass').toBe(true);
  await page.evaluate(() => (window as any).__resection().undo());
  await frames(page);
  expect(pixelsEqual(await page.screenshot(), before), 'undo did not restore the glass').toBe(true);
  await page.evaluate(() => (window as any).__resection().redo());
  await frames(page);
  expect(pixelsEqual(await page.screenshot(), carved), 'redo did not re-cut the glass').toBe(true);
  await page.evaluate(() => (window as any).__resection().reset());
  await frames(page);
  expect(pixelsEqual(await page.screenshot(), before), 'reset did not restore the glass').toBe(true);
});
for (const theme of THEMES) {
  test(`golden carved glass ${theme}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
    await openHarness(page, { case: 'case-a', view: 'render', theme });
    await page.evaluate(() => (window as any).__setGlass(true));
    await carve(page);
    await expect(page).toHaveScreenshot(`case-a-glass-carved-${theme}.png`, TIGHT_3D);
  });
}

// Studio mesh lighting: an opaque lit head under cinematic. Off restores the previous shader byte for byte.
for (const theme of THEMES) {
  test(`studio lighting off restores the unlit mesh ${theme}`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme });
    await page.evaluate(() => (window as any).__setLighting(false));
    const base = await page.screenshot();
    await page.evaluate(() => (window as any).__setLighting(true));
    expect(pixelsEqual(await page.screenshot(), base), 'lighting must change the mesh').toBe(false);
    await page.evaluate(() => (window as any).__setLighting(false));
    expect(pixelsEqual(await page.screenshot(), base)).toBe(true);
  });
  test(`golden studio lit mesh cinematic ${theme}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'golden', 'goldens are SwiftShader-only');
    await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme });
    await page.evaluate(() => (window as any).__setLighting(true));
    await expect(page).toHaveScreenshot(`case-a-studio-lit-${theme}.png`, TIGHT_3D);
  });
}

// 2D slices never see studio lighting: a lit mesh leaves every 2D tile byte-identical.
for (const theme of THEMES) {
  for (const view of VIEWS.filter(v => v !== 'render')) {
    test(`2D identical with a studio-lit mesh cinematic ${view} ${theme}`, async ({ page }) => {
      await openHarness(page, { case: 'case-a', preset: 'cinematic', view, theme });
      await page.evaluate(() => (window as any).__setLighting(false));
      const base = await page.screenshot();
      await page.evaluate(() => (window as any).__setLighting(true));
      expect(pixelsEqual(await page.screenshot(), base), `studio lighting changed ${view} pixels`).toBe(true);
    });
  }
}
