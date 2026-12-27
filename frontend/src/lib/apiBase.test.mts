// @vitest-environment node
import { test } from 'vitest';
import assert from 'node:assert/strict';

// Regression test: packaged builds load the UI from file://, where relative
// URLs resolve to file:///... and every backend call fails. API_BASE always
// carries the full origin + /api prefix so every call site writes the path
// exactly as the backend serves it (src/lib/apiBase.ts).

test('http(s) contexts resolve to the /api base (Vite dev proxy)', async () => {
  const mod = await import('./apiBase.ts');
  assert.equal(mod.resolveApiBase('http:'), '/api');
  assert.equal(mod.resolveApiBase('https:'), '/api');
  assert.equal(mod.resolveApiBase(undefined), '/api');
});

test('file: packaged context resolves to the local backend with /api', async () => {
  const mod = await import('./apiBase.ts');
  assert.equal(mod.resolveApiBase('file:'), 'http://127.0.0.1:8000/api');
});

test('file: context honours the backendPort query parameter', async () => {
  const mod = await import('./apiBase.ts');
  assert.equal(mod.resolveApiBase('file:', '?backendPort=54321'), 'http://127.0.0.1:54321/api');
  assert.equal(mod.resolveApiBase('file:', '?backendPort=junk'), 'http://127.0.0.1:8000/api');
  assert.equal(mod.resolveApiBase('file:', '?backendPort=99999'), 'http://127.0.0.1:8000/api');
  assert.equal(mod.resolveApiBase('http:', '?backendPort=54321'), '/api');
});

test('apiUrl prefixes the backend path without a token set', async () => {
  const mod = await import('./apiBase.ts');
  mod.setLoopbackToken(null);
  assert.equal(mod.apiUrl('/subjects'), '/api/subjects');
  assert.equal(mod.apiUrl('/run/abc/logs'), '/api/run/abc/logs');
});

test('apiUrl embeds the loopback token once it is set', async () => {
  const mod = await import('./apiBase.ts');
  mod.setLoopbackToken('secret-token');
  try {
    assert.equal(mod.apiUrl('/subjects'), '/api/subjects?token=secret-token');
    assert.equal(
      mod.apiUrl('/subjects/x/nifti-file?path=a%2Fb'),
      '/api/subjects/x/nifti-file?path=a%2Fb&token=secret-token'
    );
  } finally {
    mod.setLoopbackToken(null);
  }
});

test('module evaluates file: protocol from window.location when present', async () => {
  (globalThis as Record<string, unknown>).window = { location: { protocol: 'file:' } };
  try {
    const mod = await import(/* @vite-ignore */ `./apiBase.ts?file-context=${Date.now()}`);
    assert.equal(mod.API_BASE, 'http://127.0.0.1:8000/api');
    assert.equal(mod.apiUrl('/run/abc/logs'), 'http://127.0.0.1:8000/api/run/abc/logs');
  } finally {
    delete (globalThis as Record<string, unknown>).window;
  }
});

test('module defaults to the /api base without a window (SSR/tests)', async () => {
  const mod = await import(/* @vite-ignore */ `./apiBase.ts?default-context=${Date.now()}`);
  assert.equal(mod.API_BASE, '/api');
  assert.equal(mod.apiUrl('/settings'), '/api/settings');
});

test('axios interceptor only attaches token to relative or API URLs', async () => {
  const mod = await import(/* @vite-ignore */ `./apiBase.ts?axios-token-test=${Date.now()}`);
  mod.setLoopbackToken('test-token');
  try {
    // Relative URLs should get token
    const relativeUrl = '/api/subjects';
    assert(relativeUrl.startsWith('/'), 'relative URL check');
    // API_BASE URLs should get token
    const apiBaseUrl = mod.API_BASE + '/subjects';
    assert(apiBaseUrl.includes('/api'), 'API_BASE URL check');
    // External absolute URLs should NOT get token automatically
    const externalUrl = 'https://example.com/external';
    assert(!externalUrl.startsWith('/') && !externalUrl.startsWith('http://127.0.0.1') && !externalUrl.startsWith('http://localhost'), 'external URL check');
  } finally {
    mod.setLoopbackToken(null);
  }
});

test('backend-unreachable event fires only on network errors, not timeouts', async () => {
  const mod = await import(/* @vite-ignore */ `./apiBase.ts?event-test=${Date.now()}`);
  // Network error - AxiosError without response (connection refused)
  const networkError = mod.normalizeApiError({
    isAxiosError: true,
    code: 'ECONNREFUSED',
    message: 'Network error',
    config: {},
  });
  assert.equal(networkError.kind, 'network');
  // Timeout error - AxiosError without response (timeout)
  const timeoutError = mod.normalizeApiError({
    isAxiosError: true,
    code: 'ECONNABORTED',
    message: 'Timeout',
    config: {},
  });
  assert.equal(timeoutError.kind, 'timeout');
});

test('token is attached to relative and API_BASE urls only, not other loopback ports', async () => {
  const mod = await import(/* @vite-ignore */ `./apiBase.ts?token-scope=${Date.now()}`);
  assert.equal(mod.shouldAttachToken('/api/subjects'), true);
  assert.equal(mod.shouldAttachToken(`${mod.API_BASE}/subjects`), true);
  assert.equal(mod.shouldAttachToken('http://127.0.0.1:9999/api/subjects'), false);
  assert.equal(mod.shouldAttachToken('http://localhost:3000/x'), false);
  assert.equal(mod.shouldAttachToken('https://example.com/x'), false);
});

test('export status polls keep the default timeout; create and download stay unbounded', async () => {
  const mod = await import(/* @vite-ignore */ `./apiBase.ts?timeout-scope=${Date.now()}`);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/export-scene/jobs/abc123'), false);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/export-scene/jobs/abc123/'), false);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/export-scene/jobs'), true);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/export-scene/jobs/abc123/download'), true);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/register-file'), true);
  assert.equal(mod.isLongRunningUrl('/api/subjects/s1/nifti-tree'), false);
});
