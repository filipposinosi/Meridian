import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import SettingsModal from './SettingsModal';

const addNotification = vi.fn();
const updateSetting = vi.fn(async () => {});
const setSettingLocal = vi.fn();
const reloadSettings = vi.fn(async () => {});
const ctx: any = {
  loading: false,
  settings: {
    general: { language: 'en', theme: 'light' },
    user_preferences: { default_pipeline_id: 'p1' },
    modules: { lesionDistanceThresholdMm: 10, filterTractograms: { outlier_threshold: 0.5, gaussian: 5 } },
  },
  updateSetting,
  setSettingLocal,
  reloadSettings,
};

vi.mock('./Notifications', () => ({ useNotifications: () => ({ addNotification }) }));
vi.mock('../contexts/SettingsContext', () => ({ useSettings: () => ctx }));
vi.mock('../features/settings/LibrarySettings', () => ({ default: () => <div>library-settings-stub</div> }));

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;
const put = vi.spyOn(axios, 'put') as any;
const del = vi.spyOn(axios, 'delete') as any;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  close() { this.closed = true; }
}

let deps: any;
let pipelines: any[];
let depsError: boolean;
const moduleOptions = {
  hasOptions: true,
  choices: [{ value: 'fw', label: 'FW' }],
  default: 'fw',
  inputs: [
    { name: 'vox', kind: 'param', type: 'number', default: 1, tier: 'basic', label: 'Voxel size', min: 0.5, max: 3 },
    { name: 'robust', kind: 'param', type: 'boolean', default: false, tier: 'basic', label: 'Robust' },
  ],
};
function route() {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/dependencies')) {
      if (depsError) throw new Error('deps down');
      return { data: deps };
    }
    if (url.endsWith('/pipelines')) return { data: pipelines };
    if (url.endsWith('/settings/freesurfer-license')) return { data: { path: null, configured: false, exists: false } };
    if (/\/module\/[^/]+\/options$/.test(url)) return { data: moduleOptions };
    throw new Error(`unexpected ${url}`);
  });
}

const open = () => render(<SettingsModal isOpen onClose={onClose} />);
let onClose: ReturnType<typeof vi.fn>;
const nav = (name: RegExp) => userEvent.click(within(document.querySelector('.settings-sidebar__nav') as HTMLElement).getByRole('button', { name }));

