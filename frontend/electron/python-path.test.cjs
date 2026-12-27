const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePython } = require('./python-path.cjs');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-pypath-'));
  fs.mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true });
  return root;
}
function touch(file, mode) {
  fs.writeFileSync(file, '#!/bin/sh\n');
  fs.chmodSync(file, mode);
}

test('resolvePython rejects interpreters older than 3.10 and non-executable files', () => {
  const root = makeRoot();
  try {
    touch(path.join(root, '.venv', 'bin', 'python3'), 0o644); // exists but not executable
    const old = path.join(root, 'python-old');
    touch(old, 0o755);
    assert.throws(
      () => resolvePython(root, { PYTHON_EXECUTABLE: old, PATH: '' }, { probe: () => [3, 9] }),
      (error) => /3\.10\+ interpreter/.test(error.message) && /Python 3\.9/.test(error.message) && /not executable/.test(error.message)
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolvePython accepts the first executable >= 3.10', () => {
  const root = makeRoot();
  try {
    const old = path.join(root, 'python-old');
    touch(old, 0o755);
    const venv = path.join(root, '.venv', 'bin', 'python3');
    touch(venv, 0o755);
    const probe = (exe) => (exe === old ? [3, 9] : [3, 11]);
    assert.equal(resolvePython(root, { PYTHON_EXECUTABLE: old, PATH: '' }, { probe }), venv);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolvePython falls back to backend/.venv when the repo-root .venv is absent', () => {
  const root = makeRoot();
  try {
    fs.rmSync(path.join(root, '.venv'), { recursive: true, force: true });
    const backendVenv = path.join(root, 'backend', '.venv', 'bin', 'python3');
    fs.mkdirSync(path.dirname(backendVenv), { recursive: true });
    touch(backendVenv, 0o755);
    assert.equal(resolvePython(root, { PATH: '' }, { probe: () => [3, 13] }), backendVenv);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
