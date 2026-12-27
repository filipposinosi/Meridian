import type { Page } from '@playwright/test';

export const CASES = ['case-a', 'case-b'] as const;
export const VIEWS = ['render', 'axial', 'coronal', 'sagittal'] as const;
export const THEMES = ['light', 'dark'] as const;

export async function openHarness(
  page: Page,
  p: { case: string; preset?: string; view: string; theme: string; nozerofill?: string; tissue?: string; modality?: string; lesion?: boolean; glass?: boolean; file?: string },
): Promise<void> {
  const qs = new URLSearchParams({ case: p.case, preset: p.preset ?? 'planning-safe', view: p.view, theme: p.theme });
  if (p.nozerofill) qs.set('nozerofill', p.nozerofill);
  if (p.tissue) qs.set('tissue', p.tissue);
  if (p.modality) qs.set('modality', p.modality);
  if (p.lesion) qs.set('lesion', '1');
  if (p.glass) qs.set('glass', '1');
  if (p.file) qs.set('file', p.file);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`/render-harness.html?${qs}`);
  await page.waitForFunction(() => (window as any).__renderReady === true || (window as any).__renderError, null, { timeout: 60_000 });
  const err = await page.evaluate(() => (window as any).__renderError);
  if (err || errors.length) throw new Error(`harness failed: ${err ?? errors.join('; ')}`);
}

/** Byte-exact comparison of two screenshots (the 2D-neutrality gate). */
export function pixelsEqual(a: Buffer, b: Buffer): boolean {
  return a.equals(b);
}
