import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openHarness } from './harness';

// Multimodal cinematic 3D: every continuous layer with a tissue preset is marched with the background in one
// accumulator (lib/cineProgram.ts, "volumetric overlays"). case-a: t1c.nii.gz (background), flair.nii.gz (overlay,
// opacity 0 by default) and labels (hidden here). The synthetic oedema is bright on FLAIR and dark on T1.
const SHOTS = path.join(os.tmpdir(), 'meridian-render-tests', 'mm');
const T1 = 't1c.nii.gz';
const FLAIR = 'flair.nii.gz';

interface Setup { look?: boolean; t1?: string | null; flair?: string | null; t1Op?: number; flairOp?: number; tractVisible?: boolean }

const frame = async (page: Page) => {
  await page.evaluate(() => (window as any).__cineHost?.()?.whenSettled?.());
  return Buffer.from(await page.evaluate(() => (window as any).__canvasPixels() as string), 'base64');
};

async function setup(page: Page, o: Setup, info?: { project: { name: string } }) {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info?.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  await page.evaluate(async ({ t1, flair, t1Op, flairOp, tractVisible, look }) => {
    const w = window as any;
    if (look) w.__setCineParams(look);
    await w.__setLayerOpacity('labels.nii.gz', 0);
    w.__setTissue(0, t1 ?? null);
    if (flair !== undefined) w.__setTissue(1, flair);
    await w.__setLayerOpacity('t1c.nii.gz', t1Op ?? 1);
    await w.__setLayerOpacity('flair.nii.gz', flairOp ?? 0);
    w.__setTractVisible(tractVisible ?? false);
  }, { t1: o.t1 ?? null, flair: o.flair, t1Op: o.t1Op, flairOp: o.flairOp, tractVisible: o.tractVisible, look: o.look === false ? null : T1_BRAIN_LOOK });
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const bgOf = (a: Buffer) => [a[0], a[1], a[2]];
const isBg = (a: Buffer, i: number, bg: number[]) => Math.abs(a[i] - bg[0]) + Math.abs(a[i + 1] - bg[1]) + Math.abs(a[i + 2] - bg[2]) < 6;
const inked = (a: Buffer) => { const bg = bgOf(a); let n = 0; for (let i = 0; i < a.length; i += 4) if (!isBg(a, i, bg)) n++; return n; };
/** Share of pixels (of all) whose colour differs by more than `tol` (sum of |dRGB|). */
function diffShare(a: Buffer, b: Buffer, tol = 12): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > tol) n++;
  return n / (a.length / 4);
}
// FLAIR-lesion colours are amber/yellow (red and green far above blue); the T1 brain preset is pinkish (green close to blue).
const amber = (a: Buffer, i: number) => (a[i] + a[i + 1]) / 2 - a[i + 2];
function amberPixels(a: Buffer, min = 45): number[] {
  const out: number[] = [];
  for (let i = 0; i < a.length; i += 4) if (amber(a, i) > min) out.push(i);
  return out;
}
const save = (page: Page, name: string) => { fs.mkdirSync(SHOTS, { recursive: true }); return page.screenshot({ path: `${SHOTS}/${name}.png` }); };

const MM = { t1: 't1-brain', flair: 'flair-lesion' };
// What choosing t1-brain applies in the viewer (its `look`, features/viewer/tissuePresets/tissue.json): peels the outer 13.5 mm.
const T1_BRAIN_LOOK = { contrast: 1.05, ao: 0.4, shadow: 0.3, subsurface: 1, specular: 0.3, rim: 0.8, boundary: 0.45, peelMm: 13.5, depthCue: 0.85, exposure: 0.8, lightAzimuth: 0, lightElevation: 72 };

