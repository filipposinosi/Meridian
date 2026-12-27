const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// updater.cjs requires 'electron'; stub it for node:test.
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { getLocale: () => 'en' }, dialog: {}, shell: {} };
  return origLoad.call(this, request, ...rest);
};
const updater = require('./updater.cjs');
Module._load = origLoad;

test('installUpdate shuts down first, then calls quitAndInstall exactly once', async () => {
  const order = [];
  const autoUpdater = { quitAndInstall: () => order.push('install') };
  const prepare = async () => { await new Promise((r) => setTimeout(r, 5)); order.push('shutdown'); };
  const results = await Promise.all([
    updater.installUpdate({ autoUpdater, prepare }),
    updater.installUpdate({ autoUpdater, prepare }),
  ]);
  assert.deepEqual(order, ['shutdown', 'install']);
  assert.deepEqual(results, [true, false]);
  updater._resetInstallForTest();
});

test('installUpdate still installs when shutdown throws', async () => {
  const calls = [];
  await updater.installUpdate({
    autoUpdater: { quitAndInstall: () => calls.push('install') },
    prepare: async () => { throw new Error('boom'); },
  });
  assert.deepEqual(calls, ['install']);
  updater._resetInstallForTest();
});

test('showMessageBoxSafe never passes a null/destroyed parent', async () => {
  const calls = [];
  const dialog = { showMessageBox: (...args) => { calls.push(args.length); return Promise.resolve({ response: 0 }); } };
  await updater.showMessageBoxSafe(dialog, null, {});
  await updater.showMessageBoxSafe(dialog, { isDestroyed: () => true }, {});
  await updater.showMessageBoxSafe(dialog, { isDestroyed: () => false }, {});
  assert.deepEqual(calls, [1, 1, 2]);
});
