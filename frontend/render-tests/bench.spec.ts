import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { RENDER_PRESET_IDS } from '../src/features/viewer/renderPresetIds';
import { CASES } from './harness';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, 'perf', 'bench.jsonl');
// Only defined in the opt-in `bench` project (real GPU, headless Chromium); the perf
// gates are always asserted here. The sha gets a -dirty marker for uncommitted work.
const sha = (() => {
  try {
    const head = execSync('git rev-parse --short HEAD', { cwd: here }).toString().trim();
    const dirty = execSync('git status --porcelain', { cwd: here }).toString().trim() !== '';
    return dirty ? `${head}-dirty` : head;
  } catch { return 'unknown'; }
})();

// The 256^3 case (T1-like head + a 256^3 label overlay, a bundle, 3 volumes) is generated here, at test time, into
// the git-ignored .fixtures; it is never committed. Rotating at 256^3 with an overlay is the perf case that matters.
const BIG = 'case-256';
function ensureBigFixture() {
  const dir = path.join(here, '.fixtures');
  if (fs.existsSync(path.join(dir, BIG, 't1c.nii.gz')) && fs.existsSync(path.join(dir, BIG, 'glass-head.obj'))) return;
  execFileSync(process.env.RENDER_PYTHON || 'python3', [path.join(here, 'make_render_fixture.py'), dir, '--big'], { stdio: 'inherit' });
}
test.beforeAll(() => { ensureBigFixture(); });

// tissue: also run the cinematic look with these tissue presets on the background layer (case-256 reads as a T1c).
const BENCH: Array<{ c: string; presets: readonly string[]; tissue?: readonly string[] }> = [
  { c: CASES[0], presets: RENDER_PRESET_IDS },
  { c: BIG, presets: ['planning-safe', 'cinematic'], tissue: ['mri-skin', 't1c-vessels', 't1c-tumour'] },
];
const CINE = new Set(['cinematic']);

for (const { c, presets, tissue } of BENCH) {
  const runs = [...presets.map(preset => ({ preset, tissue: undefined as string | undefined })), ...(tissue ?? []).map(t => ({ preset: 'cinematic', tissue: t }))];
  for (const { preset, tissue: tissueId } of runs) {
    test(`bench ${c} ${preset}${tissueId ? ` + ${tissueId}` : ''}`, async ({ page }) => {
      const t0 = Date.now();
      await page.goto(`/render-harness.html?case=${c}&preset=${preset}&view=render&theme=light${tissueId ? `&tissue=${tissueId}` : ''}`);
      await page.waitForFunction(() => (window as any).__renderReady === true, null, { timeout: 60_000 });
      const load_ms = Date.now() - t0;

      const r = await page.evaluate(async () => {
        const nv = (window as any).__nv;
        const gl = nv.gl as WebGL2RenderingContext;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const gpu_renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown';
        const frames = await new Promise<number>(resolve => {
          let n = 0, az = 120;
          const start = performance.now();
          const step = () => {
            az = (az + 2) % 360;
            nv.setRenderAzimuthElevation(az, 20);
            n++;
            if (performance.now() - start < 3000) requestAnimationFrame(step); else resolve(n);
          };
          requestAnimationFrame(step);
        });
        // settle: from the last interaction until the final frame is on the GPU. The cinematic looks draw
        // coarse frames while the view moves and one refined frame once it has been still; the others have
        // no such step, so their settle is the time of one more frame. The GPU queue of the rotation (a
        // frame or two ahead of the CPU) is drained first: this is the time after the interaction, not
        // the backlog of the drag.
        const host = (window as any).__cineHost?.();
        const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        sync();
        const s0 = performance.now();
        if (host?.active) {
          nv.setRenderAzimuthElevation(77, 20);
          await host.whenSettled();
        } else {
          nv.drawScene();
        }
        sync();
        const settle_ms = Math.round(performance.now() - s0);
        return { gpu_renderer, fps: frames / 3, settle_ms, lod: host?.lodStats ?? null };
      });

      const renderer = /swiftshader/i.test(r.gpu_renderer) ? 'swiftshader' : 'gpu';
      const line = { sha, date: new Date().toISOString(), case: c, preset: tissueId ? `${preset}+${tissueId}` : preset, renderer, load_ms, fps: Math.round(r.fps * 10) / 10, settle_ms: r.settle_ms, gpu_renderer: r.gpu_renderer };
      // Never record a software-GL run as a perf data point.
      if (renderer !== 'gpu') throw new Error(`bench needs a real GPU, got ${r.gpu_renderer}`);
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.appendFileSync(OUT, JSON.stringify(line) + '\n');
      console.log(JSON.stringify(line));

      // planning-safe at 256^3 is NiiVue's own shader and is only recorded; the cinematic looks must hold 30 fps.
      // Tissue presets are recorded (their cost depends on the transfer function: a faint haze such as the vessel
      // preset's brain band never saturates a ray); the load budget still applies.
      if (!tissueId && (c !== BIG || CINE.has(preset))) expect(line.fps, 'rotating fps').toBeGreaterThanOrEqual(30);
      expect(line.load_ms, 'load ms').toBeLessThan(5000);
      if (!tissueId) expect(line.settle_ms, 'settle ms').toBeLessThan(CINE.has(preset) ? 150 : 2000);
    });
  }
}
