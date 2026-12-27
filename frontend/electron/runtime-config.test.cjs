const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runtimeConfig } = require('./runtime-config.cjs');

const options = { isPackaged: false, env: {}, home: '/users/test', appData: '/users/test/Library/Application Support', platform: 'darwin' };

test('development requires explicit opt-in and is never enabled in a package', () => {
  assert.equal(runtimeConfig(options).isDev, false);
  assert.equal(runtimeConfig({ ...options, env: { NODE_ENV: 'development' } }).isDev, false);
  assert.equal(runtimeConfig({ ...options, env: { MERIDIAN_DEV: '1' } }).isDev, true);
  assert.equal(runtimeConfig({ ...options, isPackaged: true, env: { MERIDIAN_DEV: '1' } }).isDev, false);
});

test('development state is separate from installed state', () => {
  assert.equal(runtimeConfig(options).stateDir, '/users/test/Library/Application Support/Meridian');
  assert.equal(runtimeConfig({ ...options, env: { MERIDIAN_DEV: '1' } }).stateDir, '/users/test/Library/Application Support/Meridian-dev');
});

test('Linux follows XDG paths with the same defaults as the backend', () => {
  assert.equal(runtimeConfig({ ...options, platform: 'linux' }).stateDir, '/users/test/.local/share/meridian');
  assert.equal(runtimeConfig({ ...options, platform: 'linux', env: { XDG_DATA_HOME: '/data' } }).stateDir, '/data/meridian');
  assert.equal(runtimeConfig({ ...options, platform: 'linux', env: { XDG_DATA_HOME: 'relative' } }).stateDir, '/users/test/.local/share/meridian');
});

test('explicit state override supports spaces and home paths, rejects relative paths', () => {
  assert.equal(runtimeConfig({ ...options, env: { MERIDIAN_STATE_ROOT: '/data/custom state' } }).stateDir, '/data/custom state');
  assert.equal(runtimeConfig({ ...options, env: { MERIDIAN_STATE_ROOT: '~/custom state' } }).stateDir, '/users/test/custom state');
  assert.throws(() => runtimeConfig({ ...options, env: { MERIDIAN_STATE_ROOT: 'relative' } }), /absolute/);
});
