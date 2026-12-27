import { test, expect } from '@playwright/test';
import { CASES, THEMES, VIEWS } from './harness';
import { RENDER_PRESET_IDS } from '../src/features/viewer/renderPresetIds';

// Opt-in (npm run test:render:gpu, project gpu): on a real GPU, without the harness's
// rgbaTex zero-fill, every preset must leave 2D slice views byte-identical to planning-safe.
for (const c of CASES) {
  for (const theme of THEMES) {
    for (const view of VIEWS.filter(v => v !== 'render')) {
      test(`GPU 2D identical across presets ${c} ${view} ${theme}`, async ({ page }) => {
        const qs = new URLSearchParams({ case: c, preset: 'planning-safe', view, theme, nozerofill: '1' });
        await page.goto(`/render-harness.html?${qs}`);
        await page.waitForFunction(() => (window as any).__renderReady === true || (window as any).__renderError, null, { timeout: 60_000 });
        expect(await page.evaluate(() => (window as any).__renderError)).toBeFalsy();
        const base = await page.screenshot();
        for (const id of RENDER_PRESET_IDS) {
          await page.evaluate(i => (window as any).__applyPreset(i), id);
          expect((await page.screenshot()).equals(base), `${id} changed ${view} pixels`).toBe(true);
        }
      });
    }
  }
}
