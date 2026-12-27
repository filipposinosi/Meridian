// Meridian — Copyright © 2026 Filippo Sinosi. GPL-3.0-or-later with the section 7(b) term in ATTRIBUTION.txt.
const { app, BrowserWindow, dialog, nativeImage, ipcMain, shell, Menu, session, clipboard } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, spawnSync, exec } = require('child_process');
const treeKill = require('tree-kill');
const shellEnv = require('shell-env');
const { resolvePython } = require('./python-path.cjs');
const {
  isProvisioned,
  runtimePython,
  provisionRuntime,
  SETUP_ITEMS,
  setupBundlesPayload,
  bundleIdsToUntick,
  validateSetupSelection,
  extrasForSelection,
  pendingDependenciesForSelection,
  resolveOfflineBundle,
  createOfflineConfirmer,
  extractOfflineArchive,
  SetupError,
  SETUP_MANDATORY_IDS,
} = require('./setup-runtime.cjs');
const { setupStrings } = require('./setup-strings.cjs');
const { runtimeConfig } = require('./runtime-config.cjs');
const { createRotatingLog, clearStaleBlobs } = require('./desktop-diagnostics.cjs');
const { initAutoUpdater } = require('./updater.cjs');
const os = require('os');
const http = require('http');
const net = require('net');

// --smoke-test (or MERIDIAN_SMOKE_TEST=1): headless end-to-end check used by
// release CI. Isolated temp state dir, non-interactive provisioning, backend
// health, authenticated renderer API call, clean renderer console; exit 0/1.
const SMOKE = process.argv.includes('--smoke-test') || process.env.MERIDIAN_SMOKE_TEST === '1';
const SMOKE_TIMEOUT_MS = Number(process.env.MERIDIAN_SMOKE_TIMEOUT_MS) || 15 * 60 * 1000;
if (SMOKE && !process.env.MERIDIAN_STATE_ROOT) {
  process.env.MERIDIAN_STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-smoke-'));
}
// Dev mode keeps 8000 (the Vite proxy targets it). Packaged/smoke runs pick a
// free loopback port at startup (see pickBackendPort) and hand it to the
// renderer as the `backendPort` query parameter. MERIDIAN_BACKEND_PORT forces
// a preferred port.
let BACKEND_PORT = Number(process.env.MERIDIAN_BACKEND_PORT) || 8000;
// Debug/QA hook: MERIDIAN_SETUP_CAPTURE=<dir> auto-begins first-run setup in a
// throwaway state dir, screenshots the setup window on the first error (or
// after 20s), writes setup-window.png + setup-window.txt there, and exits.
// MERIDIAN_PBS_BASE_URL overrides the Python download host (failure simulation).
// Debug/test env overrides (MERIDIAN_SETUP_CAPTURE, MERIDIAN_PBS_BASE_URL,
// MERIDIAN_DOWNLOAD_CACHE) are honoured only for unpackaged builds or
// --smoke-test runs, never in a shipped app. Even then the downloaded archive
// must still match its pinned SHA256.
const ENV_OVERRIDES_ALLOWED = !app.isPackaged || SMOKE;
const SETUP_CAPTURE_DIR = ENV_OVERRIDES_ALLOWED ? (process.env.MERIDIAN_SETUP_CAPTURE || '') : '';
const PBS_BASE_URL_OVERRIDE = ENV_OVERRIDES_ALLOWED ? (process.env.MERIDIAN_PBS_BASE_URL || '') : '';
const DOWNLOAD_CACHE_DIR = ENV_OVERRIDES_ALLOWED ? (process.env.MERIDIAN_DOWNLOAD_CACHE || '') : '';
// MERIDIAN_E2E=1 (Playwright suite): never show/focus the window or the dock icon.
const E2E_HEADLESS_WINDOW = process.env.MERIDIAN_E2E === '1' && ENV_OVERRIDES_ALLOWED;
if (E2E_HEADLESS_WINDOW && app.dock) app.dock.hide();
const smokeLog = (m) => { if (SMOKE) console.log(`[smoke ${new Date().toISOString()}] ${m}`); };

// ---- Window / IPC hardening ------------------------------------------------
// Only these https destinations may be opened (in the system browser) from a
// window; everything else is denied. Mirrors the links the app ships.
const EXTERNAL_ALLOWLIST = [
  { host: 'github.com', pathPrefixes: [
    '/filipposinosi/Meridian/', '/ANTsX/ANTs', '/BBillot/', '/Deep-MI/', '/MIC-DKFZ/TractSeg',
    '/BrainLesion/', '/neurolabusc/nii2mesh',
  ] },
  { host: 'dsi-studio.labsolver.org' },
  { host: 'docs.docker.com' },
  { host: 'desktop.docker.com' },
  { host: 'get.docker.com' },
  { host: 'www.mrtrix.org' },
  { host: 'mrtrix.readthedocs.io' },
  { host: 'scilpy.readthedocs.io' },
  { host: 'surfer.nmr.mgh.harvard.edu' },
];

function isAllowedExternalUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_e) { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const entry = EXTERNAL_ALLOWLIST.find((e) => e.host === u.hostname);
  if (!entry) return false;
  if (!entry.pathPrefixes) return true;
  return entry.pathPrefixes.some((prefix) => u.pathname === prefix.replace(/\/$/, '') || u.pathname.startsWith(prefix));
}

const OWN_FILE_PATHS = () => [
  path.join(isPackagedBuild ? app.getAppPath() : FRONTEND_DIR, 'dist', 'index.html'),
  path.join(__dirname, 'setup.html'),
].map((p) => pathToFileURL(p).pathname);

/** True when `raw` is one of the app's own pages (file:// index/setup, or the Vite dev URL in dev). */
function isOwnUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_e) { return false; }
  if (u.protocol === 'file:') return OWN_FILE_PATHS().includes(u.pathname);
  if (isDev) return u.origin === 'http://127.0.0.1:5173' || u.origin === 'http://localhost:5173';
  return false;
}

function hardenWebContents(contents) {
  contents.on('console-message', (event) => {
    const level = String(event.level);
    if (!['warning', 'error', '2', '3'].includes(level)) return;
    const source = String(event.sourceId || '').replace(/([?&]token=)[^&]*/g, '$1[redacted]');
    log(`[renderer] ${level}: ${event.message} (${source}:${event.lineNumber})`);
  });
  contents.on('render-process-gone', (_event, details) => log(`Renderer exited: ${JSON.stringify(details)}`));
  contents.on('did-fail-load', (_event, code, description, url) => log(`Page load failed (${code}): ${description} ${String(url).split('?')[0]}`));
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url).catch((e) => log(`openExternal failed: ${e.message}`));
    else log(`Blocked window.open to ${url}`);
    return { action: 'deny' };
  });
  const guard = (event, url) => {
    if (isOwnUrl(url)) return;
    event.preventDefault();
    if (isAllowedExternalUrl(url)) shell.openExternal(url).catch(() => {});
    else log(`Blocked navigation to ${url}`);
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/** Reject IPC calls that do not originate from the app's own pages. */
function assertOwnSender(event) {
  const url = event?.senderFrame?.url || '';
  if (!isOwnUrl(url)) throw new Error('IPC denied: untrusted sender');
}
function ownIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertOwnSender(event);
    return handler(event, ...args);
  });
}

