const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const crypto = require('crypto');
const setup = require('./setup-runtime.cjs');

const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-setup-test-'));
}

test('asset matrix pins Python 3.12 per supported platform', () => {
  assert.equal(setup.CPYTHON_VERSION, '3.12.14');
  assert.match(setup.assetName('darwin', 'arm64'), /aarch64-apple-darwin.*\.tar\.gz$/);
  assert.match(setup.assetName('linux', 'x64'), /x86_64-unknown-linux-gnu.*\.tar\.gz$/);
  assert.throws(() => setup.assetName('win32', 'x64'), /No provisioned Python/);
  assert.throws(() => setup.assetName('darwin', 'x64'), /No provisioned Python/);
  assert.throws(() => setup.assetName('linux', 'arm64'), /No provisioned Python/);
});

test('state layout helpers stay inside the state directory', () => {
  const state = path.join('some', 'state');
  assert.equal(setup.runtimeDir(state), path.join(state, 'runtime'));
  assert.equal(setup.receiptPath(state), path.join(state, 'runtime', 'setup-receipt.json'));
  assert.equal(setup.runtimePython(state), path.join(state, 'runtime', 'venv', 'bin', 'python'));
});

test('fresh state is not provisioned; receipt round-trips', () => {
  const state = makeTemp();
  try {
    assert.equal(setup.readReceipt(state), null);
    assert.equal(setup.isProvisioned(state), false);
    // Receipt without completion does not count.
    fs.mkdirSync(setup.runtimeDir(state), { recursive: true });
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify({ schema: 1, complete: false }));
    assert.equal(setup.isProvisioned(state), false);
    // Complete receipt without an interpreter does not count either.
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify({ schema: 1, complete: true }));
    assert.equal(setup.isProvisioned(state), false);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('receipt must match pinned runtime and backend pyproject to count as provisioned', () => {
  const state = makeTemp();
  const backend = makeTemp();
  try {
    const python = setup.runtimePython(state);
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(python, 0o755);
    fs.writeFileSync(path.join(backend, 'pyproject.toml'), 'dependencies = ["a"]\n');
    const receipt = { schema: 1, complete: true, cpython: setup.CPYTHON_VERSION, release: setup.PBS_RELEASE, pyprojectHash: setup.pyprojectHash(backend) };
    fs.mkdirSync(setup.runtimeDir(state), { recursive: true });
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify(receipt));
    assert.equal(setup.isProvisioned(state, { backendDir: backend }), true);
    // A new app version that changes backend dependencies forces re-provisioning.
    fs.writeFileSync(path.join(backend, 'pyproject.toml'), 'dependencies = ["a", "b"]\n');
    assert.equal(setup.isProvisioned(state, { backendDir: backend }), false);
    // So does a bumped CPython pin, and a legacy receipt without the fields.
    fs.writeFileSync(path.join(backend, 'pyproject.toml'), 'dependencies = ["a"]\n');
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify({ ...receipt, cpython: '0.0.1' }));
    assert.equal(setup.isProvisioned(state, { backendDir: backend }), false);
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify({ schema: 1, complete: true }));
    assert.equal(setup.isProvisioned(state, { backendDir: backend }), false);
    assert.equal(setup.isProvisioned(state), true);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(backend, { recursive: true, force: true });
  }
});

test('mrtrix3 and ants are not offered by setup (pip cannot install the host binaries)', () => {
  const keys = setup.SETUP_ITEMS.filter((item) => item.dependency).map((item) => item.dependency);
  assert.ok(!keys.includes('mrtrix3') && !keys.includes('ants'));
});

