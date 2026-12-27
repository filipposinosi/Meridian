import os from 'node:os';
import { defineConfig } from '@playwright/test';

const PORT = 5199;

// Opt-in projects (gpu, bench) are defined only when a --project is named, so a bare
// `playwright test -c playwright.render.config.ts` runs the SwiftShader goldens and can
// never run the bench or append to bench.jsonl. Workers re-read this config with other
// argv, so the main process passes its decision through the environment.
if (process.env.RENDER_OPT_IN === undefined) {
  process.env.RENDER_OPT_IN = process.argv.some(a => a === '--project' || a.startsWith('--project=')) ? '1' : '0';
}
const optIn = process.env.RENDER_OPT_IN === '1';
if (process.env.RENDER_SERIAL === undefined) {
  process.env.RENDER_SERIAL = process.argv.some((a, i) =>
    a === '--project=bench' || a === '--project=gpu' || a === '--project=shots'
    || (a === '--project' && ['bench', 'gpu', 'shots'].includes(process.argv[i + 1])),
  ) ? '1' : '0';
}
const serial = process.env.RENDER_SERIAL === '1';
const renderAll = process.env.RENDER_ALL === '1';
// Each SwiftShader worker runs a multi-thread LLVM pool, so cap workers to ~cores/3 (3 on
// 10 cores) to saturate CPU without triggering the thread starvation we hit at 5 workers;
// keep real-GPU projects serial so hardware queues never contend.
const renderWorkers = serial ? 1 : Math.min(3, Math.max(1, Math.floor(os.cpus().length / 3)));

const SWIFTSHADER = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
// Real GPU, still headless Chromium (never an Electron window): ANGLE on the native backend.
const ANGLE_BACKEND = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'd3d11' : 'vulkan';
const REAL_GPU = ['--use-gl=angle', `--use-angle=${ANGLE_BACKEND}`, '--enable-gpu', '--ignore-gpu-blocklist'];

export default defineConfig({
  testDir: './render-tests',
  testMatch: /.*\.spec\.ts/,
  globalSetup: './render-tests/global-setup.ts',
  timeout: 180_000,
  // Screenshot tolerance is per assertion in golden.spec.ts (2D exact, 3D tight).
  expect: { timeout: 30_000 },
  workers: renderWorkers,
  fullyParallel: !serial,
  reporter: [['list']],
  outputDir: 'render-tests/.output',
  snapshotPathTemplate: '{testDir}/__golden__/{testFileName}/{arg}{ext}',
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/render-harness.html`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 800, height: 600 },
    deviceScaleFactor: 1,
  },
  projects: [
    {
      name: 'golden',
      // Default SwiftShader run covers all committed PNG goldens plus golden.spec's 2D/3D
      // preset invariants; hardware-independent invariants run 10x+ faster under --project=gpu
      // (set RENDER_ALL=1 / npm run test:render:all to force all 172 specs through SwiftShader).
      testMatch: renderAll
        ? /(golden|tracts|carve|glass|glassraycast|orientation|layerpack|ao|hd|tissue|feel|endo|multimodal|clip|gate)\.spec\.ts/
        : /(golden|ao|glass|tissue|clip|gate)\.spec\.ts/,
      ...(renderAll ? {} : {
        // Note Playwright matches grep against the full title including the project name ('golden')
        // and file name ('glass.spec.ts'), so qualify 'golden glass (case-|binary)' to exclude non-golden glass tests.
        grep: /golden (?:case-|glass (?:case-|binary)|carved|studio|render)|tissue golden|gate: |across presets|deliberate 2D|from planning-safe|restores planning-safe|committed 2D goldens|(?:planning-safe|cinematic): (?:an axial clip at 50|tracts stay drawn across the cut|a camera inside the volume still draws)/i,
      }),
      use: { browserName: 'chromium', launchOptions: { args: SWIFTSHADER } },
    },
    ...(optIn ? [
      // Real-GPU gates (npm run test:render:gpu): 2D neutrality without the harness's
      // zero-fill, and all hardware-independent 3D invariants.
      {
        name: 'gpu',
        testMatch: /(gpu2d|tracts|carve|glass|glassraycast|orientation|layerpack|ao|hd|tissue|feel|endo|multimodal|gate)\.spec\.ts/,
        use: { browserName: 'chromium' as const, launchOptions: { args: REAL_GPU } },
      },
      // Perf bench (npm run bench:render): real GPU only, gates asserted, appends bench.jsonl.
      {
        name: 'bench',
        testMatch: /bench\.spec\.ts/,
        use: { browserName: 'chromium' as const, launchOptions: { args: REAL_GPU } },
      },
      // Before/after cinematic screenshots (shots.spec.ts): real GPU, serial, writes PNGs only (no assertions).
      {
        name: 'shots',
        testMatch: /shots\.spec\.ts/,
        use: { browserName: 'chromium' as const, launchOptions: { args: REAL_GPU } },
      },
    ] : []),
  ],
});
