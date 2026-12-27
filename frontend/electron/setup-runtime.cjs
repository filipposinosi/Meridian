/**
 * First-run runtime provisioning for packaged Meridian builds.
 *
 * The installer stays lightweight (Electron + web UI + backend sources) and
 * downloads the Python 3.12 runtime plus backend dependencies into the
 * per-user state directory on first launch, with progress reporting and
 * retries. Development mode is untouched and keeps using `python-path.cjs`.
 *
 * Layout inside the state directory:
 *   <state>/runtime/python/    extracted python-build-standalone distribution
 *   <state>/runtime/venv/      venv created from it (isolated backend env)
 *   <state>/runtime/setup-receipt.json   written only after a full success
 *
 * Nothing here writes into the application bundle, so provisioned runtimes
 * survive app updates and never require elevated permissions.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SETUP_SCHEMA = 1;
const CPYTHON_VERSION = '3.12.14';
const PBS_RELEASE = '20260901';
const PBS_BASE_URL = 'https://github.com/astral-sh/python-build-standalone/releases/download';
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000;
// Python tarball + extracted runtime + venv + wheels, with headroom.
const REQUIRED_FREE_BYTES = 3 * 1024 ** 3;
const DOWNLOAD_RETRY_DELAY_MS = 1500;

/**
 * Setup failure with a machine-readable `code` so the setup window can show a
 * localized, actionable message: 'disk-space' | 'network' | 'cancelled' |
 * 'command' | 'generic'. `details` carries structured data (byte counts...).
 */
class SetupError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
    this.details = details;
  }
}

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
]);

function isNetworkError(error) {
  if (!error) return false;
  if (error.code && NETWORK_ERROR_CODES.has(error.code)) return true;
  return /HTTP \d{3}|timed out|Too many redirects|Download incomplete|socket hang up|aborted/i.test(String(error.message));
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw new SetupError('cancelled', 'Setup was cancelled.');
  }
}

/** Free bytes on the volume holding `dir` (walks up to the nearest existing ancestor). Null if unknown. */
function freeBytes(dir) {
  let probe = path.resolve(dir);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const stats = fs.statfsSync(probe);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch (_error) {
    return null;
  }
}

/** Throws SetupError('disk-space') when the state volume lacks `requiredBytes`. */
function checkDiskSpace(dir, requiredBytes = REQUIRED_FREE_BYTES) {
  const availableBytes = freeBytes(dir);
  if (availableBytes !== null && availableBytes < requiredBytes) {
    throw new SetupError(
      'disk-space',
      `Not enough free disk space: ${requiredBytes} bytes required, ${availableBytes} available in ${dir}.`,
      { requiredBytes, availableBytes, dir }
    );
  }
  return availableBytes;
}

const PBS_ASSETS = {
  'darwin:arm64': `cpython-${CPYTHON_VERSION}+${PBS_RELEASE}-aarch64-apple-darwin-install_only.tar.gz`,
  'linux:x64': `cpython-${CPYTHON_VERSION}+${PBS_RELEASE}-x86_64-unknown-linux-gnu-install_only.tar.gz`,
};

// SHA256 of each pinned asset, from the SHA256SUMS file of the
// astral-sh/python-build-standalone release PBS_RELEASE. The archive is
// executed during setup, so it is verified after every download, resume and
// cache hit. Bump these together with CPYTHON_VERSION / PBS_RELEASE.
const PBS_SHA256 = {
  [PBS_ASSETS['darwin:arm64']]: '3ee3ee547cedfeb7c2b16b2b7156039f7b470bb8f857e226fd3d2eb11db83c76',
  [PBS_ASSETS['linux:x64']]: '936c246dfdbbfa7cb22dd01814a21f582a892689fae96b06071a5e433baffa22',
};

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * First-launch setup item catalog: the single source of truth for the setup
 * wizard (see setup.html, fed via the `setup:getItems` IPC channel) and for
 * provisioning (see provisionRuntime `extras` option).
 *
 * Groups:
 *   mandatory — every item must be selected before the wizard lets the user
 *               continue; unselectable at provision time (always installed).
 *   optional  — free choice; each maps to a backend `pyproject.toml`
 *               `[project.optional-dependencies]` extra that pip installs as
 *               `<backendDir>[<extra>]`. Unselected optionals are skipped.
 *
 * Backend-only optionals that need a running backend (Docker images, system
 * tools from `system_dependency_status`) are deliberately NOT
 * listed here: provisioning runs before the backend exists, so this catalog
 * only contains things `provisionRuntime` can install itself.
 */
/**
 * Optional tools from Settings -> Dependencies (backend `OPTIONAL_DEPENDENCIES`,
 * installable ones only; MRtrix3, ANTs and nii2mesh are host binaries a pip install cannot provide), in install order: `requires` always precede their
 * dependents. They need the running backend, so provisioning does not install
 * them: the choice is handed to the app via `pending-dependencies.json`
 * (see pendingDependenciesForSelection) and installed on first launch.
 */
const SETUP_DEPENDENCIES = [
  { key: 'docker', name: 'Docker', size: '~1.5 GB', why: 'Container runtime for QSIPrep, QSIRecon, SynthStrip and LIT.' },
  { key: 'freesurfer', name: 'FreeSurfer', size: '~4 GB', why: 'Brain segmentation and cortical reconstruction.' },
  { key: 'synthstrip', name: 'SynthStrip', size: '~1.5 GB', requires: ['docker'], why: 'Skull stripping for any brain MRI.' },
  { key: 'tractseg', name: 'TractSeg', size: '~3 GB', why: 'CNN-based tractography segmentation.' },
  { key: 'scilpy', name: 'Scilpy', size: '~2 GB', why: 'Tractography and diffusion toolkit (includes BundleSeg).' },
  { key: 'synthseg', name: 'SynthSeg', size: '~3 GB', why: 'Fast brain structure segmentation.' },
  { key: 'synthsr', name: 'SynthSR', size: '~3 GB', why: 'Super-resolution for MRI.' },
  { key: 'lit', name: 'LIT (Lesion Inpainting Tool)', size: '~15 GB', requires: ['docker'], why: 'AI-based lesion reconstruction.' },
  { key: 'gliomoda', name: 'GlioMODA', size: '~2 GB', why: 'Glioma lesion segmentation.' },
];

