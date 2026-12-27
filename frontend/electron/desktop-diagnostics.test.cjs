const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRotatingLog, clearStaleBlobs } = require('./desktop-diagnostics.cjs');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-diagnostics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('log size stays bounded across large chunks and repeated launches; newest data survives', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'desktop.log');
  const first = createRotatingLog(file, { maxBytes: 32, archives: 2 });
  first.write('old'.repeat(80));
  first.end();
  first.write('ignored after close');
  const second = createRotatingLog(file, { maxBytes: 32, archives: 2 });
  second.write('NEWEST');
  second.end();
  const files = fs.readdirSync(dir);
  assert.ok(files.length <= 3);
  for (const name of files) assert.ok(fs.statSync(path.join(dir, name)).size <= 32);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('NEWEST'));
});

test('stale blob cleanup preserves source data, preferences and runtime', (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'blob_storage', 'old-launch'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'blob_storage', 'old-launch', 'blob'), 'temporary imaging copy');
  for (const name of ['Local Storage', 'runtime', 'tools']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  assert.equal(clearStaleBlobs(dir), true);
  assert.equal(clearStaleBlobs(dir), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Local Storage', 'runtime', 'settings.json', 'tools'].sort());
});

test('blob cleanup does not follow a profile directory symlink', (t) => {
  const dir = temp(t);
  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'tract.tck'), 'source');
  fs.symlinkSync(source, path.join(dir, 'blob_storage'), 'dir');
  assert.equal(clearStaleBlobs(dir), false);
  assert.equal(fs.readFileSync(path.join(source, 'tract.tck'), 'utf8'), 'source');
});