// The synthetic head is closed and opaque on the T1 (a bright scalp shell), so the T1 is ghosted to 0.5 for the lesion inside it
// to be part of the picture (the physically right outcome: an opaque T1 skin hides a FLAIR lesion behind it).
test('a: T1 t1-brain + FLAIR flair-lesion differs from T1-only and FLAIR-only, and both layers contribute', async ({ page }, info) => {
  const setOps = (t1Op: number, flairOp: number) => page.evaluate(async ([t, f]) => {
    const w = window as any;
    await w.__setLayerOpacity('t1c.nii.gz', t);
    await w.__setLayerOpacity('flair.nii.gz', f);
  }, [t1Op, flairOp] as const);
  await setup(page, { ...MM, t1Op: 0.5, flairOp: 0 }, info);
  const t1Only = await frame(page);
  await save(page, 'case-a-t1-only');
  await setOps(0, 1);
  const flairOnly = await frame(page);
  await save(page, 'case-a-flair-only');
  await setOps(0.5, 1);
  const both = await frame(page);
  await save(page, 'case-a-t1-plus-flair');
  expect(inked(t1Only), 'T1 draws something').toBeGreaterThan(3000);
  expect(inked(flairOnly), 'FLAIR draws something').toBeGreaterThan(300);
  const dT1 = diffShare(both, t1Only);
  const dFl = diffShare(both, flairOnly);
  console.log(`both vs T1-only ${dT1.toFixed(4)}, both vs FLAIR-only ${dFl.toFixed(4)}`);
  expect(dT1, 'differs from T1-only').toBeGreaterThan(0.01);
  expect(dFl, 'differs from FLAIR-only').toBeGreaterThan(0.01);
  // Both contribute: wherever FLAIR alone shows the amber lesion colour the combined image is more amber than T1 alone,
  // and where only the T1 draws (no FLAIR amber) the combined image stays close to the T1-only one.
  const lesion = amberPixels(flairOnly);
  console.log(`FLAIR-only amber pixels: ${lesion.length}`);
  expect(lesion.length, 'FLAIR-only shows lesion pixels').toBeGreaterThan(30);
  const ambBoth = mean(lesion.map(i => amber(both, i)));
  const ambT1 = mean(lesion.map(i => amber(t1Only, i)));
  console.log(`amber at lesion pixels: both ${ambBoth.toFixed(1)}, T1-only ${ambT1.toFixed(1)}`);
  expect(ambBoth, 'lesion pixels carry FLAIR colour').toBeGreaterThan(ambT1 + 15);
  // The T1 contributes too: outside the lesion the combined image keeps the T1's pink cast, which the (gray) FLAIR-only image lacks.
  const lesionSet = new Set(lesion);
  const bg = bgOf(t1Only);
  const rest: number[] = [];
  for (let i = 0; i < t1Only.length; i += 4) if (!isBg(t1Only, i, bg) && !lesionSet.has(i)) rest.push(i);
  const pink = (a: Buffer) => mean(rest.map(i => a[i] - a[i + 2]));
  console.log(`red-minus-blue outside the lesion: both ${pink(both).toFixed(1)}, T1-only ${pink(t1Only).toFixed(1)}, FLAIR-only ${pink(flairOnly).toFixed(1)}`);
  expect(pink(both), 'T1 colour persists outside the lesion').toBeGreaterThan(pink(flairOnly) + 5);
});

test('b: changing only the FLAIR preset or its custom stops changes the image, so does the T1 preset', async ({ page }, info) => {
  await setup(page, { ...MM, t1Op: 0.5, flairOp: 1 }, info);
  const base = await frame(page);
  await page.evaluate(() => (window as any).__setTissue(1, 't2-brain-csf'));
  const otherFlair = await frame(page);
  expect(diffShare(base, otherFlair), 'another FLAIR preset').toBeGreaterThan(0.002);
  await page.evaluate(() => (window as any).__setTissue(1, 'flair-lesion'));
  expect(diffShare(await frame(page), base), 'restoring it restores the image').toBeLessThan(0.0005);
  // Custom stops on the FLAIR layer only (percentile unit): a strong green lesion.
  await page.evaluate(() => (window as any).__setTissueStops(1, [
    { at: 70, color: '#001000', alpha: 0 }, { at: 90, color: '#10C040', alpha: 0.5 }, { at: 100, color: '#40FF60', alpha: 1 },
  ]));
  const custom = await frame(page);
  expect(diffShare(base, custom), 'FLAIR custom stops').toBeGreaterThan(0.002);
  await page.evaluate(() => (window as any).__setTissueStops(1, null));
  expect(diffShare(await frame(page), base), 'clearing the stops restores the image').toBeLessThan(0.0005);
  await page.evaluate(() => (window as any).__setTissue(0, 'mri-skin'));
  expect(diffShare(base, await frame(page)), 'another T1 preset').toBeGreaterThan(0.01);
});

