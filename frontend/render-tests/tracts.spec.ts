import { expect, test } from '@playwright/test';
import { RENDER_PRESET_IDS } from '../src/features/viewer/renderPresetIds';
import { CASES, THEMES, openHarness } from './harness';

// 3D tract-visibility gate: shading may change how anatomy looks, never which tract
// fragments survive the depth test against it. The probe redraws the 3D view with
// the volume writing depth only, so the frame contains just the visible tract pixels.
// Every preset must give the same bytes as planning-safe, at several view angles.
const ANGLES: [number, number][] = [[120, 20], [30, 10], [250, -15], [180, 60]];

const tractPixels = async (page: import('@playwright/test').Page) =>
  Buffer.from(await page.evaluate(() => (window as any).__tractPixels() as string), 'base64');

function diffCount(a: Buffer, b: Buffer): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) n++;
  }
  return n;
}

for (const c of CASES) {
  for (const theme of THEMES) {
    test(`3D tract visibility identical across presets ${c} ${theme}`, async ({ page }, info) => {
      // On the real-GPU project, run without the harness's SwiftShader zero-fill.
      await openHarness(page, { case: c, view: 'render', theme, ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
      for (const [az, el] of ANGLES) {
        await page.evaluate(([a, e]) => (window as any).__nv.setRenderAzimuthElevation(a, e), [az, el]);
        await page.evaluate(i => (window as any).__applyPreset(i), 'planning-safe');
        const base = await tractPixels(page);
        let tract = 0;
        for (let i = 0; i < base.length; i += 4) if (base[i] !== base[0] || base[i + 1] !== base[1] || base[i + 2] !== base[2]) tract++;
        expect(tract, `no tract pixels at ${az}/${el}`).toBeGreaterThan(100);
        for (const id of RENDER_PRESET_IDS.filter(p => p !== 'planning-safe')) {
          await page.evaluate(i => (window as any).__applyPreset(i), id);
          const n = diffCount(await tractPixels(page), base);
          expect(n, `${id} changed ${n} of ${tract} tract pixels at az ${az} el ${el}`).toBe(0);
        }
      }
    });
  }
}

// Negative control: the probe must see a real occlusion change. Raising the
// background's lower window hides tissue and so exposes tract segments behind it.
test('tract gate detects an occlusion change', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light' });
  const base = await tractPixels(page);
  await page.evaluate(() => {
    const nv = (window as any).__nv;
    const v = nv.volumes[0];
    v.cal_min = v.cal_min + (v.cal_max - v.cal_min) * 0.6;
    nv.updateGLVolume();
  });
  expect(diffCount(await tractPixels(page), base)).toBeGreaterThan(0);
});

// A faded background shows the tract through progressively: the tract's contribution (pixel difference between frames
// with and without it) grows continuously as the background opacity falls, never jumping at 0.99.
const OPACITIES = [1, 0.99, 0.75, 0.5, 0.25, 0];
const frame = async (page: import('@playwright/test').Page) =>
  Buffer.from(await page.evaluate(() => (window as any).__canvasPixels() as string), 'base64');
// Mean per-pixel RGB difference (0..255) between two frames.
function meanDiff(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return sum / (a.length / 4) / 3;
}

for (const look of ['planning-safe', 'cinematic']) {
  test(`tract shows through a faded background continuously (${look})`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', preset: look });
    const contribution: number[] = [];
    for (const op of OPACITIES) {
      await page.evaluate(v => (window as any).__setLayerOpacity('t1c.nii.gz', v), op);
      await page.evaluate(() => (window as any).__cineHost?.()?.whenSettled?.());
      await page.evaluate(() => (window as any).__setTractVisible(true));
      const withTract = await frame(page);
      await page.evaluate(() => (window as any).__setTractVisible(false));
      const without = await frame(page);
      await page.evaluate(() => (window as any).__setTractVisible(true));
      contribution.push(meanDiff(withTract, without));
    }
    console.log(`${look} tract contribution at opacity ${OPACITIES.join(', ')}: ${contribution.map(c => c.toFixed(3)).join(', ')}`);
    const [c1, c99, c75, c50, c25, c0] = contribution;
    // No jump at 0.99: the contribution stays within a small step of the opacity-1 one (about 1% more tract weight).
    expect(c99 - c1, `jump at 0.99 (${c1} -> ${c99})`).toBeLessThan(Math.max(0.3, 0.1 * c75));
    expect(c99, 'no pop-in at 0.99').toBeLessThan(c75);
    // Monotonic as the opacity falls.
    const order = [c1, c99, c75, c50, c25, c0];
    for (let i = 1; i < order.length; i++) expect(order[i], `step ${OPACITIES[i - 1]} -> ${OPACITIES[i]}: ${order}`).toBeGreaterThanOrEqual(order[i - 1] - 0.05);
    expect(c0, 'fully faded: the whole tract shows').toBeGreaterThan(c1 * 1.5);
    // The share of the hidden tract that shows follows the volume's transparency (1 - opacity), within the tolerance of
    // sparse rays (where less than 1 - opacity is left over) and of the look's own tone mapping.
    for (const [op, c] of [[0.75, c75], [0.5, c50], [0.25, c25]] as const) {
      const share = (c - c1) / (c0 - c1);
      expect(Math.abs(share - (1 - op)), `share ${share} at ${op}`).toBeLessThan(0.3);
    }
  });
}