const SETUP_ITEMS = [
  {
    id: 'python-runtime',
    group: 'mandatory',
    title: 'Python 3.12 runtime',
    why: 'Meridian ships without Python and downloads its own copy once into your personal folder.',
  },
  {
    id: 'backend-env',
    group: 'mandatory',
    title: 'Isolated backend environment',
    why: 'A private virtual environment keeps Meridian packages separate from your system Python.',
  },
  {
    id: 'backend-core',
    group: 'mandatory',
    title: 'Core backend components',
    why: 'The API server and imaging pipeline Meridian needs to start at all.',
  },
  {
    id: 'extra-dicom',
    group: 'optional',
    title: 'DICOM import (dcm2bids)',
    why: 'Converts DICOM folders to BIDS. Skip if your data is already NIfTI.',
    extra: 'dicom',
    defaultOn: true,
  },
  ...SETUP_DEPENDENCIES.map((dep) => ({
    id: `dep-${dep.key}`,
    group: 'optional',
    title: dep.name,
    why: dep.why,
    size: dep.size,
    dependency: dep.key,
    ...(dep.requires ? { requires: dep.requires.map((key) => `dep-${key}`) } : {}),
  })),
];

const SETUP_MANDATORY_IDS = SETUP_ITEMS.filter((item) => item.group === 'mandatory').map((item) => item.id);
const SETUP_OPTIONAL_IDS = SETUP_ITEMS.filter((item) => item.group === 'optional').map((item) => item.id);
const SETUP_KNOWN_EXTRAS = SETUP_ITEMS.filter((item) => typeof item.extra === 'string').map((item) => item.extra);

/**
 * Purpose-based bundles shown as big cards on the optional step (same set as the
 * in-app wizard, src/features/dependencies/bundles.ts). Docker is listed where a
 * bundle's tools run in containers; `other` is the complement of every `dep-*`
 * item, so a newly added dependency lands there (Advanced list) rather than in no
 * bundle. `extra-dicom` is in no bundle (Advanced list only).
 */
const BUNDLE_CORE = ['dep-docker', 'dep-synthstrip'];
const BUNDLE_TRACTOGRAPHY = ['dep-docker', 'dep-scilpy', 'dep-tractseg'];
// Docker also runs FastSurfer for the segmentation module.
const BUNDLE_SEGMENTATION = ['dep-docker', 'dep-gliomoda', 'dep-synthseg'];
const NAMED_BUNDLE_ITEMS = new Set([...BUNDLE_CORE, ...BUNDLE_TRACTOGRAPHY, ...BUNDLE_SEGMENTATION]);
const SETUP_BUNDLES = [
  { id: 'core', items: BUNDLE_CORE, defaultOn: true },
  { id: 'tractography', items: BUNDLE_TRACTOGRAPHY, defaultOn: true },
  { id: 'segmentation', items: BUNDLE_SEGMENTATION, defaultOn: true },
  {
    id: 'other',
    items: SETUP_ITEMS.filter((item) => item.dependency)
      .map((item) => item.id)
      .filter((id) => !NAMED_BUNDLE_ITEMS.has(id)),
    defaultOn: false,
  },
];

/** '~1.5 GB' / '~150 MB' -> bytes (decimal units). Missing or unparseable -> 0. */
function parseSizeBytes(size) {
  const match = /^\s*~?\s*(\d+(?:\.\d+)?)\s*(GB|MB)\s*$/i.exec(String(size ?? ''));
  if (!match) return 0;
  return Number(match[1]) * (match[2].toUpperCase() === 'GB' ? 1e9 : 1e6);
}

/** bytes -> '~9 GB' (or '~150 MB' below 1 GB). */
function formatSizeBytes(bytes) {
  return bytes >= 1e9 ? `~${Math.round(bytes / 1e9)} GB` : `~${Math.round(bytes / 1e6)} MB`;
}

/** Bundle members plus the `requires` they pull in (de-duplicated, catalog order). */
function bundleClosure(bundle) {
  const ids = new Set(bundle.items);
  for (const item of SETUP_ITEMS) {
    if (ids.has(item.id)) (item.requires || []).forEach((id) => ids.add(id));
  }
  return SETUP_ITEMS.filter((item) => ids.has(item.id)).map((item) => item.id);
}

function bundleTotalBytes(bundle) {
  const closure = new Set(bundleClosure(bundle));
  return SETUP_ITEMS.filter((item) => closure.has(item.id)).reduce((sum, item) => sum + parseSizeBytes(item.size), 0);
}

/** Bundle data for the wizard page: ids, closure to tick, and the size label. */
function setupBundlesPayload() {
  return SETUP_BUNDLES.map((bundle) => ({
    id: bundle.id,
    items: bundle.items,
    closure: bundleClosure(bundle),
    defaultOn: bundle.defaultOn,
    sizeLabel: formatSizeBytes(bundleTotalBytes(bundle)),
  }));
}

/**
 * Item ids to untick when `bundleId` is deselected: its members, except ones
 * another still-selected bundle needs as a member or via `requires`.
 */
function bundleIdsToUntick(bundleId, selectedBundleIds) {
  const bundle = SETUP_BUNDLES.find((b) => b.id === bundleId);
  if (!bundle) return [];
  const keep = new Set();
  for (const other of SETUP_BUNDLES) {
    if (other.id !== bundleId && (selectedBundleIds || []).includes(other.id)) {
      bundleClosure(other).forEach((id) => keep.add(id));
    }
  }
  return bundle.items.filter((id) => !keep.has(id));
}

/**
 * Dependency keys picked in the wizard, in install order, with any `requires`
 * (e.g. Docker for SynthStrip/LIT) pulled in even if its box was cleared.
 */