test('complete receipt plus interpreter counts as provisioned', () => {
  const state = makeTemp();
  try {
    const python = setup.runtimePython(state);
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(python, 0o755);
    fs.writeFileSync(setup.receiptPath(state), JSON.stringify({ schema: 1, complete: true }));
    assert.equal(setup.isProvisioned(state), true);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

function serve(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('downloadFile reports progress and follows redirects', async () => {
  const body = Buffer.alloc(64 * 1024, 'a');
  const { server, url } = await serve((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/file' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  });
  const dir = makeTemp();
  try {
    const events = [];
    const dest = path.join(dir, 'out.bin');
    const result = await setup.downloadFile(`${url}/redirect`, dest, {
      onProgress: (event) => events.push(event),
    });
    assert.equal(result.bytes, body.length);
    assert.deepEqual(fs.readFileSync(dest), body);
    assert.ok(events.length > 0);
    assert.equal(events[events.length - 1].totalBytes, body.length);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadFile rejects on HTTP errors and withRetry retries', async () => {
  let hits = 0;
  const { server, url } = await serve((req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'content-length': 3 });
    res.end('ok!');
  });
  const dir = makeTemp();
  try {
    const dest = path.join(dir, 'out.bin');
    await assert.rejects(() => setup.downloadFile(`${url}/flaky`, dest), /HTTP 500/);
    const retries = [];
    await setup.withRetry(() => setup.downloadFile(`${url}/flaky`, dest), {
      attempts: 3,
      onRetry: (event) => retries.push(event),
    });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'ok!');
    assert.deepEqual(retries, []);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('withRetry gives up after the configured attempts', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      setup.withRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error('always fails'));
        },
        { attempts: 2 }
      ),
    /always fails/
  );
  assert.equal(calls, 2);
});

/**
 * Build a tar.gz fixture shaped like a python-build-standalone install_only
 * ball (top-level `python/` dir), but with the CURRENT system interpreter
 * copied in as `python/bin/python3` so venv creation works offline. The
 * fixture backend is still pip-installed for real, which needs network
 * (pip build isolation fetches setuptools) — this test is the honest
 * end-to-end of the single provisioned path and is expected to need it.
 */
function makeDistTarball(dir, systemPython) {
  const root = path.join(dir, 'distroot');
  fs.mkdirSync(path.join(root, 'python', 'bin'), { recursive: true });
  fs.copyFileSync(systemPython, path.join(root, 'python', 'bin', 'python3'));
  fs.chmodSync(path.join(root, 'python', 'bin', 'python3'), 0o755);
  const tarball = path.join(dir, 'dist.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', root, 'python']);
  return tarball;
}

test('provisionRuntime provisions from a local mirror end to end', async (t) => {
  let systemPython;
  try {
    systemPython = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    execFileSync(systemPython, ['-m', 'venv', '--help'], { stdio: 'ignore' });
  } catch (error) {
    t.skip('no working python3 with venv support for provisioning');
    return;
  }
  const dir = makeTemp();
  const tarball = makeDistTarball(dir, systemPython);
  const payload = fs.readFileSync(tarball);
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  // Minimal backend package: pip install runs for real (needs network for
  // the setuptools build-isolation fetch), then the import is verified.
  const backendDir = path.join(dir, 'fakebackend');
  fs.mkdirSync(path.join(backendDir, 'fakebackend'), { recursive: true });
  fs.writeFileSync(
    path.join(backendDir, 'pyproject.toml'),
    '[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "fakebackend"\nversion = "0.0.1"\n'
  );
  fs.writeFileSync(path.join(backendDir, 'fakebackend', '__init__.py'), '');
  // Simulate an installed package (/opt/Meridian): the source tree is read-only.
  makeReadOnly(backendDir);
  const state = path.join(dir, 'state');
  const phases = [];
  try {
    const result = await setup.provisionRuntime({
      stateDir: state,
      platform: 'linux',
      arch: 'x64',
      backendDir,
      baseUrl: url,
      expectedSha256: sha256Of(payload),
      verifyImport: 'fakebackend',
      onProgress: (event) => phases.push(event.phase),
    });
    assert.ok(phases.includes('download'));
    assert.ok(phases.includes('extract'));
    assert.ok(phases.includes('venv'));
    assert.ok(phases.includes('backend-deps'));
    assert.equal(result.python, setup.runtimePython(state));
    assert.equal(setup.isProvisioned(state), true);
    const receipt = setup.readReceipt(state);
    assert.equal(receipt.complete, true);
    assert.equal(receipt.backendInstalled, true);
    // No scratch temp directories leak into the runtime dir.
    const leftovers = fs.readdirSync(setup.runtimeDir(state)).filter((name) => name.startsWith('.tmp-'));
    assert.deepEqual(leftovers, []);
    // The cross-process lock is released after provisioning.
    assert.ok(!fs.existsSync(path.join(setup.runtimeDir(state), '.provision.lock')));
    // Nothing was written next to the read-only source.
    assert.deepEqual(fs.readdirSync(backendDir).sort(), ['fakebackend', 'pyproject.toml']);
  } finally {
    makeWritable(backendDir);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeReadOnly(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeReadOnly(path.join(dir, entry.name));
    else fs.chmodSync(path.join(dir, entry.name), 0o444);
  }
  fs.chmodSync(dir, 0o555);
}

function makeWritable(dir) {
  fs.chmodSync(dir, 0o755);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
    else fs.chmodSync(path.join(dir, entry.name), 0o644);
  }
}

test('stageBackendSource copies sources into a writable dir and skips build junk', () => {
  const dir = makeTemp();
  try {
    const src = path.join(dir, 'ro-backend');
    fs.mkdirSync(path.join(src, 'app', '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(src, 'app', 'data'), { recursive: true });
    fs.mkdirSync(path.join(src, 'x.egg-info'));
    fs.mkdirSync(path.join(src, 'tests'));
    fs.writeFileSync(path.join(src, 'pyproject.toml'), '[project]\n');
    fs.writeFileSync(path.join(src, 'app', '__init__.py'), '');
    fs.writeFileSync(path.join(src, 'app', 'data', 'wl.json'), '{}');
    fs.writeFileSync(path.join(src, 'app', '__pycache__', 'a.pyc'), '');
    makeReadOnly(src);
    const dest = path.join(dir, 'stage', 'backend-src');
    fs.mkdirSync(path.dirname(dest));
    const out = setup.stageBackendSource(src, dest);
    assert.equal(out, dest);
    assert.notEqual(path.resolve(out), path.resolve(src));
    assert.ok(fs.existsSync(path.join(dest, 'app', 'data', 'wl.json')));
    assert.ok(!fs.existsSync(path.join(dest, 'app', '__pycache__')));
    assert.ok(!fs.existsSync(path.join(dest, 'x.egg-info')));
    assert.ok(!fs.existsSync(path.join(dest, 'tests')));
    // Writable: setuptools can create egg-info/build here.
    fs.writeFileSync(path.join(dest, 'probe'), 'ok');
    assert.throws(() => fs.writeFileSync(path.join(src, 'probe'), 'x'), process.getuid && process.getuid() === 0 ? /never/ : /EACCES|EPERM/);
  } catch (error) {
    if (!(process.getuid && process.getuid() === 0 && error.code === 'ERR_ASSERTION')) throw error;
  } finally {
    try { makeWritable(path.join(dir, 'ro-backend')); } catch (_e) { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionRuntime refuses a second concurrent provisioning', async (t) => {
  const state = makeTemp();
  try {
    fs.mkdirSync(setup.runtimeDir(state), { recursive: true });
    fs.writeFileSync(path.join(setup.runtimeDir(state), '.provision.lock'), String(process.pid));
    await assert.rejects(
      () =>
        setup.provisionRuntime({
          stateDir: state,
          platform: 'linux',
          arch: 'x64',
          backendDir: path.join(state, 'backend'),
          baseUrl: 'http://127.0.0.1:1',
        }),
      /already running/
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('pip install step allows a longer timeout than the default', () => {
  assert.ok(setup.PIP_INSTALL_TIMEOUT_MS > 10 * 60 * 1000);
});

test('setup catalog splits mandatory and optional items with a why each', () => {
  const byId = new Map(setup.SETUP_ITEMS.map((item) => [item.id, item]));
  assert.deepEqual(setup.SETUP_MANDATORY_IDS, ['python-runtime', 'backend-env', 'backend-core']);
  assert.deepEqual(setup.SETUP_OPTIONAL_IDS, ['extra-dicom', ...setup.SETUP_DEPENDENCIES.map((d) => `dep-${d.key}`)]);
  for (const item of setup.SETUP_ITEMS) {
    assert.ok(item.title && item.title.length > 0, `${item.id} needs a title`);
    assert.ok(item.why && item.why.length > 0, `${item.id} needs a one-line why`);
  }
  assert.equal(byId.get('extra-dicom').extra, 'dicom');
  assert.deepEqual(setup.SETUP_KNOWN_EXTRAS, ['dicom']);
  // Every tool offered is a real, installable Settings dependency; requires always come first.
  for (const dep of setup.SETUP_DEPENDENCIES) {
    for (const req of dep.requires || []) {
      assert.ok(setup.SETUP_DEPENDENCIES.findIndex((d) => d.key === req) < setup.SETUP_DEPENDENCIES.findIndex((d) => d.key === dep.key));
    }
  }
});

test('validateSetupSelection gates on every mandatory item', () => {
  assert.deepEqual(setup.validateSetupSelection(setup.selectAllSetupItems()), {
    valid: true,
    missingMandatory: [],
    unknown: [],
  });
  const missing = setup.validateSetupSelection(['python-runtime', 'backend-env', 'extra-dicom', 'dep-tractseg']);
  assert.equal(missing.valid, false);
  assert.deepEqual(missing.missingMandatory, ['backend-core']);
  const unknown = setup.validateSetupSelection([...setup.selectAllSetupItems(), 'nope']);
  assert.equal(unknown.valid, false);
  assert.deepEqual(unknown.unknown, ['nope']);
  assert.equal(setup.validateSetupSelection(null).valid, false);
});

test('select-all takes everything; deselect-all never clears mandatory items', () => {
  const all = setup.selectAllSetupItems();
  assert.deepEqual([...all].sort(), [...setup.SETUP_MANDATORY_IDS, ...setup.SETUP_OPTIONAL_IDS].sort());
  // Documented Deselect-all semantics: optional items are dropped, locked
  // mandatory items stay selected so Continue cannot be silently re-blocked.
  const deselected = setup.deselectAllSetupItems();
  assert.deepEqual([...deselected].sort(), [...setup.SETUP_MANDATORY_IDS].sort());
  assert.equal(setup.validateSetupSelection(deselected).valid, true);
  assert.equal(setup.validateSetupSelection(all).valid, true);
});

test('pendingDependenciesForSelection orders picks and pulls in required tools', () => {
  assert.deepEqual(setup.pendingDependenciesForSelection(['backend-core']), []);
  assert.deepEqual(setup.pendingDependenciesForSelection(['dep-tractseg', 'dep-lit']), ['docker', 'tractseg', 'lit']);
  assert.deepEqual(setup.pendingDependenciesForSelection(['dep-synthseg', 'extra-dicom']), ['synthseg']);
});

test('extrasForSelection maps optional ids to pip extras in catalog order', () => {
  assert.deepEqual(setup.extrasForSelection(setup.selectAllSetupItems()), ['dicom']);
  assert.deepEqual(setup.extrasForSelection(['python-runtime', 'backend-env', 'backend-core']), []);
  assert.deepEqual(setup.extrasForSelection(setup.deselectAllSetupItems()), []);
  assert.deepEqual(setup.extrasForSelection(['dep-tractseg', 'extra-dicom']), ['dicom']);
  assert.throws(() => setup.extrasForSelection(['bogus-id']), /Unknown setup item/);
});

test('provisionRuntime rejects unknown extras before doing any work', async () => {
  const state = makeTemp();
  try {
    await assert.rejects(
      () =>
        setup.provisionRuntime({
          stateDir: state,
          platform: 'linux',
          arch: 'x64',
          backendDir: path.join(state, 'backend'),
          baseUrl: 'http://127.0.0.1:1',
          extras: ['bogus-extra'],
        }),
      /Unknown setup extra/
    );
    // Rejected before acquiring the lock, so nothing was created.
    assert.ok(!fs.existsSync(path.join(setup.runtimeDir(state), '.provision.lock')));
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

/**
 * Fixture backend WITH optional extras. `extraDeps` maps extra name to the
 * requirement string installed when that extra is selected, so tests can
 * prove selections drive provisioning: an unsatisfiable requirement fails
 * when selected and is never attempted when skipped.
 */
function makeBackendWithExtras(dir, name, extraDeps) {
  const backendDir = path.join(dir, name);
  fs.mkdirSync(path.join(backendDir, name), { recursive: true });
  const extrasToml = Object.entries(extraDeps)
    .map(([extra, req]) => `${extra} = ["${req}"]`)
    .join('\n');
  fs.writeFileSync(
    path.join(backendDir, 'pyproject.toml'),
    '[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n\n' +
      `[project]\nname = "${name}"\nversion = "0.0.1"\n\n[project.optional-dependencies]\n${extrasToml}\n`
  );
  fs.writeFileSync(path.join(backendDir, name, '__init__.py'), '');
  return backendDir;
}

async function makeMirror(t, dir, systemPython) {
  const tarball = makeDistTarball(dir, systemPython);
  const payload = fs.readFileSync(tarball);
  const mirror = await serve((req, res) => {
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  mirror.sha = sha256Of(payload);
  return mirror;
}

async function needProvisioningHarness(t) {
  let systemPython;
  try {
    systemPython = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    execFileSync(systemPython, ['-m', 'venv', '--help'], { stdio: 'ignore' });
  } catch (error) {
    t.skip('no working python3 with venv support for provisioning');
    return null;
  }
  return systemPython;
}

test('provisionRuntime skips unselected optionals (no phase, no pip, receipt records it)', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  const { server, url, sha } = await makeMirror(t, dir, systemPython);
  const backendDir = makeBackendWithExtras(dir, 'fakebackend', {
    dicom: ['fakebackend-neuro-dep-that-does-not-exist-xyz'],
    ml: ['fakebackend-ml-dep-that-does-not-exist-xyz'],
  });
  const state = path.join(dir, 'state');
  const phases = [];
  try {
    const result = await setup.provisionRuntime({
      stateDir: state,
      platform: 'linux',
      arch: 'x64',
      backendDir,
      baseUrl: url,
      expectedSha256: sha,
      verifyImport: 'fakebackend',
      extras: [],
      onProgress: (event) => phases.push(event.phase),
    });
    assert.ok(phases.includes('backend-deps'));
    assert.ok(!phases.some((phase) => phase.startsWith('extra-')));
    assert.equal(result.python, setup.runtimePython(state));
    assert.equal(setup.isProvisioned(state), true);
    assert.deepEqual(setup.readReceipt(state).backendExtras, []);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionRuntime installs selected optionals and reports extra phases', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  const { server, url, sha } = await makeMirror(t, dir, systemPython);
  // `pip` is already satisfied inside a fresh venv, so selecting the extras
  // exercises the real `pip install <dir>[extra]` path without new downloads.
  const backendDir = makeBackendWithExtras(dir, 'fakebackend', { dicom: ['pip'] });
  const state = path.join(dir, 'state');
  const phases = [];
  try {
    await setup.provisionRuntime({
      stateDir: state,
      platform: 'linux',
      arch: 'x64',
      backendDir,
      baseUrl: url,
      expectedSha256: sha,
      verifyImport: 'fakebackend',
      extras: ['dicom'],
      onProgress: (event) => phases.push(event.phase),
    });
    assert.ok(phases.includes('extra-dicom'));
    assert.deepEqual(setup.readReceipt(state).backendExtras, ['dicom']);
    assert.equal(setup.isProvisioned(state), true);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionRuntime fails when a selected optional cannot install', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  const { server, url, sha } = await makeMirror(t, dir, systemPython);
  const backendDir = makeBackendWithExtras(dir, 'fakebackend', {
    dicom: ['fakebackend-neuro-dep-that-does-not-exist-xyz'],
  });
  const state = path.join(dir, 'state');
  try {
    await assert.rejects(
      () =>
        setup.provisionRuntime({
          stateDir: state,
          platform: 'linux',
          arch: 'x64',
          backendDir,
          baseUrl: url,
      expectedSha256: sha,
          verifyImport: 'fakebackend',
          extras: ['dicom'],
          onProgress: () => {},
        }),
      /Command failed.*pip.*backend-src\[dicom\]/
    );
    // A failed optional fails setup: no receipt, not provisioned, so the
    // wizard error/Retry path (same selections) still applies.
    assert.equal(setup.isProvisioned(state), false);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDiskSpace blocks with required vs available bytes', () => {
  const dir = makeTemp();
  try {
    assert.throws(
      () => setup.checkDiskSpace(dir, Number.MAX_SAFE_INTEGER),
      (error) => error.code === 'disk-space' && error.details.requiredBytes === Number.MAX_SAFE_INTEGER
        && typeof error.details.availableBytes === 'number'
    );
    assert.doesNotThrow(() => setup.checkDiskSpace(path.join(dir, 'not', 'yet', 'created'), 1));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadFile resumes a partial file with a Range request', async () => {
  const body = Buffer.from('0123456789'.repeat(1000));
  let sawRange = null;
  const { server, url } = await serve((req, res) => {
    sawRange = req.headers.range || null;
    const start = sawRange ? Number(/bytes=(\d+)-/.exec(sawRange)[1]) : 0;
    res.writeHead(start ? 206 : 200, { 'content-length': body.length - start });
    res.end(body.subarray(start));
  });
  const dir = makeTemp();
  try {
    const dest = path.join(dir, 'a.part');
    fs.writeFileSync(dest, body.subarray(0, 4000));
    const seen = [];
    await setup.downloadFile(`${url}/f`, dest, { resume: true, onProgress: (p) => seen.push(p) });
    assert.equal(sawRange, 'bytes=4000-');
    assert.ok(fs.readFileSync(dest).equals(body));
    assert.equal(seen.at(-1).totalBytes, body.length);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionRuntime reports an unreachable host as a network error, cleans up, and can retry', async () => {
  const state = makeTemp();
  try {
    await assert.rejects(
      () => setup.provisionRuntime({
        stateDir: state, platform: 'linux', arch: 'x64', backendDir: path.join(state, 'backend'),
        baseUrl: 'http://127.0.0.1:1', retryDelayMs: 1,
      }),
      (error) => error.code === 'network'
    );
    assert.ok(!fs.existsSync(path.join(setup.runtimeDir(state), '.provision.lock')));
    assert.ok(fs.existsSync(path.join(state, 'logs', 'setup.log')));
    // Retry is not blocked by leftovers.
    await assert.rejects(
      () => setup.provisionRuntime({
        stateDir: state, platform: 'linux', arch: 'x64', backendDir: path.join(state, 'backend'),
        baseUrl: 'http://127.0.0.1:1', retryDelayMs: 1,
      }),
      (error) => error.code === 'network'
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('provisionRuntime blocks on low disk space before downloading', async () => {
  const state = makeTemp();
  try {
    await assert.rejects(
      () => setup.provisionRuntime({
        stateDir: state, platform: 'linux', arch: 'x64', backendDir: path.join(state, 'backend'),
        baseUrl: 'http://127.0.0.1:1', requiredFreeBytes: Number.MAX_SAFE_INTEGER,
      }),
      (error) => error.code === 'disk-space'
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('provisionRuntime clears a stale lock and honours an abort signal', async () => {
  const state = makeTemp();
  try {
    fs.mkdirSync(setup.runtimeDir(state), { recursive: true });
    fs.writeFileSync(path.join(setup.runtimeDir(state), '.provision.lock'), '999999999');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => setup.provisionRuntime({
        stateDir: state, platform: 'linux', arch: 'x64', backendDir: path.join(state, 'backend'),
        baseUrl: 'http://127.0.0.1:1', signal: controller.signal,
      }),
      (error) => error.code === 'cancelled'
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('pinned PBS digests cover every supported asset', () => {
  for (const key of ['darwin:arm64', 'linux:x64']) {
    const [platform, arch] = key.split(':');
    assert.match(setup.PBS_SHA256[setup.assetName(platform, arch)], /^[0-9a-f]{64}$/);
  }
});

test('provisionRuntime rejects an archive whose checksum does not match, and deletes it', async () => {
  const dir = makeTemp();
  const payload = Buffer.from('not the real python');
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  const state = path.join(dir, 'state');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const asset = setup.assetName('linux', 'x64');
  fs.writeFileSync(path.join(cache, asset), 'poisoned cache');
  try {
    // Pinned digest (no override): a poisoned cache must be rejected too.
    await assert.rejects(
      () => setup.provisionRuntime({ stateDir: state, platform: 'linux', arch: 'x64', backendDir: dir, baseUrl: url, cacheDir: cache }),
      (error) => error.code === 'integrity'
    );
    assert.ok(!fs.existsSync(path.join(cache, asset)));
    assert.ok(!fs.existsSync(path.join(setup.runtimeDir(state), '.download')));
    // Fresh download with wrong digest.
    await assert.rejects(
      () => setup.provisionRuntime({ stateDir: state, platform: 'linux', arch: 'x64', backendDir: dir, baseUrl: url }),
      (error) => error.code === 'integrity'
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Offline bundle ---------------------------------------------------------
function makeOfflineBundle(dir, systemPython, overrides = {}) {
  const root = path.join(dir, 'bundle');
  const asset = setup.assetName('linux', 'x64');
  fs.mkdirSync(path.join(root, 'wheels'), { recursive: true });
  const tarball = makeDistTarball(dir, systemPython);
  fs.copyFileSync(tarball, path.join(root, asset));
  const manifest = { schema: 1, version: '9.9.9', platform: 'linux', arch: 'x64', asset, extras: [], ...overrides };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  return { root, sha: sha256Of(fs.readFileSync(path.join(root, asset))) };
}

test('offline provisioning uses no network, passes --no-index/--find-links', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  const { root, sha } = makeOfflineBundle(dir, systemPython);
  // pip + setuptools wheels are not needed: the fixture has no dependencies and
  // build isolation is skipped via PIP_NO_BUILD_ISOLATION-free path below.
  const backendDir = makeBackendWithExtras(dir, 'fakebackend', { dicom: ['pip'] });
  const state = path.join(dir, 'state');
  const phases = [];
  try {
    await setup.provisionRuntime({
      stateDir: state, platform: 'linux', arch: 'x64', backendDir,
      baseUrl: 'http://127.0.0.1:9', retryDelayMs: 1,
      offlineDir: root, appVersion: '9.9.9', expectedSha256: sha, verifyImport: 'fakebackend',
      onProgress: (e) => phases.push(e),
    }).catch((error) => {
      // Build isolation needs setuptools from wheels/, which the fixture omits:
      // the failure must be the pip step, never a network error.
      assert.equal(error.code, 'command');
    });
    assert.ok(!phases.some((e) => typeof e.downloadedBytes === 'number'));
    const log = fs.readFileSync(path.join(state, 'logs', 'setup.log'), 'utf8');
    assert.match(log, /Offline mode:/);
    assert.match(log, /pip install --no-index --find-links \S*wheels --progress-bar off/);
    assert.doesNotMatch(log, /Downloading|Download attempt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offline bundle manifest mismatches are clear errors', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  try {
    const { root } = makeOfflineBundle(dir, systemPython);
    const ok = { platform: 'linux', arch: 'x64', version: '9.9.9' };
    assert.equal(setup.readOfflineBundle(root, ok).version, '9.9.9');
    assert.throws(() => setup.readOfflineBundle(root, { ...ok, platform: 'darwin', arch: 'arm64' }), /built for linux\/x64/);
    assert.throws(() => setup.readOfflineBundle(root, { ...ok, version: '1.0.0' }), /9\.9\.9, this app is 1\.0\.0/);
    assert.throws(() => setup.readOfflineBundle(path.join(dir, 'nope'), ok), /manifest\.json/);
    fs.rmSync(path.join(root, 'wheels'), { recursive: true });
    assert.throws(() => setup.readOfflineBundle(root, ok), /wheels/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offline provisioning drops extras missing from the manifest instead of failing', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  const { root, sha } = makeOfflineBundle(dir, systemPython);
  const backendDir = makeBackendWithExtras(dir, 'fakebackend', {});
  try {
    const state = path.join(dir, 'state');
    // The fixture has no wheels, so the run fails at the pip step (never the extras check).
    await assert.rejects(
      () => setup.provisionRuntime({
        stateDir: state, platform: 'linux', arch: 'x64', backendDir,
        offlineDir: root, appVersion: '9.9.9', expectedSha256: sha, extras: ['dicom'],
      }),
      (error) => error.code === 'command'
    );
    const log = fs.readFileSync(path.join(state, 'logs', 'setup.log'), 'utf8');
    assert.match(log, /does not include the optional components: dicom; skipping them/);
    assert.doesNotMatch(log, /fakebackend\S*\[dicom\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offline bundle discovery order: env, state dir, then archives next to app', async (t) => {
  const systemPython = await needProvisioningHarness(t);
  if (!systemPython) return;
  const dir = makeTemp();
  try {
    const state = path.join(dir, 'state');
    const downloads = path.join(dir, 'dl');
    fs.mkdirSync(downloads, { recursive: true });
    const base = { stateDir: state, searchDirs: [downloads], platform: 'linux', arch: 'x64', version: '9.9.9' };
    assert.equal(setup.findOfflineBundle({ ...base, env: {} }), null);
    const name = setup.offlineArchiveName('9.9.9', 'linux', 'x64');
    fs.writeFileSync(path.join(downloads, setup.offlineArchiveName('1.0.0', 'linux', 'x64')), 'x');
    assert.equal(setup.findOfflineBundle({ ...base, env: {} }), null, 'other versions are ignored');
    fs.writeFileSync(path.join(downloads, name), 'x');
    assert.equal(setup.findOfflineBundle({ ...base, env: {} }).source, 'file');
    fs.mkdirSync(setup.offlineStateDir(state), { recursive: true });
    fs.writeFileSync(path.join(setup.offlineStateDir(state), 'manifest.json'), '{}');
    assert.equal(setup.findOfflineBundle({ ...base, env: {} }).source, 'state');
    const envFound = setup.findOfflineBundle({ ...base, env: { MERIDIAN_OFFLINE_BUNDLE: downloads } });
    assert.deepEqual([envFound.source, envFound.type], ['env', 'dir']);
    assert.throws(() => setup.findOfflineBundle({ ...base, env: { MERIDIAN_OFFLINE_BUNDLE: path.join(dir, 'missing') } }), /does not exist/);

    // Archive extraction validates and lands in <state>/offline.
    const { root } = makeOfflineBundle(dir, systemPython);
    const archive = path.join(dir, name);
    execFileSync('tar', ['-czf', archive, '-C', root, '.']);
    fs.rmSync(setup.offlineStateDir(state), { recursive: true });
    const resolved = await setup.resolveOfflineBundle({ ...base, env: { MERIDIAN_OFFLINE_BUNDLE: archive } });
    assert.equal(resolved.dir, setup.offlineStateDir(state));
    assert.equal(resolved.manifest.platform, 'linux');
    await assert.rejects(() => setup.resolveOfflineBundle({ ...base, version: '2.0.0', env: { MERIDIAN_OFFLINE_BUNDLE: archive } }), /this app is 2\.0\.0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main.cjs imports every setup-runtime export it uses (no ReferenceError at first run)', () => {
  const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const imported = main.match(/const \{([^}]*)\} = require\('\.\/setup-runtime\.cjs'\)/)[1];
  const body = main.replace(/const \{[^}]*\} = require\('\.\/setup-runtime\.cjs'\);?/, '');
  for (const name of Object.keys(setup)) {
    const used = new RegExp(`(?<![\\w.'"])${name}\\b(?!['"])`).test(body);
    if (used) assert.ok(new RegExp(`\\b${name}\\b`).test(imported), `main.cjs uses ${name} but does not import it`);
  }
});

test('bundles: every dep-* item is in some bundle, other is the complement, no unknown ids', () => {
  const depIds = setup.SETUP_ITEMS.filter((item) => item.dependency).map((item) => item.id);
  const all = new Set(setup.SETUP_BUNDLES.flatMap((b) => b.items));
  assert.deepEqual([...all].sort(), [...depIds].sort());
  assert.ok(!all.has('extra-dicom'));
  const other = setup.SETUP_BUNDLES.find((b) => b.id === 'other');
  const named = setup.SETUP_BUNDLES.filter((b) => b.id !== 'other').flatMap((b) => b.items);
  assert.deepEqual(other.items, depIds.filter((id) => !named.includes(id)));
  assert.deepEqual(setup.SETUP_BUNDLES.map((b) => b.id), ['core', 'tractography', 'segmentation', 'other']);
  assert.deepEqual(setup.SETUP_BUNDLES.map((b) => b.defaultOn), [true, true, true, false]);
  const byId = Object.fromEntries(setup.SETUP_BUNDLES.map((b) => [b.id, b.items]));
  assert.deepEqual(byId.core, ['dep-docker', 'dep-synthstrip']);
  assert.deepEqual(byId.tractography, ['dep-docker', 'dep-scilpy', 'dep-tractseg']);
  assert.deepEqual(byId.segmentation, ['dep-docker', 'dep-gliomoda', 'dep-synthseg']);
});

test('offline confirmer asks once per path and treats errors as declined', async () => {
  const asked = [];
  const confirm = setup.createOfflineConfirmer(async (p) => { asked.push(p); if (p === 'boom') throw new Error('x'); return p === 'yes'; });
  assert.equal(await confirm('yes'), true);
  assert.equal(await confirm('yes'), true);
  assert.equal(await confirm('no'), false);
  assert.equal(await confirm('no'), false);
  assert.equal(await confirm('boom'), false);
  assert.deepEqual(asked, ['yes', 'no', 'boom']);
});

test('discovered offline archive is ignored unless confirmed', async () => {
  const dir = makeTemp();
  try {
    const downloads = path.join(dir, 'dl');
    fs.mkdirSync(downloads, { recursive: true });
    fs.writeFileSync(path.join(downloads, setup.offlineArchiveName('9.9.9', 'linux', 'x64')), 'x');
    const base = { env: {}, stateDir: path.join(dir, 'state'), searchDirs: [downloads], platform: 'linux', arch: 'x64', version: '9.9.9' };
    assert.equal(await setup.resolveOfflineBundle(base), null);
    let asked = 0;
    assert.equal(await setup.resolveOfflineBundle({ ...base, confirmDiscovered: async () => { asked++; return false; } }), null);
    assert.equal(asked, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle sizes: parser tolerates bad input, total includes requires, label formats', () => {
  assert.equal(setup.parseSizeBytes('~1.5 GB'), 1.5e9);
  assert.equal(setup.parseSizeBytes('~150 MB'), 150e6);
  assert.equal(setup.parseSizeBytes(undefined), 0);
  assert.equal(setup.parseSizeBytes('lots'), 0);
  assert.equal(setup.formatSizeBytes(12.65e9), '~13 GB');
  assert.equal(setup.formatSizeBytes(150e6), '~150 MB');
  const byId = Object.fromEntries(setup.setupBundlesPayload().map((b) => [b.id, b]));
  // core = docker 1.5 + synthstrip 1.5
  assert.equal(setup.bundleTotalBytes(setup.SETUP_BUNDLES[0]), 3e9);
  assert.equal(byId.core.sizeLabel, '~3 GB');
  assert.ok(byId.segmentation.closure.includes('dep-docker'));
  assert.ok(byId.other.closure.includes('dep-docker')); // LIT requires Docker
});

test('deselecting a bundle keeps items another selected bundle needs', () => {
  const untick = (id, selected) => setup.bundleIdsToUntick(id, selected);
  // Core still selected: Docker (its member, and required by SynthStrip) must stay.
  const tracto = untick('tractography', ['tractography', 'core']);
  assert.ok(!tracto.includes('dep-docker'));
  assert.ok(tracto.includes('dep-tractseg'));
  // Nothing else selected: Docker goes too.
  assert.ok(untick('tractography', ['tractography']).includes('dep-docker'));
  // Segmentation still selected: Docker is its member and stays when Other goes.
  assert.ok(!untick('other', ['segmentation', 'other']).includes('dep-docker'));
  assert.deepEqual(untick('nope', ['core']), []);
});