test('c: at T1 opacity 0.3 the FLAIR lesion stays strongly visible while the T1 fades', async ({ page }, info) => {
  const setOps = (t1Op: number, flairOp: number) => page.evaluate(async ([t, f]) => {
    const w = window as any;
    await w.__setLayerOpacity('t1c.nii.gz', t);
    await w.__setLayerOpacity('flair.nii.gz', f);
  }, [t1Op, flairOp] as const);
  await setup(page, { ...MM, t1Op: 0, flairOp: 1 }, info);
  const flairOnly = await frame(page);
  const ref = amberPixels(flairOnly);
  await setOps(1, 1);
  const full = await frame(page);
  await setOps(0.3, 1);
  const faded = await frame(page);
  await save(page, 'case-a-t1-opacity-0.3');
  await setOps(0.3, 0);
  const t1Faded = await frame(page);
  const lesionSet = new Set(ref);
  const bg = bgOf(full);
  const rest: number[] = [];
  for (let i = 0; i < full.length; i += 4) if (!isBg(full, i, bg) && !lesionSet.has(i)) rest.push(i);
  // Lesion contrast: how much yellower the lesion pixels are than the rest of the head in the same frame.
  const contrast = (a: Buffer) => mean(ref.map(i => amber(a, i))) - mean(rest.map(i => amber(a, i)));
  const cFlair = contrast(flairOnly), cFull = contrast(full), cFaded = contrast(faded), cT1 = contrast(t1Faded);
  console.log(`lesion contrast (yellowness vs rest of head): FLAIR-only ${cFlair.toFixed(1)}, T1 1.0 + FLAIR ${cFull.toFixed(1)}, T1 0.3 + FLAIR ${cFaded.toFixed(1)}, T1 0.3 alone ${cT1.toFixed(1)}`);
  expect(ref.length, 'FLAIR-only shows the lesion').toBeGreaterThan(30);
  expect(cFaded, 'the lesion stays strongly visible next to the faded T1').toBeGreaterThan(0.4 * cFlair);
  expect(cFaded, 'and it comes from the FLAIR, not the faded T1').toBeGreaterThan(cT1 + 0.3 * cFlair);
  expect(cFaded, 'the opaque T1 hides it, the faded one does not').toBeGreaterThan(cFull + 0.3 * cFlair);
  // The T1 itself fades: alone, outside the lesion, 0.3 is closer to the background than 1.0.
  const dist = (a: Buffer, i: number) => Math.abs(a[i] - bg[0]) + Math.abs(a[i + 1] - bg[1]) + Math.abs(a[i + 2] - bg[2]);
  await setOps(1, 0);
  const t1Full = await frame(page);
  const fullD = mean(rest.map(i => dist(t1Full, i)));
  const fadedD = mean(rest.map(i => dist(t1Faded, i)));
  console.log(`T1 alone, mean distance from the background outside the lesion: opacity 1 ${fullD.toFixed(1)}, opacity 0.3 ${fadedD.toFixed(1)}`);
  expect(fadedD, 'the T1 fades').toBeLessThan(fullD * 0.85);
});

test('d: 2D tiles are identical with and without the multimodal setup', async ({ page }, info) => {
  const tiles = async (o: Setup) => {
    await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'axial', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
    await page.evaluate(async ({ t1, flair, flairOp }) => {
      const w = window as any;
      w.__setTissue(0, t1 ?? null);
      if (flair !== undefined) w.__setTissue(1, flair);
      await w.__setLayerOpacity('flair.nii.gz', flairOp ?? 0);
    }, { t1: o.t1 ?? null, flair: o.flair, flairOp: o.flairOp });
    await page.evaluate(() => (window as any).__cineHost?.()?.whenSettled?.());
    return page.screenshot();
  };
  // FLAIR opacity is the same in both runs (it shows in 2D): only the 3D tissue setup differs.
  const plain = await tiles({ flairOp: 0.6 });
  const multi = await tiles({ ...MM, flairOp: 0.6 });
  expect(multi.equals(plain), '2D identical with and without presets').toBe(true);
});

test('e: a tract stays continuously visible through a faded volume with a volumetric overlay active', async ({ page }, info) => {
  const OPS = [1, 0.99, 0.75, 0.5, 0.25, 0];
  await setup(page, { ...MM, flairOp: 1, tractVisible: true }, info);
  const contribution: number[] = [];
  for (const op of OPS) {
    await page.evaluate(v => (window as any).__setLayerOpacity('t1c.nii.gz', v), op);
    await page.evaluate(() => (window as any).__setTractVisible(true));
    const withTract = await frame(page);
    await page.evaluate(() => (window as any).__setTractVisible(false));
    const without = await frame(page);
    let sum = 0;
    for (let i = 0; i < withTract.length; i += 4) sum += Math.abs(withTract[i] - without[i]) + Math.abs(withTract[i + 1] - without[i + 1]) + Math.abs(withTract[i + 2] - without[i + 2]);
    contribution.push(sum / (withTract.length / 4) / 3);
  }
  console.log(`multimodal tract contribution at T1 opacity ${OPS.join(', ')}: ${contribution.map(c => c.toFixed(3)).join(', ')}`);
  const [c1, c99, c75, c50, c25, c0] = contribution;
  expect(c99 - c1, `jump at 0.99 (${c1} -> ${c99})`).toBeLessThan(Math.max(0.3, 0.1 * c75));
  const order = [c1, c99, c75, c50, c25, c0];
  for (let i = 1; i < order.length; i++) expect(order[i], `step ${OPS[i - 1]} -> ${OPS[i]}: ${order}`).toBeGreaterThanOrEqual(order[i - 1] - 0.05);
  expect(c0, 'with the T1 gone only the FLAIR still hides part of the tract').toBeGreaterThan(c1);
});

test('the multimodal state reports through the cine status and falls back to nothing black', async ({ page }, info) => {
  const logs: string[] = [];
  page.on('console', m => { if (true) logs.push(m.text()); });
  await setup(page, { ...MM, flairOp: 1 }, info);
  const st = await page.evaluate(() => (window as any).__cineState());
  expect(st.state, `cine status: ${st.reason}\n${logs.join('\n').slice(0, 20000)}`).toBe('active');
  expect(st.layers).toBe(2);
  expect(st.reason).toBeNull();
  expect(await page.evaluate(() => [0, 1, 2].map(i => (window as any).__canTissue(i)))).toEqual([true, true, false]);
  expect(inked(await frame(page))).toBeGreaterThan(3000);
});