function pendingDependenciesForSelection(selectedIds) {
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  for (const item of SETUP_ITEMS) {
    if (item.dependency && selected.has(item.id)) (item.requires || []).forEach((id) => selected.add(id));
  }
  return SETUP_ITEMS.filter((item) => item.dependency && selected.has(item.id)).map((item) => item.dependency);
}

/** Every catalog id: the wizard Select-all target. */
function selectAllSetupItems() {
  return SETUP_ITEMS.map((item) => item.id);
}

/**
 * Deselect-all target: mandatory ids only. Deselect-all never clears
 * mandatory items — it only drops the optional ones. (The alternative,
 * clearing everything and re-blocking Next, was rejected: silently
 * unchecking locked requirements the user cannot skip anyway is hostile,
 * and the wizard documents that required items stay on.)
 */
function deselectAllSetupItems() {
  return [...SETUP_MANDATORY_IDS];
}

/**
 * Validate a wizard selection. Returns
 * `{ valid, missingMandatory, unknown }`; `valid` is true only when every
 * mandatory id is present and no unknown id is included. Both the wizard UI
 * (Next gating) and the main process (`setup:begin`) enforce this.
 */
function validateSetupSelection(selectedIds) {
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const known = new Set(SETUP_ITEMS.map((item) => item.id));
  const missingMandatory = SETUP_MANDATORY_IDS.filter((id) => !selected.has(id));
  const unknown = [...selected].filter((id) => !known.has(id));
  return { valid: missingMandatory.length === 0 && unknown.length === 0, missingMandatory, unknown };
}

/**
 * Map a validated wizard selection to backend pip extras, in catalog order.
 * Throws on unknown extras so a typo can never silently skip an install.
 */
function extrasForSelection(selectedIds) {
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const extras = [];
  for (const item of SETUP_ITEMS) {
    if (item.group === 'optional' && typeof item.extra === 'string' && selected.has(item.id)) {
      extras.push(item.extra);
    }
  }
  for (const id of selected) {
    if (!SETUP_ITEMS.some((item) => item.id === id)) {
      throw new Error(`Unknown setup item in selection: ${id}`);
    }
  }
  return extras;
}

function assetName(platform = process.platform, arch = process.arch) {
  const key = `${platform}:${arch}`;
  const asset = PBS_ASSETS[key];
  if (!asset) {
    throw new Error(
      `No provisioned Python 3.12 runtime for ${platform}/${arch} in v1 ` +
        `(supported: ${Object.keys(PBS_ASSETS).join(', ')}).`
    );
  }
  return asset;
}

function runtimeDir(stateDir) {
  return path.join(stateDir, 'runtime');
}

function receiptPath(stateDir) {
  return path.join(runtimeDir(stateDir), 'setup-receipt.json');
}

function venvDir(stateDir) {
  return path.join(runtimeDir(stateDir), 'venv');
}

/** Interpreter the packaged backend spawn must use. */
function runtimePython(stateDir) {
  const bin = process.platform === 'win32' ? 'python.exe' : 'python';
  return path.join(venvDir(stateDir), process.platform === 'win32' ? 'Scripts' : 'bin', bin);
}

function readReceipt(stateDir) {
  try {
    const raw = fs.readFileSync(receiptPath(stateDir), 'utf8');
    const receipt = JSON.parse(raw);
    if (receipt && receipt.schema === SETUP_SCHEMA && receipt.complete === true) {
      return receipt;
    }
    return null;
  } catch (error) {
    return null;
  }
}

function pyprojectHash(backendDir) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(backendDir, 'pyproject.toml'))).digest('hex');
  } catch (error) {
    return null;
  }
}

/**
 * True when a previous setup run completed and its interpreter still exists.
 * With `backendDir` the receipt must also match the pinned CPython/PBS release
 * and the backend's pyproject.toml (an update that adds or bumps a dependency
 * re-provisions instead of crashing on a stale venv).
 */
function isProvisioned(stateDir, { backendDir } = {}) {
  const receipt = readReceipt(stateDir);
  if (!receipt) {
    return false;
  }
  if (backendDir) {
    const wanted = pyprojectHash(backendDir);
    if (receipt.cpython !== CPYTHON_VERSION || receipt.release !== PBS_RELEASE
      || !wanted || receipt.pyprojectHash !== wanted) {
      return false;
    }
  }
  try {
    fs.accessSync(runtimePython(stateDir), fs.constants.X_OK);
    return true;
  } catch (error) {
    return false;
  }
}

function httpClient(url) {
  return url.startsWith('https:') ? https : http;
}

/**
 * Download a URL to `dest`, following redirects. Reports
 * `{ downloadedBytes, totalBytes|null }` via onProgress. Rejects on HTTP >= 400.
 *
 * With `resume: true` an existing partial `dest` is continued via a Range
 * request (a server that ignores Range restarts the file) and is KEPT on
 * network failure so the next attempt picks up where this one stopped. Without
 * it a failed download removes `dest`. `signal` aborts the transfer.
 */
