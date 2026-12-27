import { test, expect, SUBJECT, type Session } from './fixtures';

const nav = (s: Session, name: string | RegExp) => s.page.getByRole('navigation').getByRole('button', { name }).first();

async function openSubject(s: Session) {
  await nav(s, 'Subjects').click();
  await s.page.getByText(SUBJECT).first().click();
}

test('first-run acknowledgement and setup skip persist', async ({ meridian }) => {
  const s = await meridian.launch();
  await expect(s.page.getByText('Pipeline status across your dataset.')).toBeVisible();
  if (process.env.CI) {
    // Skipping is remembered across a relaunch on the same state dir.
    const s2 = await meridian.relaunch();
    await expect(s2.page.getByText('Pipeline status across your dataset.')).toBeVisible();
    await expect(s2.page.getByRole('dialog', { name: 'Research software' })).toHaveCount(0);
    await expect(s2.page.getByRole('button', { name: 'Skip setup' })).toHaveCount(0);
  }
});

test.describe('Meridian desktop', () => {

  test.beforeEach(async ({ meridian }) => {
    const s = await meridian.launch();
    await s.page.keyboard.press('Escape');
    await nav(s, /^Home$/).click();
  });

  test('boots and shows the main UI', async ({ meridian }) => {
    const s = await meridian.launch();
    await expect(nav(s, 'Home')).toBeVisible();
    await expect(nav(s, 'Workflow')).toBeVisible();
    await expect(s.page.getByText('Pipeline status across your dataset.')).toBeVisible();
  });

  test('subject list shows the fixture subject', async ({ meridian }) => {
    const s = await meridian.launch();
    await nav(s, 'Subjects').click();
    await expect(s.page.getByText(SUBJECT).first()).toBeVisible();
  });

  test('viewer loads the anatomical volume and lists the tract', async ({ meridian }) => {
    const s = await meridian.launch();
    await openSubject(s);
    try {
      await expect(s.page.locator('canvas').first()).toBeVisible();
      // The index panel starts minimised on narrow stages; clicking the rail tab while minimised
      // opens it (clicking it while open would minimise, so only click when hidden).
      const layersTab = s.page.getByRole('tab', { name: /^Layers\b/ });
      await expect(layersTab).toBeVisible();
      if (!(await s.page.locator('#index-panel').isVisible())) await layersTab.click();
      // The Layers index lists the T1w as a listbox option (its name also carries the file name/meta text).
      await expect(s.page.getByRole('listbox', { name: 'Layers' }).getByRole('option', { name: /T1w/ }).first()).toBeVisible();
    } catch (e) {
      // Diagnostic: the page's console errors explain why the main volume did not load.
      console.log('[e2e] page errors:\n' + s.errors.join('\n'));
      throw e;
    }
    // Tract discovered by /tract-files and offered in the Tracts > Available list.
    await s.page.getByRole('tab', { name: /^Tracts\b/ }).click();
    await s.page.getByRole('tab', { name: 'Available', exact: true }).click();
    await expect(s.page.getByPlaceholder(/search tracts/i)).toBeVisible();
    await expect(s.page.getByRole('listbox', { name: 'Tracts' }).getByRole('option', { name: /e2e_bundle/ }).first()).toBeVisible();
    await s.page.waitForTimeout(500);
    // The synthetic T1 has no MNI registration, so the viewer's live-registration/warp
    // attempts legitimately 4xx and fall back; anything else (esp. uncaught exceptions) is a bug.
    const expected = /favicon|DevTools|Failed to load resource|live-registration|warp-to-mni/i;
    expect(s.errors.filter((e) => !expected.test(e))).toEqual([]);
  });

  test('command palette opens with Ctrl/Cmd+K and Escape closes it', async ({ meridian }) => {
    const s = await meridian.launch();
    await s.page.keyboard.press('ControlOrMeta+k');
    const dlg = s.page.getByRole('dialog', { name: 'Command palette' });
    await expect(dlg).toBeVisible();
    await dlg.getByRole('textbox').fill(SUBJECT);
    await expect(dlg.getByText(SUBJECT).first()).toBeVisible();
    await s.page.keyboard.press('Escape');
    await expect(dlg).toBeHidden();
  });

  test('settings: dependencies list flags missing tools gracefully', async ({ meridian }) => {
    const s = await meridian.launch();
    await s.page.getByRole('button', { name: 'Settings', exact: true }).click();
    await s.page.getByRole('button', { name: /^Dependencies/ }).click();
    const rows = s.page.locator('.dep-row');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThan(5);
    // State-dir tools (TractSeg, scilpy, GlioMODA...) are never installed in a fresh state dir.
    const missing = s.page.locator('.dep-row:not(.dep-installed)');
    expect(await missing.count()).toBeGreaterThan(0);
    await expect(rows.filter({ hasText: 'TractSeg' })).toContainText(/not installed|install/i);
    await expect(s.page.getByText(/couldn.t load|failed to load/i)).toHaveCount(0);
  });

  test('missing-tool modules: locked in the workflow UI, run request fails with a clear error', async ({ meridian }) => {
    const s = await meridian.launch();
    await openSubject(s);
    await nav(s, 'Workflow').click();
    const tracking = s.page.locator('.wf-card', { hasText: 'Automatic Tracking' });
    await expect(tracking).toHaveClass(/locked/);
    await tracking.getByRole('button').first().click({ force: true });
    await expect(s.page.getByText('0 modules')).toBeVisible();

    // Start a run directly against the backend: fixture has no DWI / the tools are absent.
    const outcome = await s.page.evaluate(async (subject) => {
      const token = await (window as any).electron.getLoopbackToken();
      const port = new URLSearchParams(location.search).get('backendPort') || '8000';
      const base = `http://127.0.0.1:${port}/api`;
      const q = token ? `?token=${encodeURIComponent(token)}` : '';
      const res = await fetch(`${base}/run${q}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selection: { subject_id: subject, modules: ['preprocessing'], module_options: {} } }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return { stage: 'rejected', status: res.status, text: JSON.stringify(body) };
      for (let i = 0; i < 60; i++) {
        const st = await (await fetch(`${base}/run/${body.run_id}${q}`)).json();
        if (!['queued', 'running'].includes(st.status)) return { stage: 'finished', status: st.status, text: JSON.stringify(st) };
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { stage: 'timeout', status: 0, text: '' };
    }, SUBJECT);
    expect(outcome.stage).not.toBe('timeout');
    if (outcome.stage === 'rejected') {
      // 4xx for bad input (no DWI), or 503 when a required tool is missing or not running
      // (macOS runners ship a docker CLI with no daemon → ToolUnavailable/docker_unavailable).
      if (outcome.status === 503) expect(outcome.text).toMatch(/docker_unavailable|tool_missing/);
      else {
        expect(outcome.status).toBeGreaterThanOrEqual(400);
        expect(outcome.status).toBeLessThan(500);
      }
    } else {
      expect(outcome.status).not.toBe('completed');
    }
    expect(outcome.text.length).toBeGreaterThan(10);
    // App is still alive and responsive.
    await expect(nav(s, 'Home')).toBeVisible();
    expect(s.app.process().exitCode).toBeNull();
  });

  test('settings: language change updates the UI (persists after relaunch in CI)', async ({ meridian }) => {
    const s = await meridian.launch();
    await s.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const select = s.page.getByLabel('Language', { exact: true });
    await expect(select).toBeVisible();
    // The UI switches immediately, but Settings debounces the write.
    const saved = s.page.waitForResponse((response) => {
      const request = response.request();
      if (request.method() !== 'PUT' || !new URL(response.url()).pathname.endsWith('/settings')) return false;
      const { category, key, value } = request.postDataJSON();
      return category === 'general' && key === 'language' && value === 'it';
    });
    await select.selectOption('it');
    expect((await saved).ok()).toBe(true);
    await expect(nav(s, 'Aggiungi Soggetto')).toBeVisible();
    if (process.env.CI) {
      // Last test in the suite: relaunch on the same state dir (language is left as Italian).
      const s2 = await meridian.relaunch();
      await expect(nav(s2, 'Aggiungi Soggetto')).toBeVisible({ timeout: 60_000 });
    } else {
      await select.selectOption('en');
      await expect(nav(s, 'Add Subject')).toBeVisible();
    }
  });
});