// setup:* channels are accepted only from the first-run setup window itself.
function setupIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertOwnSender(event);
    if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error('IPC denied: not the setup window');
    return handler(event, ...args);
  });
}

const isPackagedBuild = app.isPackaged;
const { isDev, stateDir } = runtimeConfig({
  isPackaged: isPackagedBuild, env: process.env, platform: process.platform,
  home: app.getPath('home'), appData: app.getPath('appData'),
});

// Single-instance guard: a second launch (double-clicked AppImage, archetype
// of the receipt-poisoning race) focuses the running window instead of
// provisioning the shared state directory concurrently.
// Test/capture runs bypass the lock, so they must never share Chromium state
// (or blob cleanup) with the normal running app.
const isolatedBrowserProfile = (SMOKE || SETUP_CAPTURE_DIR)
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-browser-test-')) : null;
// Chromium's profile (caches, blob_storage, Local Storage) lives under
// Meridian's own state dir instead of ~/.../meridian-frontend. Must run before
// requestSingleInstanceLock, which is keyed on userData.
const chromiumProfile = isolatedBrowserProfile || path.join(stateDir, 'chromium');
fs.mkdirSync(chromiumProfile, { recursive: true });
app.setPath('userData', chromiumProfile);
app.setPath('sessionData', chromiumProfile);
const LEGACY_PROFILE_ENTRIES = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'blob_storage',
  'Local Storage', 'Session Storage', 'Shared Dictionary', 'SharedStorage', 'IndexedDB',
  'Network', 'Partitions', 'Preferences', 'Cookies', 'Cookies-journal', 'Trust Tokens',
  'Trust Tokens-journal', 'DIPS', 'DIPS-wal', 'Dictionaries', 'WebStorage', 'Service Worker',
  'Crashpad', 'component_crx_cache', 'extensions_crx_cache', 'Local State', 'SingletonLock',
  'SingletonCookie', 'SingletonSocket', 'ShaderCache', 'VideoDecodeStats', 'LOCK', 'LOG',
  'Session Data', '.DS_Store', 'Visited Links', 'History',
]);
/** Delete the pre-move Chromium profile only if it holds nothing but Chromium files. */
function removeLegacyProfile() {
  if (SMOKE || SETUP_CAPTURE_DIR) return;
  const legacy = path.join(app.getPath('appData'), 'meridian-frontend');
  if (legacy === chromiumProfile || !fs.existsSync(legacy)) return;
  try {
    const unexpected = fs.readdirSync(legacy).filter((n) => !LEGACY_PROFILE_ENTRIES.has(n));
    if (unexpected.length) {
      pendingLogs.push(`Legacy profile ${legacy} left in place; unexpected entries: ${unexpected.join(', ')}`);
      return;
    }
    fs.rmSync(legacy, { recursive: true, force: true });
    pendingLogs.push(`Removed legacy Chromium profile ${legacy}`);
  } catch (error) { pendingLogs.push(`Legacy profile cleanup failed: ${error.message}`); }
}
const pendingLogs = [];
const gotSingleInstanceLock = (SMOKE || SETUP_CAPTURE_DIR) ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // Losing instance: no profile migration/deletion; the 'ready' handler also
  // returns early, so nothing else runs.
  app.quit();
} else {
  removeLegacyProfile();
}

// Per-launch loopback token. Minted once per process, handed to the backend
// via the environment and to the renderer via IPC; the backend rejects
// loopback requests without it (see backend/app/main.py).
const LOOPBACK_TOKEN = crypto.randomBytes(32).toString('hex');

// Packaged layout (electron-builder `extraResources`): backend sources, config
// and recon live as real files directly under process.resourcesPath, outside
// the asar. Development layout is the source checkout (repo root).
const RESOURCES_ROOT = isPackagedBuild
  ? process.resourcesPath
  : path.resolve(__dirname, '..', '..');
const BACKEND_DIR = path.join(RESOURCES_ROOT, 'backend');
// Only meaningful in development (packaged builds serve dist/ from the asar
// and never spawn a Vite server); still defined so dev helpers keep working.
const FRONTEND_DIR = path.join(RESOURCES_ROOT, 'frontend');
const RESOURCES_DIR_CANDIDATES = [
  path.join(__dirname, 'resources'),
  path.join(process.resourcesPath, 'resources'),
  process.resourcesPath
];
const ICON_PATH = RESOURCES_DIR_CANDIDATES.map((dir) => path.join(dir, 'icon.png')).find((candidate) => {
  try {
    return fs.existsSync(candidate);
  } catch (error) {
    return false;
  }
});

const APP_NAME = 'Meridian';
app.name = APP_NAME;
// Bound Chromium's HTTP cache without discarding persisted UI preferences.
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
let mainWindow = null;
let backendProcess = null;
let frontendProcess = null;
let isShutdownInitiated = false;
let shutdownPromise = null;
let resolvedEnv = null;
let logStream = null;
let currentLogFile = null;

function openLogStream() {
  if (logStream) {
    return logStream;
  }
  if (!app.isReady()) {
    return null;
  }
  const logDir = path.join(stateDir, 'logs');
  try {
    currentLogFile = path.join(logDir, 'desktop.log');
    logStream = createRotatingLog(currentLogFile);
  } catch (error) {
    currentLogFile = null;
    console.error(`Cannot open desktop log: ${error.message}`);
    logStream = { write: (line) => console.error(line), end: () => {} };
  }
  return logStream;
}

function writeLog(line) {
  // Network diagnostics can include authenticated URLs; never persist the token.
  const redacted = String(line).replaceAll(LOOPBACK_TOKEN, '[redacted]');
  try { logStream?.write(redacted); } catch (error) {
    // Disk/full/permissions failures must remain diagnosable in the terminal.
    console.error(`[logging failed: ${error.message}] ${redacted}`);
  }
}

function log(message) {
  const line = `[Electron] ${message}`;
  if (app.isReady() && !logStream) {
    openLogStream();
  }
  if (logStream) {
    writeLog(`${new Date().toISOString()} ${line}\n`);
  }
}