function downloadFile(url, dest, { onProgress = () => {}, timeoutMs = DOWNLOAD_TIMEOUT_MS, maxRedirects = 5, resume = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) {
      reject(new Error(`Too many redirects downloading ${url}`));
      return;
    }
    if (signal && signal.aborted) {
      reject(new SetupError('cancelled', 'Setup was cancelled.'));
      return;
    }
    let startByte = 0;
    if (resume) {
      try {
        startByte = fs.statSync(dest).size;
      } catch (_error) {
        startByte = 0;
      }
    }
    const headers = startByte > 0 ? { Range: `bytes=${startByte}-` } : {};
    const fail = (error, keepPartial) => {
      if (keepPartial) reject(error);
      else fs.unlink(dest, () => reject(error));
    };
    const request = httpClient(url).get(url, { timeout: timeoutMs, headers }, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        const next = new URL(response.headers.location, url).toString();
        downloadFile(next, dest, { onProgress, timeoutMs, maxRedirects: maxRedirects - 1, resume, signal }).then(resolve, reject);
        return;
      }
      if (status === 416 && startByte > 0) {
        // Stale/oversized partial: discard it so the retry starts clean.
        response.resume();
        fs.unlink(dest, () => reject(new Error(`Download incomplete (stale partial discarded): ${url}`)));
        return;
      }
      if (status >= 400) {
        response.resume();
        fail(new Error(`Download failed with HTTP ${status}: ${url}`), resume && startByte > 0);
        return;
      }
      const append = status === 206 && startByte > 0;
      const base = append ? startByte : 0;
      const length = response.headers['content-length'] ? Number(response.headers['content-length']) : null;
      const totalBytes = length === null ? null : base + length;
      let downloadedBytes = base;
      const file = fs.createWriteStream(dest, { flags: append ? 'a' : 'w' });
      let settled = false;
      const finishWith = (fn) => { if (!settled) { settled = true; fn(); } };
      response.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        onProgress({ downloadedBytes, totalBytes });
      });
      // A response error mid-download must reject the promise, not throw
      // unhandled inside the main process.
      response.on('error', (error) => {
        file.destroy();
        finishWith(() => fail(error, resume));
      });
      response.on('aborted', () => {
        file.destroy();
        finishWith(() => fail(new Error(`Download incomplete (connection lost): ${url}`), resume));
      });
      response.pipe(file);
      file.on('finish', () => file.close((error) => {
        if (error) return finishWith(() => fail(error, resume));
        if (totalBytes !== null && downloadedBytes !== totalBytes) {
          return finishWith(() => fail(new Error(`Download incomplete (${downloadedBytes}/${totalBytes} bytes): ${url}`), resume));
        }
        finishWith(() => resolve({ bytes: downloadedBytes }));
      }));
      file.on('error', (error) => finishWith(() => fail(error, false)));
    });
    request.on('timeout', () => {
      request.destroy(new Error(`Download timed out after ${timeoutMs}ms: ${url}`));
    });
    request.on('error', (error) => fail(error, resume));
    if (signal) {
      signal.addEventListener('abort', () => request.destroy(new SetupError('cancelled', 'Setup was cancelled.')), { once: true });
    }
  });
}

async function withRetry(fn, { attempts = DOWNLOAD_ATTEMPTS, onRetry = () => {}, delayMs = 0, signal } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (error && error.code === 'cancelled') throw error;
      if (attempt < attempts) {
        onRetry({ attempt, attempts, error });
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        throwIfAborted(signal);
      }
    }
  }
  throw lastError;
}

/**
 * Run a command, streaming output line by line (`onLine`) and into `logLine`.
 * The child runs in its own process group (POSIX) so cancellation via `signal`
 * and timeouts kill pip's build subprocesses too, not just pip.
 */
function runCommand(executable, args, { cwd, timeoutMs = 10 * 60 * 1000, signal, onLine = () => {}, logLine = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new SetupError('cancelled', 'Setup was cancelled.'));
      return;
    }
    logLine(`$ ${executable} ${args.join(' ')}`);
    const child = spawn(executable, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    const killTree = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch (_error) {
        // already exited
      }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    const onAbort = () => { cancelled = true; killTree(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const pump = (kind) => {
      let pending = '';
      return (chunk) => {
        const text = chunk.toString();
        if (kind === 'out') stdout = (stdout + text).slice(-20000);
        else stderr = (stderr + text).slice(-20000);
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) {
          logLine(line);
          onLine(line);
        }
      };
    };
    child.stdout.on('data', pump('out'));
    child.stderr.on('data', pump('err'));
    const done = (error, code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (cancelled) return reject(new SetupError('cancelled', 'Setup was cancelled.'));
      if (error || code !== 0) {
        const reason = timedOut
          ? `timed out after ${timeoutMs}ms`
          : error ? error.message : `exited with code ${code}`;
        const detail = [reason, stderr.trim().split('\n').slice(-25).join('\n')].filter(Boolean).join('\n');
        return reject(new SetupError('command', `Command failed: ${executable} ${args.join(' ')}\n${detail}`));
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    };
    child.on('error', (error) => done(error, null));
    child.on('close', (code) => done(null, code));
  });
}

/**
 * Locate the interpreter inside an extracted python-build-standalone
 * `install_only` tarball (top-level `python/` directory).
 */
function findStandalonePython(extractDir) {
  const candidate = path.join(extractDir, 'python', 'bin', 'python3');
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return candidate;
  } catch (error) {
    throw new Error(`No python3 interpreter found in extracted runtime at ${extractDir}`);
  }
}

