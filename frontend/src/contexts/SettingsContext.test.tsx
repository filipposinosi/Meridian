import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { SettingsProvider, useSettings } from './SettingsContext';

const get = vi.spyOn(axios, 'get') as any;
const put = vi.spyOn(axios, 'put') as any;

let ctx: ReturnType<typeof useSettings>;
function Probe() {
  ctx = useSettings();
  return (
    <div>
      <span data-testid="loading">{String(ctx.loading)}</span>
      <span data-testid="error">{String(ctx.loadError)}</span>
      <span data-testid="theme">{ctx.settings.general.theme}</span>
    </div>
  );
}
const renderProvider = () => render(<SettingsProvider><Probe /></SettingsProvider>);

const serverSettings = {
  general: { language: 'it', theme: 'dark' },
  user_preferences: { saved_pipelines: [], default_pipeline_id: null },
  modules: {},
};

describe('SettingsContext', () => {
  beforeEach(() => {
    get.mockReset();
    put.mockReset();
  });

  it('falls back to defaults and sets loadError when fetch fails', async () => {
    get.mockRejectedValue(new Error('down'));
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent(/^false$/));
    expect(screen.getByTestId('error')).toHaveTextContent(/^true$/);
    expect(ctx.settings.general).toEqual({
      language: null, theme: 'light', startLayout: 'hero',
      registrationCoarsestLevel: 4, registrationFinestLevel: 1, freesurfer_license_path: null, setupWizardCompleted: false, researchDisclaimer: null,
    });
  });

  it('populates from the backend on success', async () => {
    get.mockResolvedValue({ data: serverSettings });
    renderProvider();
    expect(screen.getByTestId('loading')).toHaveTextContent(/^true$/);
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    expect(get).toHaveBeenCalledWith('/api/settings');
    expect(screen.getByTestId('error')).toHaveTextContent(/^false$/);
    expect(ctx.settings.general.language).toBe('it');
  });

  it('updateSetting PUTs and merges the key into local state', async () => {
    get.mockResolvedValue({ data: serverSettings });
    put.mockResolvedValue({});
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    await act(async () => {
      await ctx.updateSetting('general', 'theme', 'light');
    });
    expect(put).toHaveBeenCalledWith('/api/settings', { category: 'general', key: 'theme', value: 'light' });
    expect(screen.getByTestId('theme')).toHaveTextContent(/^light$/);
    expect(ctx.settings.general.language).toBe('it');
  });

  it('updateSetting applies the backend-sanitized value from the response', async () => {
    get.mockResolvedValue({ data: serverSettings });
    put.mockResolvedValue({ data: { status: 'ok', value: { dilate: 10 } } });
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    await act(async () => {
      await ctx.updateSetting('modules', 'lesionInpainting', { dilate: 50 });
    });
    expect(ctx.settings.modules.lesionInpainting).toEqual({ dilate: 10 });
  });

  it('serializes writes so they reach the backend in call order', async () => {
    get.mockResolvedValue({ data: serverSettings });
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    put.mockImplementationOnce(async () => {
      order.push('first-start');
      await new Promise<void>((r) => { releaseFirst = r; });
      order.push('first-end');
      return { data: { value: 'a' } };
    }).mockImplementationOnce(async () => {
      order.push('second-start');
      return { data: { value: 'b' } };
    });
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    let p1: Promise<void>, p2: Promise<void>;
    act(() => {
      p1 = ctx.updateSetting('general', 'theme', 'a');
      p2 = ctx.updateSetting('general', 'language', 'b');
    });
    await act(async () => { await Promise.resolve(); });
    expect(order).toEqual(['first-start']);
    await act(async () => { releaseFirst(); await p1!; await p2!; });
    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('a stale response does not overwrite a newer optimistic edit', async () => {
    get.mockResolvedValue({ data: serverSettings });
    put.mockResolvedValue({ data: { value: 'old' } });
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    await act(async () => {
      const pending = ctx.updateSetting('general', 'theme', 'old');
      ctx.setSettingLocal('general', 'theme', 'newer');
      await pending;
    });
    expect(screen.getByTestId('theme')).toHaveTextContent(/^newer$/);
  });

  it('updateSetting rethrows and leaves state untouched when the PUT fails', async () => {
    get.mockResolvedValue({ data: serverSettings });
    put.mockRejectedValue(new Error('nope'));
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/));
    await act(async () => {
      await expect(ctx.updateSetting('general', 'theme', 'light')).rejects.toThrow('nope');
    });
    expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/);
  });

  it('reloadSettings recovers from an initial failure and clears loadError', async () => {
    get.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ data: serverSettings });
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent(/^true$/));
    await act(async () => {
      await ctx.reloadSettings();
    });
    expect(screen.getByTestId('error')).toHaveTextContent(/^false$/);
    expect(screen.getByTestId('theme')).toHaveTextContent(/^dark$/);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('useSettings throws outside a provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Probe />)).toThrow(/SettingsProvider/);
    spy.mockRestore();
  });
});