async function prepareEnvironment() {
  if (!app.isReady()) {
    await app.whenReady();
  }
  if (!logStream) {
    openLogStream();
    if (currentLogFile) {
      log(`Logging to ${currentLogFile}`);
      for (const line of pendingLogs.splice(0)) log(line);
    }
  }
  if (!resolvedEnv) {
    try {
      const shellEnvironment = await shellEnv();
      resolvedEnv = {
        ...shellEnvironment,
        ...process.env,
        PATH: [shellEnvironment.PATH, process.env.PATH].filter(Boolean).join(path.delimiter)
      };
      log('Loaded environment from login shell.');
    } catch (error) {
      resolvedEnv = { ...process.env };
      log(`Falling back to process environment: ${error.message}`);
    }
  }
  return resolvedEnv;
}

function ensureFrontendDependencies() {
  const nodeModules = path.join(FRONTEND_DIR, 'node_modules');
  if (!fs.existsSync(nodeModules)) {
    log('Installing frontend dependencies (npm install)...');
    const installResult = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install'], {
      cwd: FRONTEND_DIR,
      stdio: 'inherit',
    });
    if (installResult.error || installResult.status !== 0) {
      throw installResult.error || new Error(`npm install failed with code ${installResult.status}`);
    }
  }
}

const smokeTail = [];
const backendStderrTail = [];
function attachLogging(child, label) {
  if (!child) return;
  child.stdout?.on('data', (chunk) => {
    const text = chunk.toString();
    writeLog(`${new Date().toISOString()} [${label} STDOUT] ${text}`);
  });
  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString();
    if (SMOKE) { smokeTail.push(`[${label}] ${text}`); if (smokeTail.length > 60) smokeTail.shift(); }
    if (label === 'BACKEND') {
      backendStderrTail.push(...text.split('\n').filter((l) => l.trim()));
      if (backendStderrTail.length > 20) backendStderrTail.splice(0, backendStderrTail.length - 20);
    }
    writeLog(`${new Date().toISOString()} [${label} STDERR] ${text}`);
  });
}

function canListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** Preferred port if bindable, else an OS-assigned free loopback port. */
async function pickBackendPort(preferred) {
  if (await canListen(preferred)) return preferred;
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

let setupWindow = null;
let setupCompletion = null;
// Setup events emitted before the setup renderer finishes loading would be
// lost (no listener yet) and the window would hang on "Starting…", so they
// are buffered here and flushed on did-finish-load.
let setupEventBuffer = [];
let setupRendererReady = false;

let captureHook = null;
function sendSetupEvent(payload) {
  if (captureHook) captureHook(payload);
  if (!setupRendererReady) {
    setupEventBuffer.push(payload);
    return;
  }
  try {
    setupWindow?.webContents.send('setup:event', payload);
  } catch (error) {
    log(`Setup window unreachable: ${error.message}`);
  }
}

function flushSetupEvents() {
  setupRendererReady = true;
  const pending = setupEventBuffer;
  setupEventBuffer = [];
  for (const payload of pending) {
    sendSetupEvent(payload);
  }
}

// Same-process guard for the Retry path: the setup window only hides its
// buttons once a progress event round-trips back, so a fast double-click
// would otherwise run two provisionRuntime calls over the same state dir.
let provisionInFlight = false;
// Wizard selections confirmed via `setup:begin`, remembered so `setup:retry`
// re-runs provisioning with the same choices (unselected optionals stay
// skipped across retries).
let setupSelections = null;
// Aborted when the setup window closes (or the app quits): stops the download
// and kills pip/venv child processes instead of leaving them running.
let setupAbort = null;
const setupLogPath = () => path.join(stateDir, 'logs', 'setup.log');

/**
 * Offline bundle (no-internet fallback) lookup: env MERIDIAN_OFFLINE_BUNDLE,
 * <state>/offline/, then meridian-offline-*.tar.gz next to the app/AppImage or
 * in Downloads. Smoke runs only honour the explicit env var so a developer's
 * Downloads folder never changes what CI-style smoke tests exercise.
 */
// Auto-discovered bundles (Downloads / next to the app) need explicit consent.
const confirmDiscoveredOffline = createOfflineConfirmer(async (filePath) => {
  const { table } = setupStrings(app.getLocale());
  const options = {
    type: 'question',
    buttons: [table.offlineConfirmYes, table.offlineConfirmNo],
    defaultId: 1,
    cancelId: 1,
    title: table.offlineConfirmTitle,
    message: table.offlineConfirmTitle,
    detail: table.offlineConfirmDetail.replace('{path}', filePath),
  };
  const parent = setupWindow && !setupWindow.isDestroyed() ? setupWindow : null;
  const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return result.response === 0;
});

async function findOfflineForSetup() {
  const exeDir = path.dirname(app.getPath('exe'));
  const searchDirs = SMOKE ? [] : [
    process.env.APPIMAGE ? path.dirname(process.env.APPIMAGE) : null,
    // macOS: the folder holding Meridian.app; Linux: the install dir (.deb).
    process.platform === 'darwin' ? path.resolve(exeDir, '..', '..', '..') : exeDir,
    app.getPath('downloads'),
  ].filter(Boolean);
  return resolveOfflineBundle({
    env: SMOKE ? { MERIDIAN_OFFLINE_BUNDLE: process.env.MERIDIAN_OFFLINE_BUNDLE } : process.env,
    stateDir,
    searchDirs,
    version: app.getVersion(),
    confirmDiscovered: confirmDiscoveredOffline,
    logLine: (line) => log(`[offline] ${line}`),
  });
}

const pendingDependenciesPath = () => path.join(stateDir, 'pending-dependencies.json');

async function runProvisionAttempt(selections) {
  if (provisionInFlight) {
    log('Setup attempt already in flight; ignoring duplicate retry.');
    return;
  }
  provisionInFlight = true;
  try {
    const candidate = selections !== undefined ? selections : setupSelections;
    const check = validateSetupSelection(candidate);
    if (!check.valid) {
      const detail = check.missingMandatory.length > 0
        ? `missing mandatory items: ${check.missingMandatory.join(', ')}`
        : `unknown items: ${check.unknown.join(', ')}`;
      throw new Error(`Setup cannot start (${detail}).`);
    }
    setupSelections = [...new Set(candidate)];
    setupAbort = new AbortController();
    const offline = await findOfflineForSetup();
    if (offline) log(`Using offline bundle (${offline.source}): ${offline.dir}`);
    await provisionRuntime({
      stateDir,
      backendDir: BACKEND_DIR,
      extras: extrasForSelection(setupSelections),
      ...(offline ? { offlineDir: offline.dir, appVersion: app.getVersion() } : {}),
      ...(PBS_BASE_URL_OVERRIDE ? { baseUrl: PBS_BASE_URL_OVERRIDE, retryDelayMs: 300 } : {}),
      ...(DOWNLOAD_CACHE_DIR ? { cacheDir: DOWNLOAD_CACHE_DIR } : {}),
      signal: setupAbort.signal,
      logFile: setupLogPath(),
      onProgress: (event) => sendSetupEvent({ type: 'progress', ...event }),
    });
    // Tools picked in the wizard need the running backend: hand them to the app, which installs them on first launch.
    try {
      const pending = pendingDependenciesForSelection(setupSelections);
      if (pending.length) fs.writeFileSync(pendingDependenciesPath(), JSON.stringify(pending));
    } catch (error) {
      log(`Could not record pending dependency installs: ${error.message}`);
    }
    sendSetupEvent({ type: 'progress', phase: 'done', message: 'Setup complete.', percent: 100 });
    log('First-run setup completed.');
    const completion = setupCompletion;
    setupCompletion = null;
    completion?.resolve();
    setupWindow?.close();
  } catch (error) {
    log(`First-run setup failed: ${error.message}`);
    if (error?.code !== 'cancelled') {
      sendSetupEvent({
        type: 'error',
        message: String(error?.message || error),
        code: error?.code || 'generic',
        details: error?.details || {},
        logPath: setupLogPath(),
      });
    }
  } finally {
    setupAbort = null;
    provisionInFlight = false;
  }
}

/**
 * First launch of a packaged build provisions the Python runtime and backend
 * dependencies into the user state directory (lightweight installer: the
 * download happens here, with progress and retry, not inside the bundle).
 * Opens the multistage setup wizard (setup.html) and waits: provisioning
 * starts only when the renderer confirms its selections via `setup:begin`.
 * Resolves once provisioned; rejects when the user closes the window.
 */
// Rejection code for a deliberate close of the setup window (quit silently).
const SETUP_CLOSED_CODE = 'MERIDIAN_SETUP_CLOSED';

function runFirstRunSetup() {
  if (setupCompletion) {
    return setupCompletion.promise;
  }
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  setupCompletion = { promise, resolve: resolveFn, reject: rejectFn };

  setupWindow = new BrowserWindow({
    width: 720,
    height: 620,
    title: setupStrings(app.getLocale()).table.windowTitle,
    backgroundColor: '#FAF8F3',
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload-setup.cjs'),
    },
  });
  hardenWebContents(setupWindow.webContents);
  setupWindow.on('closed', () => {
    setupAbort?.abort();
    setupWindow = null;
    setupRendererReady = false;
    if (setupCompletion && !isProvisioned(stateDir, { backendDir: BACKEND_DIR })) {
      const pending = setupCompletion;
      setupCompletion = null;
      const closed = new Error('Setup was closed before completing.');
      closed.code = SETUP_CLOSED_CODE;
      pending.reject(closed);
    } else {
      setupCompletion = null;
    }
  });
  setupWindow.webContents.on('did-finish-load', () => {
    flushSetupEvents();
    if (SETUP_CAPTURE_DIR) captureSetupWindow();
  });
  setupWindow.loadFile(path.join(__dirname, 'setup.html')).catch((error) => {
    log(`Failed to load setup window: ${error.message}`);
  });
  // No auto-start: the wizard collects the user's requirements selection
  // first and the `setup:begin` handler below kicks off provisioning.
  return promise;
}