/**
 * Cross-process mutual exclusion around provisioning. The single-instance
 * lock normally prevents a second app instance from reaching provisioning at
 * all; this lockfile is the backstop (e.g. two different user sessions or a
 * stale second copy) so two writers can never interleave a venv install and
 * poison the setup receipt.
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function acquireProvisionLock(stateDir) {
  const lockPath = path.join(runtimeDir(stateDir), '.provision.lock');
  fs.mkdirSync(runtimeDir(stateDir), { recursive: true });
  // A lock left by a crashed/killed setup (dead owner pid) is stale: clear it
  // so Retry works without manual cleanup.
  try {
    const owner = Number(fs.readFileSync(lockPath, 'utf8').trim());
    if (!pidAlive(owner)) fs.unlinkSync(lockPath);
  } catch (_error) {
    // no lock, or unreadable: fall through to the exclusive create below
  }
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, String(process.pid));
    return () => {
      try {
        fs.closeSync(fd);
      } catch (error) {
        // already closed
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        // already gone
      }
    };
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      throw new Error('Another Meridian setup is already running for this user. If no setup is visible, delete the lock file and retry.');
    }
    throw error;
  }
}

/**
 * Provision the runtime into the state directory: download the
 * python-build-standalone CPython for this platform, extract it, create an
 * isolated venv from it, pip-install the backend sources, verify the import,
 * and write the setup receipt. There is a single provisioned path — no
 * interpreter override and no backend-install skip.
 *
 * Options (all optional except stateDir/backendDir):
 *   platform/arch     override the current process values (tests)
 *   baseUrl           override the release download base (tests serve fixtures)
 *   verifyImport      module import used to verify the env (default: app.main,
 *                     the same entrypoint uvicorn loads; tests override it)
 *   pipTimeoutMs      timeout for the backend `pip install` step (default
 *                     30 minutes: first-run downloads ~150 MB of wheels, which
 *                     exceeds the 10-minute default on slow links)
 *   extras            optional backend extras to install after the core
 *                     dependencies, e.g. `['dicom']` installs
 *                     `<backendDir>[dicom]`. Must be a subset of the catalog
 *                     optional extras; defaults to `[]` (core only), which
 *                     preserves the pre-wizard behavior. The setup wizard
 *                     passes `extrasForSelection(selection)` so unselected
 *                     optionals are skipped; skipped extras never run pip and
 *                     report no progress phase. Each selected extra reports an
 *                     `extra-<name>` progress phase, so the existing
 *                     progress/error/retry UX covers partial installs unchanged
 *                     (a failed extra surfaces as an error with Retry, which
 *                     re-runs provisioning with the same selections).
 *   onProgress        ({ phase, message, percent|null, step, totalSteps, overall, ... }) reporter
 *                     (`percent` is the step-local value, e.g. download %; `overall` drives the bar)
 *   signal            AbortSignal: cancels the download and kills running child processes
 *   logFile           setup log path (default <state>/logs/setup.log)
 *   requiredFreeBytes disk-space precheck threshold (default ~3 GB; env MERIDIAN_REQUIRED_FREE_BYTES)
 */
/**
 * Copy the backend sources to a writable scratch dir. Installed packages
 * (/opt/Meridian on .deb, the signed .app bundle) are read-only, and pip's
 * setuptools build writes `*.egg-info`/`build/` next to pyproject.toml, so
 * pip must never be pointed at the bundled directory itself. Modes are reset
 * because a copy of a read-only tree would otherwise be read-only too.
 */
function stageBackendSource(srcDir, destDir) {
  const skip = new Set(['__pycache__', 'build', 'dist', 'tests', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
  const copy = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    fs.chmodSync(to, 0o755);
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name.endsWith('.egg-info') || entry.name.endsWith('.pyc')) continue;
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) {
        copy(source, target);
      } else if (entry.isFile()) {
        fs.copyFileSync(source, target);
        fs.chmodSync(target, 0o644);
      }
    }
  };
  copy(srcDir, destDir);
  return destDir;
}


// ---- Offline bundle (fallback for machines without internet) --------------
// meridian-offline-<version>-<platform>-<arch>.tar.gz, flat layout:
//   manifest.json   { schema, version, platform, arch, asset, cpython, extras }
//   <asset>         the exact pinned python-build-standalone tarball
//   wheels/         every wheel `pip install --no-index` needs for the core
const OFFLINE_SCHEMA = 1;

function offlineArchiveName(version, platform = process.platform, arch = process.arch) {
  return `meridian-offline-${version}-${platform}-${arch}.tar.gz`;
}

/** Where an extracted bundle lives inside the state dir (also read by the backend for optional modules). */
function offlineStateDir(stateDir) {
  return path.join(stateDir, 'offline');
}

/**
 * Validate an extracted bundle directory and return its manifest. Throws
 * SetupError('offline') with a specific reason on any mismatch.
 */
function readOfflineBundle(dir, { platform = process.platform, arch = process.arch, version } = {}) {
  const bad = (reason) => new SetupError('offline', `Offline bundle ${dir} cannot be used: ${reason}`, { dir, reason });
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch (_error) {
    throw bad('manifest.json is missing or unreadable.');
  }
  if (!manifest || manifest.schema !== OFFLINE_SCHEMA) throw bad('unsupported manifest schema.');
  if (manifest.platform !== platform || manifest.arch !== arch) {
    throw bad(`it was built for ${manifest.platform}/${manifest.arch}, this machine is ${platform}/${arch}.`);
  }
  if (version && manifest.version !== version) {
    throw bad(`it is for Meridian ${manifest.version}, this app is ${version}.`);
  }
  const asset = assetName(platform, arch);
  if (manifest.asset !== asset) {
    throw bad(`it carries Python runtime ${manifest.asset}, this app needs ${asset}.`);
  }
  if (!fs.existsSync(path.join(dir, asset))) throw bad(`${asset} is missing.`);
  if (!fs.existsSync(path.join(dir, 'wheels'))) throw bad('the wheels directory is missing.');
  manifest.extras = Array.isArray(manifest.extras) ? manifest.extras : [];
  return manifest;
}

