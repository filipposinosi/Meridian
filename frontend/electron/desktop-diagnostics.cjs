const fs = require('node:fs');
const path = require('node:path');

// One current file plus five archives: at most 48 MiB across app launches.
function createRotatingLog(file, { maxBytes = 8 * 1024 * 1024, archives = 5 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  let closed = false;
  const rotate = () => {
    fs.rmSync(`${file}.${archives}`, { force: true });
    for (let i = archives - 1; i >= 1; i--) {
      if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`);
    size = 0;
  };
  return {
    write(message) {
      if (closed) return;
      const data = Buffer.from(String(message));
      let offset = 0;
      while (offset < data.length) {
        if (size >= maxBytes) rotate();
        const end = Math.min(data.length, offset + maxBytes - size);
        fs.appendFileSync(file, data.subarray(offset, end));
        size += end - offset;
        offset = end;
      }
    },
    end() { closed = true; },
  };
}

// Call only before creating any windows in the single-instance process.
// Chromium's blob backing files are temporary copies of fetched imaging data;
// they are not the source tractograms, settings, or an installed Python runtime.
function clearStaleBlobs(userData) {
  const dir = path.join(userData, 'blob_storage');
  if (!fs.existsSync(dir)) return false;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

module.exports = { createRotatingLog, clearStaleBlobs };