describe('SettingsModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    get.mockReset(); post.mockReset(); put.mockReset(); del.mockReset();
    onClose = vi.fn();
    ctx.loading = false;
    depsError = false;
    deps = {
      fsl: { name: 'FSL', description: 'FMRIB tools', installed: true, version: '6.0', installable: false },
      tractseg: { name: 'TractSeg', description: 'Bundle seg', installed: false, installable: true },
      manual: { name: 'Manual', description: 'by hand', installed: false, installable: false, install_instructions: 'run brew install x' },
    };
    pipelines = [
      { id: 'p1', name: 'Alpha', modules: ['a', 'b'], created_at: '2026-01-02T00:00:00Z' },
      { id: 'p2', name: 'Beta', modules: ['a'], created_at: '2026-02-02T00:00:00Z' },
    ];
    route();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  it('renders nothing visible when closed', () => {
    render(<SettingsModal isOpen={false} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders the dialog with all five category tabs and the general section by default', async () => {
    open();
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    const navEl = document.querySelector('.settings-sidebar__nav') as HTMLElement;
    const topLevel = Array.from(navEl.querySelectorAll('.settings-nav-item:not(.settings-nav-subitem)'));
    expect(topLevel.map(b => b.textContent)).toEqual([
      'General', 'Library & Storage', 'User Preferences', 'Modules', 'Dependencies',
    ]);
    expect(navEl.querySelectorAll('.settings-nav-subitem')).toHaveLength(6);
    expect(screen.getByRole('heading', { name: 'General' })).toBeInTheDocument();
    expect(screen.getByLabelText(/^Language$/)).toHaveValue('en');
    expect(screen.getByLabelText(/^Theme$/)).toHaveValue('light');
    await waitFor(() => expect(get).toHaveBeenCalled());
  });

  it('shows loading state instead of sections while settings load', () => {
    ctx.loading = true;
    open();
    expect(screen.queryByRole('heading', { name: 'General' })).not.toBeInTheDocument();
  });

  it('changing a select debounces then calls updateSetting and shows a saved toast', async () => {
    open();
    fireEvent.change(screen.getByLabelText(/^Theme$/), { target: { value: 'dark' } });
    expect(updateSetting).not.toHaveBeenCalled();
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'theme', 'dark'), { timeout: 2000 });
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('Settings saved', 'success'));
  });

  it('coalesces rapid changes of the same key into one save', async () => {
    open();
    const lang = screen.getByLabelText(/^Language$/);
    fireEvent.change(lang, { target: { value: 'it' } });
    fireEvent.change(lang, { target: { value: 'es' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(updateSetting).toHaveBeenCalledWith('general', 'language', 'es');
  });

  it('shows an error toast when saving fails', async () => {
    updateSetting.mockRejectedValueOnce(new Error('nope'));
    open();
    fireEvent.change(screen.getByLabelText(/^Theme$/), { target: { value: 'dark' } });
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('Error saving settings', 'error'), { timeout: 2000 });
  });

  it('flushes pending changes immediately when closed', async () => {
    const { rerender } = open();
    fireEvent.change(screen.getByLabelText(/^Theme$/), { target: { value: 'dark' } });
    rerender(<SettingsModal isOpen={false} onClose={onClose} />);
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'theme', 'dark'));
  });

  // BUG: flushPendingSettings() persists pending values on close but never clears their
  // debounce timers, so every flushed setting is saved a second time (and toasts twice) 400ms later.
  it('saves a flushed pending change exactly once', async () => {
    const { rerender } = open();
    fireEvent.change(screen.getByLabelText(/^Theme$/), { target: { value: 'dark' } });
    rerender(<SettingsModal isOpen={false} onClose={onClose} />);
    await waitFor(() => expect(updateSetting).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 600));
    expect(updateSetting).toHaveBeenCalledTimes(1);
  });

  it('Close and Done footer buttons call onClose', async () => {
    open();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('registration levels persist as numbers', async () => {
    ctx.settings.general = { ...ctx.settings.general, registrationCoarsestLevel: 4, registrationFinestLevel: 1 };
    open();
    expect(screen.getByLabelText(/^Coarsest$/)).toHaveValue('4');
    expect(screen.getByLabelText(/^Finest$/)).toHaveValue('1');
    fireEvent.change(screen.getByLabelText(/^Coarsest$/), { target: { value: '8' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'registrationCoarsestLevel', 8), { timeout: 2000 });
    expect(updateSetting).not.toHaveBeenCalledWith('general', 'registrationFinestLevel', expect.anything());
  });

  it('moving finest past coarsest drags coarsest up to keep coarsest >= finest', async () => {
    ctx.settings.general = { ...ctx.settings.general, registrationCoarsestLevel: 4, registrationFinestLevel: 1 };
    open();
    fireEvent.change(screen.getByLabelText(/^Finest$/), { target: { value: '8' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'registrationFinestLevel', 8), { timeout: 2000 });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'registrationCoarsestLevel', 8), { timeout: 2000 });
  });

  it('moving coarsest below finest drags finest down', async () => {
    ctx.settings.general = { ...ctx.settings.general, registrationCoarsestLevel: 4, registrationFinestLevel: 2 };
    open();
    fireEvent.change(screen.getByLabelText(/^Coarsest$/), { target: { value: '1' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'registrationCoarsestLevel', 1), { timeout: 2000 });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'registrationFinestLevel', 1), { timeout: 2000 });
  });

  it('library tab renders the library settings', async () => {
    open();
    await nav(/Library/);
    expect(screen.getByText(/library-settings-stub/)).toBeInTheDocument();
  });

  it('modules tab sliders save continuous values silently (no toast)', async () => {
    open();
    await nav(/^Modules$/);
    const sliders = screen.getAllByRole('slider');
    expect(sliders).toHaveLength(1);
    fireEvent.change(sliders[0], { target: { value: '25' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('modules', 'lesionDistanceThresholdMm', 25), { timeout: 2000 });
    expect(addNotification).not.toHaveBeenCalledWith('Settings saved', 'success');
  });

  it('tractogram filtering lives under Automatic tracking, not the Modules overview', async () => {
    open();
    await nav(/^Modules$/);
    expect(screen.queryByText('Outlier Threshold (alpha)')).toBeNull();
    await nav(/^Automatic Tracking$/);
    expect(await screen.findByText('Tractogram filtering')).toBeInTheDocument();
    const sliders = screen.getAllByRole('slider');
    fireEvent.change(sliders[0], { target: { value: '0.8' } });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('modules', 'filterTractograms', { outlier_threshold: 0.8, gaussian: 5 }), { timeout: 2000 });
  });

  it('SynthStrip settings render under General and not as a Modules entry', async () => {
    open();
    expect(await screen.findByText('Skull stripping (SynthStrip)')).toBeInTheDocument();
    expect(await screen.findByLabelText(/^Voxel size/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(expect.stringMatching(/\/module\/synthstrip\/options$/));
    const navEl = document.querySelector('.settings-sidebar__nav') as HTMLElement;
    expect(within(navEl).queryByRole('button', { name: /SynthStrip/i })).toBeNull();
    await nav(/^Modules$/);
    expect(screen.queryByText('Skull stripping (SynthStrip)')).toBeNull();
  });

  it('module defaults: edit, reset field and reset to factory persist minimal maps', async () => {
    ctx.settings.modules = { ...ctx.settings.modules, preprocessing: { vox: 2 } };
    open();
    await nav(/^Modules$/);
    await nav(/^Preprocessing$/);
    expect(screen.getByRole('button', { name: /^Modules$/ })).not.toHaveClass('active');
    expect(screen.getByRole('button', { name: /^Preprocessing$/ })).toHaveAttribute('aria-current', 'page');
    const vox = await screen.findByLabelText(/^Voxel size/);
    expect((vox as HTMLInputElement).value).toBe('2');
    // stored value shows as modified; factory default is 1
    await userEvent.click(screen.getByRole('button', { name: /Reset Voxel size/ }));
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('modules', 'preprocessing', {}), { timeout: 2000 });
    expect((screen.getByLabelText(/^Voxel size/) as HTMLInputElement).value).toBe('1');
    await userEvent.click(screen.getByLabelText('Robust'));
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('modules', 'preprocessing', { robust: true }), { timeout: 2000 });
    await userEvent.click(screen.getByRole('button', { name: 'Reset to factory' }));
    await waitFor(() => expect(updateSetting).toHaveBeenLastCalledWith('modules', 'preprocessing', {}), { timeout: 2000 });
    delete ctx.settings.modules.preprocessing;
  });

  it('the default framework is saved and still selected when Settings is reopened', async () => {
    moduleOptions.choices.push({ value: 'fw2', label: 'FW2' });
    const modules = ctx.settings.modules;
    setSettingLocal.mockImplementation((cat: string, key: string, value: unknown) => {
      ctx.settings = { ...ctx.settings, [cat]: { ...ctx.settings[cat], [key]: value } };
    });
    try {
      const { unmount } = open();
      await nav(/^Reconstruction$/);
      const select = await screen.findByLabelText('Framework');
      expect(select).toHaveValue('fw');
      await userEvent.selectOptions(select, 'fw2');
      unmount();
      expect(updateSetting).toHaveBeenCalledWith('modules', 'reconstruction', { choice: 'fw2' });
      open();
      await nav(/^Reconstruction$/);
      expect(await screen.findByLabelText('Framework')).toHaveValue('fw2');
    } finally {
      moduleOptions.choices.pop();
      setSettingLocal.mockReset();
      ctx.settings = { ...ctx.settings, modules };
    }
  });

  it('rapid edits to both filter sliders keep the sibling edit and update local state optimistically', async () => {
    open();
    await nav(/^Modules$/);
    await nav(/^Automatic Tracking$/);
    const sliders = await screen.findAllByRole('slider');
    fireEvent.change(sliders[0], { target: { value: '0.8' } });
    fireEvent.change(sliders[1], { target: { value: '9' } });
    expect(setSettingLocal).toHaveBeenCalledWith('modules', 'filterTractograms', { outlier_threshold: 0.8, gaussian: 5 });
    expect(setSettingLocal).toHaveBeenLastCalledWith('modules', 'filterTractograms', { outlier_threshold: 0.8, gaussian: 9 });
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('modules', 'filterTractograms', { outlier_threshold: 0.8, gaussian: 9 }), { timeout: 2000 });
    expect(updateSetting).toHaveBeenCalledTimes(1);
  });

  it('a failed save reloads the settings from the backend', async () => {
    updateSetting.mockRejectedValueOnce(new Error('422'));
    open();
    await userEvent.selectOptions(screen.getByLabelText('Theme'), 'dark');
    await waitFor(() => expect(reloadSettings).toHaveBeenCalled(), { timeout: 2000 });
  });

  describe('saved pipelines', () => {
    it('lists pipelines, marks the default, and sets another as default', async () => {
      put.mockResolvedValue({ data: {} });
      open();
      await nav(/User Preferences/);
      expect(await screen.findByText(/^Alpha$/)).toBeInTheDocument();
      expect(screen.getByText(/^Beta$/)).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Set as default' })).toHaveLength(1);
      await userEvent.click(screen.getByRole('button', { name: 'Set as default' }));
      await waitFor(() => expect(put).toHaveBeenCalledWith('/api/pipelines/p2/set-default'));
      await waitFor(() => expect(reloadSettings).toHaveBeenCalled());
      expect(updateSetting).not.toHaveBeenCalledWith('user_preferences', 'default_pipeline_id', 'p2');
    });

    it('deletes after confirmation and refreshes the list', async () => {
      del.mockResolvedValue({ data: {} });
      open();
      await nav(/User Preferences/);
      await screen.findByText(/^Beta$/);
      await userEvent.click(screen.getAllByRole('button', { name: 'Delete pipeline' })[1]);
      expect(del).not.toHaveBeenCalled();
      pipelines = [pipelines[0]];
      await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
      await waitFor(() => expect(del).toHaveBeenCalledWith('/api/pipelines/p2'));
      await waitFor(() => expect(screen.queryByText(/^Beta$/)).not.toBeInTheDocument());
      expect(addNotification).toHaveBeenCalledWith('Pipeline deleted.', 'success');
    });

    it('cancelling the delete confirmation does not call the API', async () => {
      open();
      await nav(/User Preferences/);
      await screen.findByText(/^Beta$/);
      await userEvent.click(screen.getAllByRole('button', { name: 'Delete pipeline' })[0]);
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(del).not.toHaveBeenCalled();
    });

    it('shows empty state', async () => {
      pipelines = [];
      open();
      await nav(/User Preferences/);
      expect(await screen.findByText(/No saved pipelines/)).toBeInTheDocument();
    });

    it('shows an error state when pipelines fail to load', async () => {
      get.mockImplementation(async (url: string) => {
        if (url.endsWith('/pipelines')) throw new Error('pipes down');
        return { data: deps };
      });
      open();
      await nav(/User Preferences/);
      expect(await screen.findByText(/Pipelines could not be loaded/)).toBeInTheDocument();
    });
  });

  describe('dependencies', () => {
    it('lists installed, installable and manual-install dependencies', async () => {
      open();
      await nav(/Dependencies/);
      expect(await screen.findByText(/^FSL$/)).toBeInTheDocument();
      expect(screen.getByText('v6.0')).toBeInTheDocument();
      expect(screen.getByText(/^Installed$/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Install' })).toBeInTheDocument();
      expect(screen.getByText(/Manual installation required/)).toBeInTheDocument();
      expect(screen.getByText(/run brew install x/)).toBeInTheDocument();
    });

    it('uninstalls a managed dependency after an inline confirm', async () => {
      deps = {
        scilpy: { name: 'Scilpy', description: 'Tractography', installed: true, installable: true, uninstallable: true, group: 'tractography' },
        docker: { name: 'Docker', description: 'Containers', installed: true, installable: true, uninstallable: false, group: 'runtime' },
      };
      post.mockResolvedValue({ data: { status: 'uninstalled' } });
      open();
      await nav(/Dependencies/);
      const buttons = await screen.findAllByRole('button', { name: 'Uninstall' });
      expect(buttons).toHaveLength(1);
      await userEvent.click(buttons[0]);
      expect(post).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
      await waitFor(() => expect(post).toHaveBeenCalledWith('/api/dependencies/scilpy/uninstall'));
    });

    it('groups rows by category and shows Requires Docker hints', async () => {
      deps = {
        docker: { name: 'Docker', description: 'Containers', installed: true, version: 'Docker version 27.0.1, build abc', installable: true, group: 'runtime' },
        lit: { name: 'LIT', description: 'Inpainting', installed: false, installable: true, group: 'ai', requires: ['docker'] },
      };
      open();
      await nav(/Dependencies/);
      expect(await screen.findByRole('region', { name: 'Runtime' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'AI models' })).toBeInTheDocument();
      expect(screen.getByText('v27.0.1')).toBeInTheDocument();
      expect(screen.getByText('Requires Docker')).toBeInTheDocument();
    });

    it('docker installed but not running offers Start Docker and streams the wait phase', async () => {
      deps = { docker: { name: 'Docker', description: 'Containers', installed: false, state: 'not_running', error: 'Docker is installed but not running', installable: true, group: 'runtime' } };
      post.mockResolvedValue({ data: {} });
      open();
      await nav(/Dependencies/);
      expect(await screen.findByText('Not running')).toBeInTheDocument();
      expect(screen.getByText(/installed but not running/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Start Docker' }));
      await waitFor(() => expect(post).toHaveBeenCalledWith('/api/dependencies/docker/start', undefined));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      act(() => FakeEventSource.instances[0].onmessage!({ data: JSON.stringify({ status: 'installing', progress: 92, phase: 'waiting_daemon', logs: ['Waiting for Docker to start'] }) }));
      expect(screen.getAllByText('Waiting for Docker to start').length).toBeGreaterThan(0);
    });

    it('failed install shows Needs attention, Retry and an expandable log', async () => {
      post.mockResolvedValue({ data: {} });
      open();
      await nav(/Dependencies/);
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      act(() => FakeEventSource.instances[0].onmessage!({ data: JSON.stringify({ status: 'error', progress: 30, error_msg: 'disk full', logs: ['line one', 'line two'] }) }));
      expect(await screen.findByText('Needs attention')).toBeInTheDocument();
      expect(screen.getByText('disk full')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      const toggle = screen.getByRole('button', { name: 'Show log' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(toggle);
      expect(document.querySelector('.dep-log')?.textContent).toBe('line one\nline two');
    });

    it('hides the raw probe error for a plainly not-installed dependency', async () => {
      deps = { docker: { name: 'Docker', description: 'Containers', installed: false, state: 'not_installed', error: "[Errno 2] No such file or directory: 'docker'", installable: true, group: 'runtime' } };
      open();
      await nav(/Dependencies/);
      expect(await screen.findByText('Not Installed')).toBeInTheDocument();
      expect(screen.queryByText(/Errno 2/)).not.toBeInTheDocument();
    });

    it('shows an explicit empty state when no dependencies are reported', async () => {
      deps = {};
      open();
      await nav(/Dependencies/);
      expect(await screen.findByText('No dependencies reported')).toBeInTheDocument();
    });

    it('shows an error with retry when dependencies fail to load', async () => {
      depsError = true;
      open();
      await nav(/Dependencies/);
      expect(await screen.findByText(/Dependencies could not be loaded/)).toBeInTheDocument();
      depsError = false;
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText(/^FSL$/)).toBeInTheDocument();
    });

    it('install posts dep_key, streams progress and marks installed on completion', async () => {
      post.mockResolvedValue({ data: {} });
      open();
      await nav(/Dependencies/);
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
      await waitFor(() => expect(post).toHaveBeenCalledWith('/api/dependencies/install', { dep_key: 'tractseg' }));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      const es = FakeEventSource.instances[0];
      expect(es.url).toBe('/api/dependencies/tractseg/stream');
      act(() => es.onmessage!({ data: JSON.stringify({ status: 'installing', progress: 40, logs: ['downloading'] }) }));
      expect(screen.getByText('40%')).toBeInTheDocument();
      expect(screen.getByText(/^downloading$/)).toBeInTheDocument();
      act(() => es.onmessage!({ data: JSON.stringify({ status: 'completed', progress: 100, logs: [] }) }));
      expect(addNotification).toHaveBeenCalledWith('Installation completed successfully', 'success');
      expect(es.closed).toBe(true);
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument());
    });

    it('install start failure surfaces backend detail and restores the button', async () => {
      post.mockRejectedValue({ response: { data: { detail: 'docker missing' } } });
      open();
      await nav(/Dependencies/);
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
      await waitFor(() => expect(addNotification).toHaveBeenCalledWith('docker missing', 'error'));
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByText('docker missing')).toBeInTheDocument();
    });

    it('lost install stream shows a connection-lost error', async () => {
      post.mockResolvedValue({ data: {} });
      open();
      await nav(/Dependencies/);
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
      // EventSource auto-reconnects: a few consecutive errors are tolerated before failing.
      act(() => FakeEventSource.instances[0].onerror!());
      act(() => FakeEventSource.instances[0].onerror!());
      expect(screen.queryByText(/Installation connection lost/)).not.toBeInTheDocument();
      act(() => FakeEventSource.instances[0].onerror!());
      expect(await screen.findByText(/Installation connection lost/)).toBeInTheDocument();
    });
  });

  it('Dependencies tab offers to run the setup wizard again', async () => {
    route();
    const onRun = vi.fn();
    render(<SettingsModal isOpen onClose={onClose} onRunSetupWizard={onRun} />);
    await nav(/dependencies/i);
    await userEvent.click(await screen.findByRole('button', { name: /run setup wizard again/i }));
    expect(onRun).toHaveBeenCalled();
  });
});
