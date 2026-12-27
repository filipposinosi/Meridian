import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { RENDER_PRESET_IDS } from '../src/features/viewer/renderPresetIds';
import { CASES, THEMES, VIEWS, openHarness, pixelsEqual } from './harness';

// 2D goldens are exact (no per-pixel YIQ threshold, no differing pixel): the default
// threshold 0.2 hid shifts of up to ~13/255. 3D keeps a tight tolerance for
// rasteriser noise only.
const EXACT = { threshold: 0, maxDiffPixels: 0 };
const TIGHT_3D = { threshold: 0.02, maxDiffPixelRatio: 0.001 };
const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '__golden__', 'golden.spec.ts');

for (const c of CASES) {
  for (const preset of RENDER_PRESET_IDS) {
    for (const view of VIEWS) {
      for (const theme of THEMES) {
        test(`golden ${c} ${preset} ${view} ${theme}`, async ({ page }) => {
          await openHarness(page, { case: c, preset, view, theme });
          await expect(page).toHaveScreenshot(`${c}-${preset}-${view}-${theme}.png`, view === 'render' ? TIGHT_3D : EXACT);
        });
      }
    }
  }
}

// 2D slice views must be pixel-identical across presets (compared within one theme):
// every preset is compared against planning-safe, and switching back must restore it.
for (const c of CASES) {
  for (const theme of THEMES) {
    for (const view of VIEWS.filter(v => v !== 'render')) {
      test(`2D unchanged across presets ${c} ${view} ${theme}`, async ({ page }) => {
        await openHarness(page, { case: c, preset: 'planning-safe', view, theme });
        const base = await page.screenshot();
        for (const id of RENDER_PRESET_IDS) {
          await page.evaluate(i => (window as any).__applyPreset(i), id);
          expect(pixelsEqual(await page.screenshot(), base), `${id} changed ${view} pixels`).toBe(true);
        }
        await page.evaluate(i => (window as any).__applyPreset(i), 'planning-safe');
        expect(pixelsEqual(await page.screenshot(), base), `planning-safe did not restore ${view}`).toBe(true);
      });
    }
  }
}

// The gate must be able to fail: a deliberately 2D-altering change (a colormap with
// different RGB on the background volume) is detected by the same comparison helper.
test('2D gate detects a deliberate 2D change', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'planning-safe', view: 'axial', theme: 'light' });
  const base = await page.screenshot();
  await page.evaluate(() => { const nv = (window as any).__nv; nv.setColormap(nv.volumes[0].id, 'hot'); nv.drawScene(); });
  expect(pixelsEqual(await page.screenshot(), base)).toBe(false);
});

// Non-planning-safe presets must visibly differ from planning-safe in 3D.
test('3D presets differ from planning-safe', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'planning-safe', view: 'render', theme: 'light' });
  const base = await page.screenshot();
  for (const id of RENDER_PRESET_IDS.filter(i => i !== 'planning-safe')) {
    await page.evaluate(i => (window as any).__applyPreset(i), id);
    expect(pixelsEqual(await page.screenshot(), base), `${id} identical to planning-safe in 3D`).toBe(false);
  }
});

// Fresh load with a preset (?preset=X) must give 2D bytes identical to a fresh planning-safe load.
for (const c of CASES) {
  for (const theme of THEMES) {
    for (const view of VIEWS.filter(v => v !== 'render')) {
      test(`2D fresh-load identical across presets ${c} ${view} ${theme}`, async ({ page }) => {
        await openHarness(page, { case: c, preset: 'planning-safe', view, theme });
        const base = await page.screenshot();
        for (const id of RENDER_PRESET_IDS.filter(i => i !== 'planning-safe')) {
          await openHarness(page, { case: c, preset: id, view, theme });
          expect(pixelsEqual(await page.screenshot(), base), `fresh ${id} changed ${view} pixels`).toBe(true);
        }
      });
    }
  }
}

// 3D round trip: planning-safe -> cinematic -> planning-safe must reproduce today's render exactly.
for (const theme of THEMES) {
  test(`3D round trip restores planning-safe ${theme}`, async ({ page }) => {
    await openHarness(page, { case: 'case-a', preset: 'planning-safe', view: 'render', theme });
    const base = await page.screenshot();
    await page.evaluate(() => (window as any).__applyPreset('cinematic'));
    expect(pixelsEqual(await page.screenshot(), base), 'cinematic identical to planning-safe').toBe(false);
    await page.evaluate(() => (window as any).__applyPreset('planning-safe'));
    expect(pixelsEqual(await page.screenshot(), base), 'planning-safe did not restore 3D').toBe(true);
  });
}

// The committed 2D goldens themselves: every preset's file must be byte-identical
// to planning-safe's (same pixels, same encoder), so a stale golden cannot hide.
test('committed 2D goldens identical across presets', () => {
  for (const c of CASES) {
    for (const theme of THEMES) {
      for (const view of VIEWS.filter(v => v !== 'render')) {
        const base = fs.readFileSync(path.join(GOLDEN_DIR, `${c}-planning-safe-${view}-${theme}.png`));
        for (const id of RENDER_PRESET_IDS) {
          const file = `${c}-${id}-${view}-${theme}.png`;
          expect(fs.readFileSync(path.join(GOLDEN_DIR, file)).equals(base), `${file} differs from planning-safe`).toBe(true);
        }
      }
    }
  }
});
