import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import FirstRunWizard from './FirstRunWizard';

const updateSetting = vi.fn(async () => {});
vi.mock('../../components/Notifications', () => ({ useNotifications: () => ({ addNotification: vi.fn() }) }));
vi.mock('../../contexts/SettingsContext', () => ({
  useSettings: () => ({ settings: { general: {} }, updateSetting }),
}));

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  close() {}
  emit(data: object) { this.onmessage?.({ data: JSON.stringify(data) }); }
}

const deps = {
  docker: { name: 'Docker', description: 'Containers', installed: false, installable: false, category: 'host', install_instructions: 'get docker' },
  freesurfer: { name: 'FreeSurfer', description: 'Seg', installed: false, installable: true, category: 'host' },
  tractseg: { name: 'TractSeg', description: 'Bundles', installed: false, installable: true, category: 'python' },
};

const setup = (props: Partial<React.ComponentProps<typeof FirstRunWizard>> = {}) => {
  const onHide = vi.fn(); const onComplete = vi.fn();
  render(<FirstRunWizard open onHide={onHide} onComplete={onComplete} {...props} />);
  return { onHide, onComplete };
};
const next = () => userEvent.click(screen.getByRole('button', { name: /^next$/i }));

describe('FirstRunWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeEventSource.instances = [];
    (globalThis as any).EventSource = FakeEventSource;
    get.mockReset(); post.mockReset();
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/dependencies')) return { data: deps };
      if (url.endsWith('/settings/freesurfer-license')) return { data: { path: null, configured: false, exists: false } };
      throw new Error(`unexpected ${url}`);
    });
    post.mockResolvedValue({ data: {} });
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });

  it('installs the tools picked in the setup window, in order, without a click', async () => {
    setup({ autoInstall: ['freesurfer', 'tractseg'] });
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'freesurfer' }));
    FakeEventSource.instances[0].emit({ status: 'completed', progress: 100, logs: [] });
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'tractseg' }));
  });

  it('renders nothing when closed', () => {
    setup({ open: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows bundle cards on the tools step, with the individual list behind a disclosure', async () => {
    setup();
    expect(screen.getByRole('dialog')).toBeTruthy();
    await next();
    const card = await screen.findByRole('checkbox', { name: /tractography/i });
    expect(card.getAttribute('aria-checked')).toBe('true'); // pre-selected
    expect(card.textContent).toContain('TractSeg');
    expect(card.textContent).toContain('Docker');
    // Core and Segmentation have none of their tools in this catalogue: no card
    expect(screen.queryByRole('checkbox', { name: /^core/i })).toBeNull();
    expect(screen.getByText(/choose individual tools/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^back$/i }));
    expect(screen.queryByRole('checkbox', { name: /tractography/i })).toBeNull();
  });

  it('a card toggles all of its tools; with nothing picked, Next replaces Install', async () => {
    setup();
    await next();
    const card = await screen.findByRole('checkbox', { name: /tractography/i });
    expect(screen.getByRole('button', { name: /^install \(1\)$/i })).toBeTruthy();
    await userEvent.click(card);
    expect(card.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('button', { name: /^install \(/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^next$/i })).toBeTruthy();
    await userEvent.click(card);
    expect(card.getAttribute('aria-checked')).toBe('true');
  });

  it('installs the selected bundles and reports progress on the summary', async () => {
    setup();
    await next();
    await userEvent.click(await screen.findByRole('button', { name: /^install \(1\)$/i }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'tractseg' }));
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    FakeEventSource.instances[0].emit({ status: 'installing', progress: 40, logs: [] });
    expect(await screen.findByText('40%')).toBeTruthy();
  });

  it('an individual pick outside the bundles is installed too', async () => {
    setup();
    await next();
    await userEvent.click(await screen.findByRole('checkbox', { name: /tractography/i })); // deselect
    await userEvent.click(screen.getByRole('checkbox', { name: 'FreeSurfer' }));
    await userEvent.click(screen.getByRole('button', { name: /^install \(1\)$/i }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'freesurfer' }));
    expect(post).not.toHaveBeenCalledWith(expect.anything(), { dep_key: 'tractseg' });
  });

  it('installs a missing tool from the summary, which also holds the FreeSurfer license', async () => {
    setup();
    await next();
    await userEvent.click(await screen.findByRole('checkbox', { name: /tractography/i }));
    await next();
    expect(await screen.findByText('FreeSurfer license')).toBeTruthy();
    await userEvent.click(screen.getAllByRole('button', { name: /^install$/i })[0]);
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'freesurfer' }));
  });

  it('shows the offline note when there is no internet', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    setup();
    await next();
    expect(await screen.findByText(/no internet/i)).toBeTruthy();
  });

  it('shows the offline note after a network install failure', async () => {
    setup();
    await next();
    await userEvent.click(await screen.findByRole('button', { name: /^install \(1\)$/i }));
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    FakeEventSource.instances[0].emit({ status: 'error', progress: 0, logs: [], error_msg: 'Failed to resolve host: connection timed out' });
    expect(await screen.findByText(/no internet/i)).toBeTruthy();
  });

  it('skip completes; Finish completes from the summary; Esc only hides', async () => {
    const { onComplete, onHide } = setup();
    await userEvent.keyboard('{Escape}');
    expect(onHide).toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /skip setup/i }));
    expect(onComplete).toHaveBeenCalledTimes(1);
    await next();
    await userEvent.click(await screen.findByRole('checkbox', { name: /tractography/i }));
    await next();
    await userEvent.click(await screen.findByRole('button', { name: /^finish$/i }));
    expect(onComplete).toHaveBeenCalledTimes(2);
  });

  it('offers Start Docker when Docker is installed but not running', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/dependencies')) return { data: { ...deps, docker: { ...deps.docker, installable: true, state: 'not_running', error: 'daemon down' } } };
      if (url.endsWith('/settings/freesurfer-license')) return { data: { path: null, configured: false, exists: false } };
      throw new Error(`unexpected ${url}`);
    });
    setup();
    await next();
    await userEvent.click(await screen.findByRole('button', { name: /start docker/i }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/docker/start'), undefined));
  });

  it('disables Finish and Skip while the picked installs are running', async () => {
    setup({ autoInstall: ['freesurfer'] });
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/dependencies/install'), { dep_key: 'freesurfer' }));
    expect((screen.getByRole('button', { name: /^finish$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /skip setup/i }) as HTMLButtonElement).disabled).toBe(true);
    FakeEventSource.instances[0].emit({ status: 'completed', progress: 100, logs: [] });
    await waitFor(() => expect((screen.getByRole('button', { name: /^finish$/i }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('skips Docker-based installs when Docker answers permission denied', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/dependencies')) return { data: { ...deps, synthstrip: { name: 'SynthStrip', description: 'x', installed: false, installable: true, category: 'python', requires: ['docker'] } } };
      if (url.endsWith('/dependencies/docker')) return { data: { installed: false, error: 'permission denied while trying to connect' } };
      if (url.endsWith('/settings/freesurfer-license')) return { data: { path: null, configured: false, exists: false } };
      throw new Error(`unexpected ${url}`);
    });
    setup({ autoInstall: ['synthstrip'] });
    expect(await screen.findByText(/skipped/i)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });
});
