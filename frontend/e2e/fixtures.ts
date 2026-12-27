import { test as base, _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SUBJECT = 'e2e-001';
const FRONTEND_DIR = path.resolve(__dirname, '..');
const REPO_DIR = path.resolve(FRONTEND_DIR, '..');

function pythonExe(): string {
  if (process.env.E2E_PYTHON) return process.env.E2E_PYTHON;
  const venv = path.join(REPO_DIR, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (fs.existsSync(venv)) return venv;
  // Absolute path of the python3 on this PATH (CI: setup-python's, where backend deps are installed).
  // A bare "python3" is ignored by electron/python-path.cjs and the app's own PATH puts Homebrew first.
  return execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
}

export type Session = { app: ElectronApplication; page: Page; errors: string[] };

type Worker = { stateDir: string; dataDir: string; launch: () => Promise<Session> };

/**
 * ONE Electron instance is shared by all tests (worker-scoped). `launch()`
 * returns that shared session; `relaunch()` (CI-only tests) restarts it on the
 * same state dir. Windows are created hidden (MERIDIAN_E2E=1) so the suite
 * never steals focus.
 */
type WorkerFixtures = { shared: Worker & { session: Session | null; relaunch: () => Promise<Session>; close: () => Promise<void> } };

export const test = base.extend<{ meridian: Worker & { relaunch: () => Promise<Session> } }, WorkerFixtures>({
  shared: [async ({}, use) => {
    if (!fs.existsSync(path.join(FRONTEND_DIR, 'dist', 'index.html'))) {
      throw new Error('frontend/dist missing: run `npm run build` first');
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-e2e-'));
    const stateDir = path.join(root, 'state');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(dataDir);
    execFileSync(pythonExe(), [path.join(__dirname, 'make_fixture.py'), dataDir, SUBJECT], { stdio: 'pipe' });

    const w: any = { stateDir, dataDir, session: null as Session | null };
    let firstLaunch = true;
    const start = async (): Promise<Session> => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
      Object.assign(env, {
        MERIDIAN_STATE_ROOT: stateDir,
        MERIDIAN_DATA_ROOT: dataDir,
        MERIDIAN_DISABLE_UPDATE: '1',
        MERIDIAN_E2E: '1',
        PYTHON_EXECUTABLE: pythonExe(),
        MERIDIAN_DEV: '0',
        NODE_ENV: 'production',
      });
      delete env.ELECTRON_RUN_AS_NODE;
      const app = await electron.launch({
        // Linux CI (xvfb) has no GPU: without SwiftShader NiiVue gets no WebGL2 context and no volume loads.
        // Same software-GL switches as the render harness (playwright.render.config.ts).
        args: [path.join(FRONTEND_DIR, 'electron', 'main.cjs'), ...(process.env.CI && process.platform === 'linux'
          ? ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
          : [])],
        cwd: FRONTEND_DIR,
        env,
        timeout: 120_000,
      });
      w.app = app; // tracked before the window exists so close() can still kill a half-started app
      if (process.env.CI) {
        // Electron's own output (main process, backend spawn) makes launch failures diagnosable in CI logs.
        app.process().stdout?.on('data', (d) => process.stdout.write(`[electron] ${d}`));
        app.process().stderr?.on('data', (d) => process.stdout.write(`[electron:err] ${d}`));
      }
      // The window can take well over Playwright's 30s default on a cold macOS runner (backend start, Gatekeeper).
      const page = await app.firstWindow({ timeout: 120_000 });
      const errors: string[] = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      await page.waitForLoadState('domcontentloaded');
      w.session = { app, page, errors };
      await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 60_000 });
      await page.locator('.splash-screen').waitFor({ state: 'detached', timeout: 60_000 });
      if (firstLaunch) {
        // Every worker (including retries and filtered runs) starts with empty settings.
        await completeFirstRun(page);
        firstLaunch = false;
      }
      return w.session;
    };
    // app.close() can hang forever when the app never finished starting (macOS CI), which blew the
    // 90s worker teardown. Give it 15s, then kill the process so teardown always finishes.
    w.close = async () => {
      const app: ElectronApplication | undefined = w.session?.app ?? w.app;
      w.session = null;
      w.app = null;
      if (!app) return;
      const proc = app.process();
      const closed = await Promise.race([
        app.close().then(() => true, () => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), 15_000)),
      ]);
      if (!closed && proc.exitCode === null) proc.kill('SIGKILL');
    };
    w.launch = async () => w.session ?? start();
    w.relaunch = async () => { await w.close(); return start(); };
    await use(w);
    await w.close();
    if (process.env.CI) {
      // The main process logs to <state>/logs (desktop.log, setup.log, backend.log); print them before the
      // temp dir goes so a launch that stalls before any window is diagnosable.
      const logs = path.join(stateDir, 'logs');
      for (const f of fs.existsSync(logs) ? fs.readdirSync(logs) : []) {
        const p = path.join(logs, f);
        if (fs.statSync(p).isFile()) console.log(`----- ${f} -----\n${fs.readFileSync(p, 'utf8').slice(-8000)}`);
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }, { scope: 'worker' }],

  meridian: async ({ shared }, use, testInfo) => {
    await use(shared);
    if (testInfo.status !== testInfo.expectedStatus && shared.session) {
      await shared.session.page.screenshot({ path: testInfo.outputPath('failure.png') }).catch(() => {});
    }
  },
});

export { expect };

async function completeFirstRun(page: Page) {
  const disclaimer = page.getByRole('dialog', { name: 'Research software' });
  const agree = disclaimer.getByRole('button', { name: 'I agree, continue' });
  await expect(agree).toBeDisabled();
  await disclaimer.getByRole('checkbox').check();
  await agree.click();
  await expect(disclaimer).toBeHidden();

  const skip = page.getByRole('button', { name: 'Skip setup' });
  await expect(skip).toBeVisible();
  await skip.click();
  await expect(skip).toBeHidden();
}