/** Extract a bundle archive into <state>/offline (validated before it replaces any previous one). */
async function extractOfflineArchive(archive, stateDir, opts = {}) {
  const { signal, logLine = () => {} } = opts;
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = path.join(stateDir, `.offline-tmp-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await runCommand('tar', ['-xzf', archive, '-C', tmp], { signal, logLine });
    readOfflineBundle(tmp, opts);
    const finalDir = offlineStateDir(stateDir);
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(tmp, finalDir);
    return finalDir;
  } catch (error) {
    if (error instanceof SetupError && error.code === 'command') {
      throw new SetupError('offline', `${path.basename(archive)} is not a readable offline bundle archive.`, { archive });
    }
    throw error;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Locate an offline bundle, first match wins:
 *   1. env MERIDIAN_OFFLINE_BUNDLE (.tar.gz or extracted dir; missing path is an error)
 *   2. <stateDir>/offline/ (previously extracted)
 *   3. meridian-offline-<version>-<platform>-<arch>.tar.gz in `searchDirs`
 *      (next to the app/AppImage, ~/Downloads)
 * Returns { source, type: 'dir'|'archive', path } or null.
 */
function findOfflineBundle({ env = process.env, stateDir, searchDirs = [], platform = process.platform, arch = process.arch, version }) {
  const fromEnv = env.MERIDIAN_OFFLINE_BUNDLE;
  if (fromEnv) {
    let stat;
    try { stat = fs.statSync(fromEnv); } catch (_error) {
      throw new SetupError('offline', `MERIDIAN_OFFLINE_BUNDLE points to ${fromEnv}, which does not exist.`, { path: fromEnv });
    }
    return { source: 'env', type: stat.isDirectory() ? 'dir' : 'archive', path: fromEnv };
  }
  const stateBundle = offlineStateDir(stateDir);
  if (fs.existsSync(path.join(stateBundle, 'manifest.json'))) {
    return { source: 'state', type: 'dir', path: stateBundle };
  }
  const name = offlineArchiveName(version, platform, arch);
  for (const dir of searchDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return { source: 'file', type: 'archive', path: candidate };
  }
  return null;
}

/**
 * findOfflineBundle + prepare: returns the usable extracted bundle dir or null
 * when none is found. An explicit env bundle that is invalid throws; an
 * auto-discovered one that is invalid (e.g. stale after an app update) is
 * logged and skipped so setup falls back to the online path.
 */
async function resolveOfflineBundle(opts) {
  const { stateDir, platform = process.platform, arch = process.arch, version, signal, logLine = () => {}, confirmDiscovered } = opts;
  const found = findOfflineBundle(opts);
  if (!found) return null;
  // A bundle merely found in Downloads/next to the app is unverified code (the
  // wheels are not hash-pinned): never use it unless the user agrees.
  if (found.source === 'file') {
    const ok = typeof confirmDiscovered === 'function' && await confirmDiscovered(found.path);
    if (!ok) { logLine(`Offline bundle not used (not confirmed): ${found.path}`); return null; }
  }
  logLine(`Offline bundle candidate (${found.source}): ${found.path}`);
  try {
    if (found.type === 'archive') {
      const dir = await extractOfflineArchive(found.path, stateDir, { platform, arch, version, signal, logLine });
      return { dir, source: found.source, manifest: readOfflineBundle(dir, { platform, arch, version }) };
    }
    return { dir: found.path, source: found.source, manifest: readOfflineBundle(found.path, { platform, arch, version }) };
  } catch (error) {
    if (found.source === 'env' || !(error instanceof SetupError) || error.code !== 'offline') throw error;
    logLine(`Ignoring offline bundle: ${error.message}`);
    return null;
  }
}

/**
 * Wrap an async `ask(path) -> boolean` so each path is asked at most once per
 * process; later calls (e.g. setup retries) reuse the first answer.
 */
function createOfflineConfirmer(ask) {
  const answers = new Map();
  return (filePath) => {
    if (!answers.has(filePath)) answers.set(filePath, Promise.resolve().then(() => ask(filePath)).then(Boolean, () => false));
    return answers.get(filePath);
  };
}

const PIP_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

async function provisionRuntime({
  stateDir,
  platform = process.platform,
  arch = process.arch,
  backendDir,
  baseUrl = `${PBS_BASE_URL}/${PBS_RELEASE}`,
  // Optional download cache dir (CI). Callers must only pass it when the
  // build is unpackaged or in smoke-test mode; the checksum still applies.
  cacheDir,
  // Defaults to the pinned digest of the asset; overridable for test fixtures.
  expectedSha256,
  verifyImport = 'app.main',
  pipTimeoutMs = PIP_INSTALL_TIMEOUT_MS,
  extras = [],
  // Extracted offline bundle dir (see readOfflineBundle): runtime tarball and
  // wheels come from it, pip runs with --no-index, nothing is downloaded.
  offlineDir,
  appVersion,
  onProgress = () => {},
  signal,
  logFile,
  requiredFreeBytes = Number(process.env.MERIDIAN_REQUIRED_FREE_BYTES) || REQUIRED_FREE_BYTES,
  retryDelayMs = DOWNLOAD_RETRY_DELAY_MS,
}) {
  if (!backendDir) {
    throw new Error('provisionRuntime requires backendDir (the backend source directory to install)');
  }
  let selectedExtras = [...new Set(Array.isArray(extras) ? extras : [])];
  for (const extra of selectedExtras) {
    if (!SETUP_KNOWN_EXTRAS.includes(extra)) {
      throw new Error(
        `Unknown setup extra: ${extra} (known: ${SETUP_KNOWN_EXTRAS.join(', ') || 'none'})`
      );
    }
  }
  throwIfAborted(signal);
  const asset = assetName(platform, arch);
  let strippedExtras = [];
  if (offlineDir) {
    const manifest = readOfflineBundle(offlineDir, { platform, arch, version: appVersion });
    const missing = selectedExtras.filter((extra) => !manifest.extras.includes(extra));
    if (missing.length) {
      // Extras the bundle cannot supply are dropped instead of failing the whole setup.
      selectedExtras = selectedExtras.filter((extra) => !missing.includes(extra));
      strippedExtras = missing;
    }
  }
  const wheelsDir = offlineDir ? path.join(offlineDir, 'wheels') : null;
  const pipArgs = (target) => [
    '-m', 'pip', 'install', ...(wheelsDir ? ['--no-index', '--find-links', wheelsDir] : []),
    '--progress-bar', 'off', target,
  ];
  const wantSha = String(expectedSha256 || PBS_SHA256[asset] || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(wantSha)) {
    throw new Error(`No pinned SHA256 for ${asset}; refusing to run an unverified runtime.`);
  }
  const url = `${baseUrl.replace(/\/$/, '')}/${asset}`;
  const runtime = runtimeDir(stateDir);
  fs.mkdirSync(runtime, { recursive: true });
  const releaseLock = acquireProvisionLock(stateDir);

  // Persistent setup log (stateDir/logs): every command line and pip output
  // line, so "Show logs" has the evidence behind any failure.
  const logPath = logFile || path.join(stateDir, 'logs', 'setup.log');
  let logFd = null;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logFd = fs.openSync(logPath, 'a');
  } catch (_error) {
    logFd = null;
  }
  const logLine = (line) => {
    if (logFd === null) return;
    try {
      fs.writeSync(logFd, `${new Date().toISOString()} ${line}\n`);
    } catch (_error) {
      // logging must never fail setup
    }
  };

  if (offlineDir) logLine(`Offline mode: wheels from ${wheelsDir}, pip --no-index, no network access`);
  if (strippedExtras.length) logLine(`Offline bundle does not include the optional components: ${strippedExtras.join(', ')}; skipping them (reinstall online to add them).`);

  // Scratch dirs from killed earlier runs (any pid) are leftovers: clear them.
  for (const name of fs.readdirSync(runtime)) {
    if (name.startsWith('.tmp-')) fs.rmSync(path.join(runtime, name), { recursive: true, force: true });
  }
  const tmpDir = path.join(runtime, `.tmp-${process.pid}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const downloadDir = path.join(runtime, '.download');

  // Weighted overall progress: download 0-40, unpack 40-45, venv 45-50,
  // dependencies 50-92, verify 92-98.
  const TOTAL_STEPS = 5;
  const report = (phase, message, extra = {}) => onProgress({ phase, message, totalSteps: TOTAL_STEPS, ...(offlineDir ? { offline: true } : {}), ...extra });
  let pipSteps = 0;
  const pipLineHandler = (phase, base, span) => (line) => {
    if (/^Collecting /.test(line)) {
      pipSteps += 1;
      // Dependency resolution has no known total: approach `span` asymptotically.
      const overall = Math.round(base + span * 0.6 * (1 - Math.exp(-pipSteps / 60)));
      report(phase, `Installing backend dependencies (${pipSteps} packages resolved)…`, { step: 4, packages: pipSteps, percent: null, overall });
    } else if (/^Installing collected packages:/.test(line)) {
      const total = line.replace(/^Installing collected packages:\s*/, '').split(',').length;
      report(phase, `Installing ${total} packages…`, { step: 4, packages: total, installTotal: total, percent: null, overall: Math.round(base + span * 0.8) });
    } else if (/^Successfully installed /.test(line)) {
      report(phase, 'Dependencies installed.', { step: 4, packages: pipSteps, percent: null, overall: Math.round(base + span) });
    }
  };
  const cmdOpts = { signal, logLine };
  try {
    checkDiskSpace(stateDir, requiredFreeBytes);

    // Reuse a previously extracted runtime for the same asset (a retry after a
    // pip failure must not re-download ~40 MB). The marker is written only
    // after a successful extract+move, and the interpreter is re-probed.
    const dest = path.join(runtime, 'python');
    const marker = path.join(dest, '.meridian-asset');
    let reusable = false;
    try {
      if (fs.readFileSync(marker, 'utf8').trim() === asset) {
        const py = findStandalonePython(runtime);
        await runCommand(py, ['-c', 'import sys; print(sys.version)'], { ...cmdOpts, timeoutMs: 30_000 });
        reusable = true;
        logLine('Reusing extracted Python runtime.');
      }
    } catch (error) {
      if (error && error.code === 'cancelled') throw error;
      reusable = false;
    }

    let standalonePython;
    if (reusable) {
      report('download', 'Python runtime already downloaded.', { step: 1, percent: 100, overall: 45 });
      standalonePython = findStandalonePython(runtime);
    } else {
      report('download', offlineDir ? 'Using Python runtime from the offline bundle…' : `Downloading Python ${CPYTHON_VERSION} runtime…`, { step: 1, percent: null, overall: 0 });
      fs.mkdirSync(downloadDir, { recursive: true });
      const tarball = path.join(downloadDir, `${asset}.part`);
      // Optional download cache (CI): reuses a previously downloaded archive.
      // Its checksum is verified like a fresh download.
      const cachedTarball = offlineDir ? path.join(offlineDir, asset) : cacheDir ? path.join(cacheDir, asset) : null;
      const cacheHit = Boolean(cachedTarball && fs.existsSync(cachedTarball));
      if (cacheHit) {
        fs.copyFileSync(cachedTarball, tarball);
        logLine(offlineDir
          ? `Offline bundle: using Python runtime ${cachedTarball} (no download)`
          : `Using cached Python runtime archive ${cachedTarball}`);
      } else {
        try {
          await withRetry(
            () =>
              downloadFile(url, tarball, {
                resume: true,
                signal,
                onProgress: ({ downloadedBytes, totalBytes }) => {
                  const percent = totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null;
                  report('download', `Downloading Python ${CPYTHON_VERSION} runtime…`, {
                    step: 1, percent, downloadedBytes, totalBytes,
                    overall: percent === null ? 0 : Math.round(percent * 0.4),
                  });
                },
              }),
            {
              signal,
              delayMs: retryDelayMs,
              onRetry: ({ attempt, attempts, error }) => {
                logLine(`Download attempt ${attempt}/${attempts} failed: ${error.message}`);
                report('download', `Download interrupted, retrying (${attempt}/${attempts})… (${error.message})`, {
                  step: 1, percent: null, retry: { attempt, attempts }, overall: 0,
                });
              },
            }
          );
        } catch (error) {
          if (error instanceof SetupError) throw error;
          logLine(`Download failed: ${error.message}`);
          if (isNetworkError(error)) {
            throw new SetupError('network', `Could not download the Python runtime: ${error.message}`, { url });
          }
          throw error;
        }
      }

      // Integrity gate for fresh, resumed and cached archives alike.
      const gotSha = await sha256File(tarball);
      if (gotSha !== wantSha) {
        fs.rmSync(tarball, { force: true });
        if (cacheHit && !offlineDir) fs.rmSync(cachedTarball, { force: true });
        fs.rmSync(downloadDir, { recursive: true, force: true });
        logLine(`Integrity check failed for ${asset}: expected sha256 ${wantSha}, got ${gotSha}`);
        throw new SetupError(
          'integrity',
          `Integrity check failed for the Python runtime download (expected sha256 ${wantSha}, got ${gotSha}).`,
          { asset, expected: wantSha, actual: gotSha }
        );
      }
      logLine(`Integrity check passed for ${asset} (sha256 ${gotSha})`);
      if (cachedTarball && !cacheHit && !offlineDir) {
        try {
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.copyFileSync(tarball, cachedTarball);
        } catch (_error) { /* cache is best-effort */ }
      }

      report('extract', 'Unpacking Python runtime…', { step: 2, percent: null, overall: 40 });
      const extractDir = path.join(tmpDir, 'python-dist');
      fs.mkdirSync(extractDir, { recursive: true });
      await runCommand('tar', ['-xzf', tarball, '-C', extractDir], cmdOpts);
      // Move the distribution into its final home BEFORE creating the venv:
      // venv interpreters record their base executable path, so building the
      // venv from the temp directory would break it on tmp cleanup.
      const nested = path.join(extractDir, 'python');
      fs.rmSync(dest, { recursive: true, force: true });
      let isNested = false;
      try {
        isNested = fs.statSync(nested).isDirectory();
      } catch (error) {
        isNested = false;
      }
      if (!isNested) {
        // A corrupt archive must not poison the resume: drop it.
        fs.rmSync(downloadDir, { recursive: true, force: true });
        throw new Error(`Extracted runtime at ${extractDir} has no top-level python/ directory`);
      }
      fs.renameSync(nested, dest);
      fs.writeFileSync(marker, `${asset}\n`);
      fs.rmSync(downloadDir, { recursive: true, force: true });
      standalonePython = findStandalonePython(runtime);
    }
    throwIfAborted(signal);

    report('venv', 'Creating isolated backend environment…', { step: 3, percent: null, overall: 45 });
    // Always rebuild: a venv left half-built by a failed or cancelled run is
    // indistinguishable from a good one without the receipt, so never reuse it.
    const venv = venvDir(stateDir);
    fs.rmSync(venv, { recursive: true, force: true });
    await runCommand(standalonePython, ['-m', 'venv', venv], cmdOpts);
    const venvPython = runtimePython(stateDir);

    report('backend-deps', 'Installing backend dependencies (one-time download)…', { step: 4, percent: null, packages: 0, overall: 50 });
    const depsSpan = selectedExtras.length ? 30 : 42;
    // Never build from backendDir: it is read-only in installed packages.
    const installDir = stageBackendSource(backendDir, path.join(tmpDir, 'backend-src'));
    logLine(`Installing backend from writable copy ${installDir} (source ${backendDir})`);
    await runCommand(venvPython, pipArgs(installDir), {
      ...cmdOpts, timeoutMs: pipTimeoutMs, onLine: pipLineHandler('backend-deps', 50, depsSpan),
    });
    let extraBase = 50 + depsSpan;
    for (const extra of selectedExtras) {
      const span = Math.round(12 / selectedExtras.length);
      report(`extra-${extra}`, `Installing optional ${extra} components…`, { step: 4, percent: null, extra, overall: extraBase });
      await runCommand(venvPython, pipArgs(`${installDir}[${extra}]`), {
        ...cmdOpts, timeoutMs: pipTimeoutMs, onLine: pipLineHandler(`extra-${extra}`, extraBase, span),
      });
      extraBase += span;
    }
    report('verify', 'Verifying backend runtime…', { step: 5, percent: null, overall: 92 });
    await runCommand(venvPython, ['-c', `import ${verifyImport}; print("backend runtime ok")`], cmdOpts);

    report('finalize', 'Saving setup receipt…', { step: 5, percent: null, overall: 98 });
    const receipt = {
      schema: SETUP_SCHEMA,
      complete: true,
      cpython: CPYTHON_VERSION,
      release: PBS_RELEASE,
      asset,
      backendInstalled: true,
      appVersion: appVersion || null,
      pyprojectHash: pyprojectHash(backendDir),
      // Wizard selections that produced this install. Pre-wizard receipts
      // lack the field; treat a missing value as "no extras recorded".
      backendExtras: selectedExtras,
      offline: Boolean(offlineDir),
      createdAt: new Date().toISOString(),
    };
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(receiptPath(stateDir), `${JSON.stringify(receipt, null, 2)}\n`);
    report('done', 'Setup complete.', { step: 5, percent: 100, overall: 100 });
    return { python: venvPython, receipt, logPath };
  } catch (error) {
    logLine(`Setup failed: ${error && error.stack ? error.stack : error}`);
    throw error;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch (_error) { /* ignore */ }
    }
    releaseLock();
  }
}