function captureSetupWindow() {
  const win = setupWindow;
  const finish = async () => {
    try {
      fs.mkdirSync(SETUP_CAPTURE_DIR, { recursive: true });
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(SETUP_CAPTURE_DIR, 'setup-window.png'), image.toPNG());
      const text = await win.webContents.executeJavaScript('document.getElementById("install").innerText');
      fs.writeFileSync(path.join(SETUP_CAPTURE_DIR, 'setup-window.txt'), text);
      console.log(`[capture] ${text.replace(/\n+/g, ' | ')}`);
    } catch (error) {
      console.error(`[capture] failed: ${error.message}`);
    }
    await shutdownApp();
  };
  setTimeout(finish, 20_000).unref();
  captureHook = (payload) => { if (payload.type === 'error') setTimeout(finish, 700); };
  win.webContents.executeJavaScript(
    "setTimeout(() => { document.getElementById('to2').click(); document.getElementById('to3').click(); document.getElementById('begin').click(); }, 1500);"
  ).catch(() => {});
}

async function resolveBackendPython() {
  const env = await prepareEnvironment();
  if (!isPackagedBuild) {
    const resolved = resolvePython(RESOURCES_ROOT, env);
    log(`Using resolved Python: ${resolved}`);
    return resolved;
  }
  // Packaged builds always use the first-run provisioned runtime: a single
  // provisioned path, no interpreter override.
  if (!isProvisioned(stateDir, { backendDir: BACKEND_DIR })) {
    log('Packaged runtime not provisioned; running first-run setup.');
    if (SMOKE) {
      const t0 = Date.now();
      let lastPhase = '';
      let downloadedAny = false;
      const offline = await findOfflineForSetup();
      if (process.env.MERIDIAN_OFFLINE_BUNDLE && !offline) throw new Error('MERIDIAN_OFFLINE_BUNDLE is set but no usable offline bundle was found');
      if (offline) smokeLog(`offline bundle (${offline.source}): ${offline.dir}`);
      await provisionRuntime({
        stateDir, backendDir: BACKEND_DIR, extras: extrasForSelection(SETUP_MANDATORY_IDS),
        // Offline smoke: any accidental download targets a dead local port and fails.
        ...(offline ? { offlineDir: offline.dir, appVersion: app.getVersion(), baseUrl: 'http://127.0.0.1:9', retryDelayMs: 1 } : {}),
        ...(!offline && PBS_BASE_URL_OVERRIDE ? { baseUrl: PBS_BASE_URL_OVERRIDE } : {}),
        ...(DOWNLOAD_CACHE_DIR ? { cacheDir: DOWNLOAD_CACHE_DIR } : {}),
        logFile: path.join(stateDir, 'logs', 'setup.log'),
        onProgress: (e) => { if (typeof e.downloadedBytes === 'number') downloadedAny = true; if (e.phase !== lastPhase) { lastPhase = e.phase; smokeLog(`provision: ${e.phase} ${e.message || ''}`); } },
      });
      try {
        const line = fs.readFileSync(path.join(stateDir, 'logs', 'setup.log'), 'utf8').split('\n').filter((l) => /Integrity check/.test(l)).pop();
        if (line) smokeLog(`setup log: ${line.replace(/^\S+ /, '')}`);
      } catch (_e) { /* ignore */ }
      if (offline) {
        const setupLog = fs.readFileSync(path.join(stateDir, 'logs', 'setup.log'), 'utf8');
        if (downloadedAny || /Download(ing)? (attempt|failed)|Downloading Python/.test(setupLog) || !/Offline mode: .*--no-index/.test(setupLog)) {
          throw new Error('offline provisioning touched the network (download path was taken)');
        }
        smokeLog('offline provisioning ok: pip --no-index, PBS download path not taken');
      }
      smokeLog(`provisioning finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } else {
      await runFirstRunSetup();
    }
  }
  const provisioned = runtimePython(stateDir);
  log(`Using provisioned Python: ${provisioned}`);
  return provisioned;
}

/** `pythonExecutable`'s directory first when it belongs to a venv; falls back to `current` otherwise. */
function backendPath(pythonExecutable, current) {
  const binDir = path.dirname(pythonExecutable);
  const isVenv = fs.existsSync(path.join(path.dirname(binDir), 'pyvenv.cfg'));
  return isVenv ? [binDir, current].filter(Boolean).join(path.delimiter) : current;
}

async function spawnBackend(reason = 'initial') {
  if (backendProcess) {
    return backendProcess;
  }
  const pythonExecutable = await resolveBackendPython();
  const baseEnv = await prepareEnvironment();
  const env = {
    ...baseEnv, PYTHONPATH: BACKEND_DIR,
    // The venv's bin dir (dcm2bids_scaffold, dcm2niix, uv...) must be on PATH for the backend's subprocesses.
    PATH: backendPath(pythonExecutable, baseEnv.PATH),
    MERIDIAN_STATE_ROOT: stateDir, MERIDIAN_DEV: isDev ? '1' : '0',
    MERIDIAN_PACKAGED: (isPackagedBuild || (SMOKE && !isDev)) ? '1' : '0',
    MERIDIAN_LOOPBACK_TOKEN: LOOPBACK_TOKEN,
    MERIDIAN_PARENT_PID: String(process.pid),
    // Packaged backend sources live in extraResources, not next to the
    // Python package: point resource resolution at them explicitly.
    ...(isPackagedBuild ? { MERIDIAN_RESOURCE_ROOT: RESOURCES_ROOT } : {}),
  };

  const args = ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(BACKEND_PORT), '--no-access-log'];
  if (isDev) {
    args.push('--reload');
  }
  
  log(`Starting backend (${reason}) with ${pythonExecutable}`);
  log(`Python executable exists: ${fs.existsSync(pythonExecutable)}`);
  log(`isPackagedBuild: ${isPackagedBuild}`);
  log(`Backend directory: ${BACKEND_DIR}`);
  log(`Environment PATH: ${env.PATH}`);
  
  try {
    backendProcess = spawn(pythonExecutable, args, {
      cwd: BACKEND_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false
    });
    
    backendProcess.on('error', (error) => {
      log(`Backend process error: ${error.message}`);
      if (SMOKE) return smokeFail(`backend spawn error: ${error.message}`);
      dialog.showErrorBox('Backend error', `Failed to start backend: ${error.message}`);
    });
    
    backendProcess.on('exit', (code, signal) => {
      log(`Backend exited (code=${code}, signal=${signal})`);
      backendProcess = null;
      if (app.isQuitting || isShutdownInitiated) {
        return;
      }
      if (SMOKE) return smokeFail(`backend exited unexpectedly (code=${code}, signal=${signal})`);
      const tail = backendStderrTail.slice(-8).join('\n');
      dialog.showErrorBox('Backend stopped', [
        'The backend exited unexpectedly. The app will close.',
        tail && `\nLast output:\n${tail}`,
        currentLogFile && `\nFull log: ${currentLogFile}`,
      ].filter(Boolean).join('\n'));
      app.quit();
    });
    
    backendProcess.on('spawn', () => {
      log(`Backend process spawned successfully with PID: ${backendProcess.pid}`);
    });
    
    attachLogging(backendProcess, 'BACKEND');
    log(`Backend spawn initiated`);
  } catch (error) {
    log(`Failed to spawn backend: ${error.message}`);
    dialog.showErrorBox('Backend error', `Failed to start backend: ${error.message}`);
  }

  return backendProcess;
}

async function spawnFrontend() {
  if (!isDev || frontendProcess) {
    return frontendProcess;
  }

  try {
    ensureFrontendDependencies();
  } catch (error) {
    dialog.showErrorBox('Dependency install failed', error.message || String(error));
    app.quit();
    return null;
  }

  const env = {
    ...(await prepareEnvironment()),
    BROWSER: 'none',
  };
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  log('Starting Vite dev server');
  frontendProcess = spawn(command, ['run', 'dev', '--', '--port', '5173', '--host', '127.0.0.1'], {
    cwd: FRONTEND_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachLogging(frontendProcess, 'FRONTEND');

  frontendProcess.on('exit', (code, signal) => {
    log(`Frontend dev server exited (code=${code}, signal=${signal})`);
    frontendProcess = null;
    if (!app.isQuitting && !isShutdownInitiated) {
      dialog.showErrorBox('Frontend stopped', 'Frontend dev server exited unexpectedly. The app will close.');
      app.quit();
    }
  });

  frontendProcess.on('error', (error) => {
    log(`Frontend process failed: ${error.message}`);
    dialog.showErrorBox('Frontend error', `Failed to start frontend: ${error.message}`);
  });
  return frontendProcess;
}

// Long enough for the backend to docker rm -f its containers on SIGTERM.
const KILL_GRACE_MS = 15000;

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

// POSIX: all descendant PIDs of `rootPid` (breadth-first via pgrep -P), root excluded.
function listDescendantPids(rootPid) {
  const pids = [rootPid];
  for (let i = 0; i < pids.length && pids.length < 512; i += 1) {
    const r = spawnSync('pgrep', ['-P', String(pids[i])], { encoding: 'utf8', timeout: 1000 });
    for (const line of String(r.stdout || '').split('\n')) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 1) pids.push(n);
    }
  }
  return pids.slice(1);
}

// SIGTERM the process tree; if the child has not exited after a grace period,
// escalate to SIGKILL. Bounded (grace + 2 s) so quit can never hang.
function killProcess(child, { rootFirst = false } = {}) {
  return new Promise((resolve) => {
    if (!child || !child.pid || hasExited(child)) {
      return resolve();
    }
    const { pid } = child;
    const exited = new Promise((done) => child.once('exit', done));
    const waitFor = (ms) => new Promise((done) => {
      const timer = setTimeout(() => done(false), ms);
      exited.then(() => { clearTimeout(timer); done(true); });
    });
    const kill = (signal, rootOnly = false) => new Promise((done) => {
      if (rootOnly) {
        // The backend's own teardown (docker rm -f, children) needs its process tree alive.
        try { process.kill(pid, signal); } catch (_e) { /* already gone */ }
        return done();
      }
      treeKill(pid, signal, (error) => {
        if (error && error.code !== 'ESRCH') {
          log(`Failed to ${signal} process ${pid}: ${error.message}`);
        }
        done();
      });
    });
    (async () => {
      const rootOnly = rootFirst && process.platform !== 'win32';
      // Root-only SIGTERM lets the backend exit first, orphaning untracked subprocess.run
      // children; snapshot them now so stragglers can be killed afterwards.
      const descendants = rootOnly ? listDescendantPids(pid) : [];
      const reapDescendants = () => {
        for (const p of descendants) {
          try { process.kill(p, 0); process.kill(p, 'SIGKILL'); } catch (_e) { /* already gone */ }
        }
      };
      await kill('SIGTERM', rootOnly);
      if (await waitFor(KILL_GRACE_MS)) return reapDescendants();
      log(`Process ${pid} ignored SIGTERM for ${KILL_GRACE_MS} ms; sending SIGKILL`);
      await kill('SIGKILL');
      await waitFor(2000);
      reapDescendants();
    })().then(resolve, resolve);
  });
}

// Best-effort synchronous kill for the process 'exit' handler, where async
// tree-kill cannot complete. The children are not group leaders, so on POSIX
// walk descendants with pgrep -P; on Windows use taskkill /T.
function killTreeSync(child) {
  if (!child || !child.pid || hasExited(child)) return;
  const { pid } = child;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 3000, windowsHide: true });
      return;
    }
    const pids = [pid, ...listDescendantPids(pid)];
    for (const p of pids.reverse()) {
      try { process.kill(p, 'SIGKILL'); } catch (_e) { /* already gone */ }
    }
  } catch (_e) { /* best effort */ }
}

// Polls `check` every 500 ms until it resolves true; rejects after `timeoutMs` (default 60 s) or as soon as `failIf` returns a message.
async function waitUntil(check, label, { timeoutMs = 60_000, failIf } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reason = failIf?.();
    if (reason) throw new Error(reason);
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function tcpOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}

async function waitForBackend() {
  log(`Waiting for backend (tcp:${BACKEND_PORT})...`);
  const proc = backendProcess;
  await waitUntil(() => tcpOpen(BACKEND_PORT), `backend on tcp:${BACKEND_PORT}`, {
    // First launch after provisioning can be slow (cold imports, OS scanning a fresh venv).
    timeoutMs: 180_000,
    failIf: () => (!proc || hasExited(proc)
      ? `Backend process exited before becoming reachable (code=${proc?.exitCode ?? 'n/a'}, signal=${proc?.signalCode ?? 'none'}). See the desktop log.`
      : null),
  });
  log('Backend is reachable.');
}

async function waitForFrontend() {
  log('Waiting for frontend (http://127.0.0.1:5173)...');
  await waitUntil(
    () => fetch('http://127.0.0.1:5173').then((res) => res.status >= 200 && res.status < 400),
    'frontend on http://127.0.0.1:5173',
  );
  log('Frontend is reachable.');
}

function getIconImage() {
  if (!ICON_PATH || !fs.existsSync(ICON_PATH)) {
    return undefined;
  }
  try {
    const image = nativeImage.createFromPath(ICON_PATH);
    if (!image.isEmpty()) {
      if (process.platform === 'darwin') {
        app.dock.setIcon(image);
      }
      return image;
    }
  } catch (error) {
    log(`Failed to load icon: ${error.message}`);
  }
  return undefined;
}

let smokeDone = false;
function smokeFinish(code, reason) {
  if (smokeDone) return;
  smokeDone = true;
  const line = code === 0 ? `SMOKE TEST PASSED: ${reason}` : `SMOKE TEST FAILED: ${reason}`;
  (code === 0 ? console.log : console.error)(line);
  if (code !== 0 && smokeTail.length) console.error(`--- last backend stderr ---\n${smokeTail.join('')}`);
  isShutdownInitiated = true;
  app.isQuitting = true;
  cleanUpChildProcesses().finally(() => {
    if (!process.env.MERIDIAN_SMOKE_KEEP_STATE) {
      try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
    }
    app.exit(code);
  });
}
function smokeFail(reason) { smokeFinish(1, reason); }

function httpGetJson(pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: BACKEND_PORT, path: pathname, headers, timeout: 5000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

async function smokeCheckBackend() {
  const deadline = Date.now() + 120_000;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const status = await httpGetJson('/api/health', {});
      if (status === 200) { smokeLog('backend healthy (/api/health 200)'); break; }
      last = `status ${status}`;
    } catch (e) { last = e.message; }
    if (Date.now() >= deadline) throw new Error(`backend health check failed: ${last}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const noToken = await httpGetJson('/openapi.json', {});
  if (noToken !== 403) throw new Error(`loopback token not enforced (tokenless status ${noToken})`);
  smokeLog('tokenless request rejected (403) as expected');
}

async function smokeLoadRenderer(targetUrl) {
  const errors = [];
  mainWindow.webContents.on('console-message', (event) => {
    if (event.level === 'error') errors.push(String(event.message));
  });
  mainWindow.webContents.on('render-process-gone', (_e, d) => smokeFail(`renderer gone: ${d.reason}`));
  await mainWindow.loadURL(targetUrl);
  smokeLog('renderer did-finish-load');
  await new Promise((r) => setTimeout(r, 4000));
  const result = await mainWindow.webContents.executeJavaScript(`(async () => {
    const root = document.getElementById('root');
    const token = await window.electron.getLoopbackToken();
    let api;
    try {
      const r = await fetch('http://127.0.0.1:${BACKEND_PORT}/api/settings/freesurfer-license?token=' + encodeURIComponent(token));
      api = r.status;
    } catch (e) { api = 'fetch failed: ' + e.message; }
    const apiHits = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.includes('/api/'));
    return { rootChildren: root ? root.children.length : -1, api, apiHits };
  })()`);
  smokeLog(`renderer root children=${result.rootChildren}, authenticated API call -> ${result.api}`);
  if (!(result.rootChildren > 0)) throw new Error('renderer did not mount (empty #root)');
  // The app's own requests (not just the probe above) must target the chosen port.
  const wrongPort = result.apiHits.filter((n) => !n.startsWith(`http://127.0.0.1:${BACKEND_PORT}/`));
  smokeLog(`renderer app API requests: ${result.apiHits.length}, off-port: ${wrongPort.length}`);
  if (result.apiHits.length === 0 || wrongPort.length) throw new Error(`renderer API base mismatch (hits=${result.apiHits.length}, off-port=${wrongPort.slice(0, 2).join(',')})`);
  if (result.api !== 200) throw new Error(`authenticated API call from renderer failed: ${result.api} (CORS/token regression?)`);
  if (errors.length) throw new Error(`renderer console errors: ${errors.slice(0, 5).join(' | ')}`);
}

// 'activate' can fire while the first createWindow is still waiting on setup/backend.
let createWindowInFlight = null;
function createWindow() {
  if (!createWindowInFlight) {
    createWindowInFlight = createWindowOnce().finally(() => { createWindowInFlight = null; });
  }
  return createWindowInFlight;
}

async function createWindowOnce() {
  isShutdownInitiated = false;
  await prepareEnvironment();
  const iconImage = getIconImage();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    title: APP_NAME,
    autoHideMenuBar: false,
    // Hidden until the app has loaded: first-run setup runs in its own window and an empty
    // maximized window behind it would abort setup when closed.
    show: false,
    icon: iconImage || undefined,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload-main.cjs'),
      // Hidden e2e windows must keep timers/rAF running at full speed.
      backgroundThrottling: !E2E_HEADLESS_WINDOW,
    },
  });
  hardenWebContents(mainWindow.webContents);

  mainWindow.on('close', (event) => {
    if (!app.isQuitting && !isShutdownInitiated) {
      event.preventDefault();
      shutdownApp().catch((error) => log(`Shutdown error: ${error.message}`));
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const distDir = isPackagedBuild
    ? path.join(app.getAppPath(), 'dist')
    : path.join(FRONTEND_DIR, 'dist');

  const targetUrl = isDev
    ? 'http://127.0.0.1:5173'
    : `${pathToFileURL(path.join(distDir, 'index.html')).toString()}?backendPort=${BACKEND_PORT}`;

  try {
    await spawnBackend();
    await waitForBackend();

    if (isDev) {
      await spawnFrontend();
      await waitForFrontend();
    }

    if (SMOKE) {
      await smokeCheckBackend();
      await smokeLoadRenderer(targetUrl);
      return smokeFinish(0, 'all checks passed');
    }
    await mainWindow.loadURL(targetUrl);
    if (!E2E_HEADLESS_WINDOW && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.maximize();
      mainWindow.show();
    }
    initAutoUpdater({
      getWindow: () => mainWindow, log,
      // Normal shutdown (kill children) WITHOUT app.exit, so the quit that
      // quitAndInstall() triggers reaches the installer.
      prepareForInstall: async () => {
        isShutdownInitiated = true;
        app.isQuitting = true;
        await cleanUpChildProcesses();
      },
      enabled: isPackagedBuild && !isDev && !SMOKE && process.env.MERIDIAN_DISABLE_UPDATE !== '1',
    });
  } catch (error) {
    if (error?.code === SETUP_CLOSED_CODE) {
      log('Setup window closed by the user; quitting.');
      app.quit();
      return;
    }
    log(`Failed to create window: ${error.message}`);
    if (SMOKE) return smokeFail(`startup error: ${error.message}`);
    dialog.showErrorBox('Startup error', error.message);
    app.quit();
  }
}

function cleanUpChildProcesses() {
  if (shutdownPromise) {
    return shutdownPromise;
  }
  isShutdownInitiated = true;
  setupAbort?.abort();
  const tasks = [killProcess(frontendProcess), killProcess(backendProcess, { rootFirst: true })];
  shutdownPromise = Promise.allSettled(tasks).then(() => {
    frontendProcess = null;
    backendProcess = null;
    shutdownPromise = null;
  });
  return shutdownPromise;
}

async function shutdownApp() {
  if (isShutdownInitiated) {
    await cleanUpChildProcesses();
    return;
  }
  isShutdownInitiated = true;
  app.isQuitting = true;
  await cleanUpChildProcesses();
  if (logStream) {
    logStream.end();
    logStream = null;
  }
  // app.quit() (not app.exit) so will-quit/quit fire and autoInstallOnAppQuit can run
  // the pending update. before-quit lets it through because isShutdownInitiated is set.
  app.quit();
  setTimeout(() => app.exit(0), 10_000).unref();
}

// mainWindow/setupWindow can be null (closing, or during setup); Electron
// throws on a non-window first argument, so fall back to the parentless form.
function showOpenDialogSafe(options) {
  const parent = setupWindow ?? mainWindow;
  return parent && !parent.isDestroyed()
    ? dialog.showOpenDialog(parent, options)
    : dialog.showOpenDialog(options);
}

ownIpc('dialog:selectFolder', async () => {
  const result = await showOpenDialogSafe({
    properties: ['openDirectory'],
    title: 'Select DICOM Folder'
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

ownIpc('dialog:selectLibraryFolder', async () => {
  const result = await showOpenDialogSafe({
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ownIpc('dialog:selectFile', async () => {
  const result = await showOpenDialogSafe({
    properties: ['openFile'],
    title: 'Select FreeSurfer license file',
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

const IMPORT_FILTERS = {
  layer: [{ name: 'NIfTI', extensions: ['nii', 'nii.gz', 'mgz'] }],
  tract: [{ name: 'Tractogram', extensions: ['tck', 'trk'] }],
  mesh: [{ name: '3D object', extensions: ['obj', 'stl', 'gii', 'vtk', 'mz3', 'ply', 'off'] }],
};

ownIpc('dialog:selectImport', async (_event, opts) => {
  const kind = opts && opts.kind;
  const isDicom = kind === 'dicom';
  if (!isDicom && !IMPORT_FILTERS[kind]) return [];
  const result = await showOpenDialogSafe(isDicom
    ? { properties: ['openDirectory', 'multiSelections'] }
    : { properties: ['openFile', 'multiSelections'], filters: IMPORT_FILTERS[kind] });
  return result.canceled ? [] : result.filePaths;
});

function scrubSecrets(text) {
  return String(text)
    .replaceAll(LOOPBACK_TOKEN, '[redacted]')
    .replace(/([?&]token=)[^&\s"']+/g, '$1[redacted]');
}

function openLogsFolder() {
  const dir = path.join(stateDir, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir).catch((error) => log(`Open logs failed: ${error.message}`));
}

function copyDiagnostics() {
  let tail = '';
  try {
    tail = fs.readFileSync(currentLogFile, 'utf8').split('\n').slice(-200).join('\n');
  } catch (_e) { tail = '(no log available)'; }
  let python = 'unknown';
  try {
    const py = runtimePython(stateDir);
    if (py && fs.existsSync(py)) {
      const r = spawnSync(py, ['--version'], { encoding: 'utf8', timeout: 5000 });
      python = `${(r.stdout || r.stderr || '').trim()} (${py})`;
    }
  } catch (_e) { /* keep unknown */ }
  const text = scrubSecrets([
    `Meridian ${app.getVersion()} (${isPackagedBuild ? 'packaged' : 'dev'})`,
    `OS: ${process.platform} ${os.release()} ${process.arch}`,
    `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}`,
    `State dir: ${stateDir}`,
    `Backend port: ${BACKEND_PORT}`,
    `Python: ${python}`,
    `Log file: ${currentLogFile || 'n/a'}`,
    '--- last 200 log lines ---',
    tail,
  ].join('\n'));
  clipboard.writeText(text);
  log('Diagnostics copied to clipboard');
  return true;
}

ownIpc('app:copyDiagnostics', async () => copyDiagnostics());
ipcMain.on('app:rendererError', (event, message) => {
  if (!isOwnUrl(event?.senderFrame?.url || '')) return;
  // Scrub first so a token cut by truncation cannot leak a partial value.
  log(`[renderer] ${scrubSecrets(message ?? '').slice(0, 4000)}`);
});
ownIpc('app:getLoopbackToken', async () => LOOPBACK_TOKEN);
ownIpc('app:showLogs', async () => {
  return openLogsFolder();
});

// Read-once: the renderer installs these (in order) and the file is removed.
ownIpc('app:takePendingDependencies', async () => {
  const file = pendingDependenciesPath();
  try {
    const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : [];
  } catch (_error) {
    return [];
  }
});

setupIpc('setup:getItems', async () => ({ items: SETUP_ITEMS, bundles: setupBundlesPayload() }));
setupIpc('setup:bundleUntick', async (_event, bundleId, selectedBundleIds) => bundleIdsToUntick(bundleId, selectedBundleIds));

setupIpc('setup:begin', async (_event, selections) => {
  await runProvisionAttempt(selections);
});

setupIpc('setup:retry', async () => {
  await runProvisionAttempt();
});

// "Use offline bundle..." (shown after a network error): pick a
// meridian-offline-*.tar.gz, extract+validate it into <state>/offline, retry.
let offlinePicking = false;
setupIpc('setup:useOfflineBundle', async () => {
  if (offlinePicking || provisionInFlight || !setupWindow) return;
  offlinePicking = true;
  try {
    const result = await dialog.showOpenDialog(setupWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Meridian offline bundle', extensions: ['gz'] }],
    });
    if (result.canceled || !result.filePaths[0]) return;
    sendSetupEvent({ type: 'progress', phase: 'extract', message: 'Unpacking offline bundle…', percent: null });
    try {
      await extractOfflineArchive(result.filePaths[0], stateDir, {
        version: app.getVersion(), logLine: (line) => log(`[offline] ${line}`),
      });
    } catch (error) {
      log(`Offline bundle rejected: ${error.message}`);
      sendSetupEvent({
        type: 'error', message: String(error?.message || error),
        code: error instanceof SetupError ? error.code : 'offline',
        details: error?.details || {}, logPath: setupLogPath(),
      });
      return;
    }
  } finally {
    offlinePicking = false;
  }
  await runProvisionAttempt();
});

setupIpc('setup:getStrings', async () => setupStrings(app.getLocale()));

setupIpc('setup:showLogs', async () => {
  const target = setupLogPath();
  if (fs.existsSync(target)) {
    const err = await shell.openPath(target);
    if (!err) return;
  }
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  await shell.openPath(dir);
});

setupIpc('setup:quit', async () => {
  app.quit();
});

app.on('second-instance', () => {
  // Single-instance lock lost the race for us: focus the running window.
  const window = mainWindow ?? setupWindow;
  if (window) {
    if (window.isMinimized()) {
      window.restore();
    }
    window.focus();
  }
});

app.on('child-process-gone', (_event, details) => log(`Electron child exited: ${JSON.stringify(details)}`));
process.on('uncaughtExceptionMonitor', (error) => log(`Uncaught main-process error: ${error.stack || error}`));

app.on('ready', async () => {
  // A second process must not clean a shared profile or start a backend.
  if (!gotSingleInstanceLock) return;
  if (typeof app.setName === 'function') {
    app.setName(APP_NAME);
  }
  app.name = APP_NAME;
  if (typeof app.setAboutPanelOptions === 'function') {
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: app.getVersion(),
      credits: 'Filippo Sinosi'
    });
  }
  if (process.platform === 'win32') {
    // Windows is not a supported target: fail clearly instead of half-working paths and a corrupt PATH.
    const message = `${APP_NAME} supports macOS and Linux only. Windows is not supported yet.`;
    log(message);
    if (SMOKE) return smokeFail(message);
    dialog.showErrorBox('Unsupported platform', message);
    app.quit();
    return;
  }
  await prepareEnvironment();
  // No webContents have been created yet, so no live Blob URLs use this directory.
  if (gotSingleInstanceLock) {
    try {
      const profile = app.getPath('sessionData');
      log(`Chromium session data: ${profile}`);
      if (clearStaleBlobs(profile)) log('Removed stale Chromium blob backing files.');
    } catch (error) { log(`Blob cleanup failed: ${error.message}`); }
    // Cache entries from old dev builds/downloads are disposable; use Chromium's
    // APIs so settings, localStorage and any installed tools remain untouched.
    try {
      await session.defaultSession.clearCache();
      await session.defaultSession.clearCodeCaches({});
    } catch (error) { log(`Browser cache cleanup failed: ${error.message}`); }
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [
      { label: 'Open Logs Folder', accelerator: 'CmdOrCtrl+Shift+L', click: () => { openLogsFolder(); } },
      { label: 'Reveal Current Log', click: () => { if (currentLogFile) shell.showItemInFolder(currentLogFile); else openLogsFolder(); } },
      { label: 'Toggle Developer Tools', accelerator: 'CmdOrCtrl+Alt+I', click: () => {
        const win = BrowserWindow.getFocusedWindow() || mainWindow || setupWindow;
        win?.webContents.toggleDevTools();
      } },
      { label: 'Copy Diagnostics', click: () => { copyDiagnostics(); } },
    ] },
  ]));
  if (SMOKE) {
    smokeLog(`state dir: ${stateDir}`);
    setTimeout(() => smokeFail(`timed out after ${Math.round(SMOKE_TIMEOUT_MS / 1000)}s`), SMOKE_TIMEOUT_MS).unref();
  }
  if (!isDev) {
    const preferred = BACKEND_PORT;
    BACKEND_PORT = await pickBackendPort(preferred);
    log(`Backend port: ${BACKEND_PORT}${BACKEND_PORT === preferred ? '' : ` (${preferred} was busy)`}`);
    smokeLog(`backend port ${BACKEND_PORT}${BACKEND_PORT === preferred ? '' : ` (${preferred} was busy)`}`);
  }
  await createWindow();
});

app.on('activate', () => {
  if (mainWindow === null && !isShutdownInitiated) {
    createWindow();
  }
});

app.on('before-quit', (event) => {
  if (!isShutdownInitiated) {
    event.preventDefault();
    shutdownApp().catch((error) => log(`Shutdown error: ${error.message}`));
  }
});

app.on('window-all-closed', () => {
  if (!isShutdownInitiated) {
    shutdownApp().catch((error) => log(`Shutdown error: ${error.message}`));
  }
});

process.on('SIGINT', () => {
  shutdownApp().catch((error) => log(`Shutdown error: ${error.message}`));
});

process.on('SIGTERM', () => {
  shutdownApp().catch((error) => log(`Shutdown error: ${error.message}`));
});

process.on('exit', () => {
  killTreeSync(frontendProcess);
  killTreeSync(backendProcess);
  cleanUpChildProcesses();
  if (logStream) {
    logStream.end();
    logStream = null;
  }
  if (isolatedBrowserProfile) {
    try { fs.rmSync(isolatedBrowserProfile, { recursive: true, force: true }); } catch (_error) { /* OS temp cleanup fallback */ }
  }
});
