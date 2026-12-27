const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const MIN_PYTHON = [3, 10];

/** [major, minor] reported by the interpreter, or null if it cannot run. */
function probePythonVersion(executable) {
  try {
    const result = spawnSync(executable, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], {
      encoding: 'utf8', timeout: 10_000,
    });
    if (result.status !== 0) return null;
    const [major, minor] = String(result.stdout).trim().split(/\s+/).map(Number);
    return Number.isInteger(major) && Number.isInteger(minor) ? [major, minor] : null;
  } catch (_error) {
    return null;
  }
}

function isSupportedVersion([major, minor]) {
  return major > MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor >= MIN_PYTHON[1]);
}

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

function resolveFromPath(command, env = process.env) {
  if (!command || command.includes(path.sep)) {
    return null;
  }
  const paths = env && env.PATH ? env.PATH.split(path.delimiter) : [];
  for (const base of paths) {
    const candidate = path.join(base, command);
    if (process.platform === 'win32') {
      const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';');
      for (const ext of exts) {
        const winCandidate = candidate.endsWith(ext) ? candidate : candidate + ext;
        if (fs.existsSync(winCandidate)) {
          return winCandidate;
        }
      }
    } else if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

function expandUser(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath.startsWith('~')) {
    return path.join(process.env.HOME || process.env.USERPROFILE || '', inputPath.slice(1));
  }
  return inputPath;
}

function resolvePython(rootDir = path.resolve(__dirname, '..', '..'), env = process.env, { probe = probePythonVersion } = {}) {
  const venvDir = path.join(rootDir, '.venv');
  // The backend's own dev venv (`uv venv backend/.venv`) is the second choice.
  const backendVenvDir = path.join(rootDir, 'backend', '.venv');
  const customExecutable = expandUser(env?.PYTHON_EXECUTABLE);
  const shimExecutable = resolveFromPath('python3', env) || resolveFromPath('python', env);

  const candidates = process.platform === 'win32'
    ? [
        customExecutable,
        path.join(venvDir, 'Scripts', 'python.exe'),
        path.join(backendVenvDir, 'Scripts', 'python.exe'),
        resolveFromPath('python', env),
        resolveFromPath('python3', env),
        resolveFromPath('py', env)
      ]
    : [
        customExecutable,
        path.join(venvDir, 'bin', 'python3'),
        path.join(venvDir, 'bin', 'python'),
        path.join(backendVenvDir, 'bin', 'python3'),
        path.join(backendVenvDir, 'bin', 'python'),
        shimExecutable,
        resolveFromPath('python3', env),
        resolveFromPath('python', env),
        '/opt/homebrew/bin/python3',
        '/usr/local/bin/python3',
        '/usr/bin/python3'
      ];

  const rejected = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isExecutable(candidate)) {
      if (fs.existsSync(candidate)) rejected.push(`${candidate} (not executable)`);
      continue;
    }
    const version = probe(candidate);
    if (!version) {
      rejected.push(`${candidate} (could not run)`);
    } else if (!isSupportedVersion(version)) {
      rejected.push(`${candidate} (Python ${version.join('.')}, need ${MIN_PYTHON.join('.')}+)`);
    } else {
      return candidate;
    }
  }

  throw new Error(
    `Unable to locate a Python ${MIN_PYTHON.join('.')}+ interpreter. Create the project virtual environment (.venv in the repo root) or put a suitable python on PATH.` +
    (rejected.length ? ` Rejected: ${[...new Set(rejected)].join('; ')}.` : '')
  );
}

module.exports = {
  resolvePython,
  isSupportedVersion
};