module.exports = {
  PBS_SHA256,
  sha256File,
  SETUP_SCHEMA,
  CPYTHON_VERSION,
  PBS_RELEASE,
  PBS_BASE_URL,
  PIP_INSTALL_TIMEOUT_MS,
  SETUP_ITEMS,
  SETUP_MANDATORY_IDS,
  SETUP_OPTIONAL_IDS,
  SETUP_KNOWN_EXTRAS,
  SETUP_BUNDLES,
  parseSizeBytes,
  formatSizeBytes,
  bundleClosure,
  bundleTotalBytes,
  setupBundlesPayload,
  bundleIdsToUntick,
  selectAllSetupItems,
  deselectAllSetupItems,
  validateSetupSelection,
  extrasForSelection,
  pendingDependenciesForSelection,
  SETUP_DEPENDENCIES,
  assetName,
  runtimeDir,
  receiptPath,
  venvDir,
  runtimePython,
  readReceipt,
  isProvisioned,
  pyprojectHash,
  downloadFile,
  withRetry,
  runCommand,
  findStandalonePython,
  provisionRuntime,
  OFFLINE_SCHEMA,
  offlineArchiveName,
  offlineStateDir,
  readOfflineBundle,
  extractOfflineArchive,
  findOfflineBundle,
  resolveOfflineBundle,
  createOfflineConfirmer,
  stageBackendSource,
  SetupError,
  REQUIRED_FREE_BYTES,
  freeBytes,
  checkDiskSpace,
};
