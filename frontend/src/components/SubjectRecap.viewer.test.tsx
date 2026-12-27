import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';

vi.mock('@niivue/niivue', async () => (await import('../test/mocks/niivue')).niivueModuleMock());

const stable = vi.hoisted(() => ({
  settings: { settings: { general: {}, viewer: {} }, updateSetting: () => {}, loadError: null },
  runs: { runs: {} as Record<string, any>, addRun: () => {}, addSyntheticRun: () => {}, updateSyntheticRun: () => {} },
  notif: { addNotification: () => {} },
}));
vi.mock('../contexts/SettingsContext', () => ({ useSettings: () => stable.settings }));
vi.mock('./RunContext', () => ({ useRuns: () => stable.runs }));
vi.mock('./Notifications', () => ({ useNotifications: () => stable.notif }));

import SubjectRecap from './SubjectRecap';
import { HERO_FRACTION } from '../features/viewer/heroLayout';
import { resetNiivueMock, lastNiivueInstance, NVImageMock, NVMeshMock } from '../test/mocks/niivue';

const T1 = 'sub-subject-001/anat/sub-subject-001_T1w.nii.gz';
const LESION = 'sub-subject-001/anat/lesion.nii.gz';
const TCK = 'processed/tracts/CST_L.tck';
const TCK2 = 'processed/tracts/CST_R.tck';

const tree = {
  name: 'subject-001', path: '', type: 'dir',
  children: [
    { name: 'sub-subject-001_T1w.nii.gz', path: T1, type: 'file' },
    { name: 'lesion.nii.gz', path: LESION, type: 'file' },
    { name: 'CST_L.tck', path: TCK, type: 'file' },
    { name: 'CST_R.tck', path: TCK2, type: 'file' },
  ],
};

const atlas = {
  atlas_id: 'Schaefer',
  dseg_path: 'processed/atlas/dseg.nii.gz',
  networks_7: ['Vis', 'SomMot'],
  networks_17: ['VisCent'],
  networks_7_indices: { Vis: [1, 2], SomMot: [3] },
  networks_17_indices: { VisCent: [1] },
};

type GetHandler = (url: string) => unknown;
let getOverrides: Record<string, GetHandler> = {};
let fetchMock: ReturnType<typeof vi.fn>;
let getSpy: { mock: { calls: unknown[][] } };
let postSpy: { mock: { calls: unknown[][] } };
let deleteSpy: { mock: { calls: unknown[][] }; mockResolvedValue: (v: never) => unknown };

const renderRecap = () => render(<SubjectRecap subject="subject-001" onProceed={vi.fn()} onBack={vi.fn()} />);
const fetchedUrls = () => fetchMock.mock.calls.map(c => decodeURIComponent(String(c[0])));
const getUrls = () => getSpy.mock.calls.map(c => String(c[0]));

const panel = async () => waitFor(() => {
  const el = document.querySelector('.index-panel') as HTMLElement;
  expect(el).not.toBeNull();
  return el;
});
const rail = (name: RegExp) => screen.getByRole('tab', { name });
const subTab = async (name: string) => userEvent.click(within(await panel()).getByRole('tab', { name }));
const rowOf = (text: string) => (screen.queryByText(text, { selector: '.index-row__name' })?.closest('.index-row') ?? null) as HTMLElement | null;
const loadedT1 = async () => { await screen.findByText('T1w', { selector: '.index-row__name' }); };

describe('SubjectRecap viewer', () => {
  beforeEach(() => {
    // Wide window: the index panel starts open.
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    resetNiivueMock();
    getOverrides = {};
    stable.runs = { runs: {}, addRun: () => {}, addSyntheticRun: () => {}, updateSyntheticRun: () => {} };
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    getSpy = vi.spyOn(axios, 'get').mockImplementation((async (url: string) => {
      for (const [suffix, h] of Object.entries(getOverrides)) {
        if (url.endsWith(suffix)) {
          const r = h(url);
          if (r instanceof Error) throw r;
          return r;
        }
      }
      if (url.endsWith('/nifti-tree')) return { data: tree };
      if (url.endsWith('/tract-files')) return { data: { tracts: [{ name: 'CST_L.tck', path: TCK }, { name: 'CST_R.tck', path: TCK2 }] } };
      if (url.endsWith('/parcellation-atlases')) return { data: { atlases: [atlas] } };
      return { data: {} };
    }) as never);
    deleteSpy = vi.spyOn(axios, 'delete').mockResolvedValue({ data: {} } as never);
    postSpy = vi.spyOn(axios, 'post').mockImplementation((async (url: string, body: any) => {
      if (url.endsWith('/warp-to-mni') || url.endsWith('/live-registration')) return { data: { display_path: body.source_path } };
      if (url.endsWith('/run')) return { data: { run_id: 'tb-run-1' } };
      return { data: {} };
    }) as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
    } as never);
    fetchMock = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({}), text: async () => '', arrayBuffer: async () => new ArrayBuffer(8),
    }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await new Promise(r => setTimeout(r, 50));
  });

  it('requests the nifti-tree on mount and loads the native T1w as the first anatomical volume', async () => {
    renderRecap();
    await waitFor(() => expect(fetchedUrls().some(u => u.includes(`/nifti-file?path=${T1}`))).toBe(true));
    expect(getUrls().some(u => u.endsWith('/subjects/subject-001/nifti-tree'))).toBe(true);
    const nv = lastNiivueInstance()!;
    await waitFor(() => expect(nv.addVolume).toHaveBeenCalled());
    expect(NVImageMock.loadFromUrl.mock.calls[0][0].name).toBe('sub-subject-001_T1w.nii.gz');
    await loadedT1();
    // Hero layout: 3D big on the left, the three slices in one column on the right.
    expect(nv.opts).toMatchObject({ multiplanarLayout: 1, heroImageFraction: HERO_FRACTION, show3D: true });
    // The inspector placement reads the same constant through --hero-frac.
    expect((document.querySelector('.recap-stage') as HTMLElement).style.getPropertyValue('--hero-frac')).toBe(String(HERO_FRACTION));
    // Nothing is selected yet: the inspector is hidden.
    expect(rowOf('T1w')).toHaveAttribute('aria-selected', 'false');
    const card = document.querySelector('.floating-card') as HTMLElement;
    expect(card.hidden).toBe(true);
    await userEvent.click(rowOf('T1w')!);
    await waitFor(() => expect(card.hidden).toBe(false));
    expect(within(card).getByRole('heading', { level: 2 }).textContent).toBe('T1w');
    // Opening the inspector never reserves canvas room (it floats over the hero view).
    expect(card.parentElement!.style.getPropertyValue('--card-w')).toBe('');
    // Close clears the selection and hides it again.
    await userEvent.click(within(card).getByRole('button', { name: /Close inspector/ }));
    expect(card.hidden).toBe(true);
    expect(rowOf('T1w')).toHaveAttribute('aria-selected', 'false');
  });

  it('fetches tract options from /tract-files and loads a selected tract as a mesh', async () => {
    renderRecap();
    await waitFor(() => expect(getUrls().some(u => u.endsWith('/tract-files'))).toBe(true));
    await userEvent.click(rail(/Tracts/));
    await subTab('Available');
    await userEvent.click(await screen.findByText('CST_L', { selector: '.index-row__name' }));
    await waitFor(() => expect(fetchedUrls().some(u => u.includes(`/nifti-file?path=${TCK}`))).toBe(true));
    await waitFor(() => expect(NVMeshMock.loadFromUrl).toHaveBeenCalled());
    expect(NVMeshMock.loadFromUrl.mock.calls[0][0].path).toBe(TCK);
    await waitFor(() => expect(lastNiivueInstance()!.addMesh).toHaveBeenCalled());
    await subTab('Loaded');
    await waitFor(() => expect(rowOf('CST_L')).not.toBeNull());
  });

  it('falls back to the nifti-tree for tract discovery when /tract-files fails', async () => {
    getOverrides['/tract-files'] = () => new Error('boom');
    renderRecap();
    await userEvent.click(rail(/Tracts/));
    await subTab('Available');
    expect(await screen.findByText('CST_L', { selector: '.index-row__name' })).toBeInTheDocument();
  });

  it('flattens network options across atlases with "Atlas · N-network" metadata and loads the selection', async () => {
    renderRecap();
    await waitFor(() => expect(getUrls().some(u => u.endsWith('/parcellation-atlases'))).toBe(true));
    await userEvent.click(rail(/Networks/));
    await subTab('Available');
    await waitFor(() => expect(document.querySelectorAll('.index-row')).toHaveLength(3));
    const metas = Array.from(document.querySelectorAll('.index-row__meta')).map(o => o.textContent ?? '');
    expect(metas.some(t => /Schaefer · Yeo's 7 networks/.test(t))).toBe(true);
    expect(metas.some(t => /Schaefer · Yeo's 17 networks/.test(t))).toBe(true);
    await userEvent.click(document.querySelector('.index-row') as HTMLElement);
    await waitFor(() => expect(fetchedUrls().some(u => u.includes('/parcellation-network?'))).toBe(true));
    expect(fetchedUrls().find(u => u.includes('/parcellation-network?'))).toContain('network_type=7networks');
  });

  it('changes the layer opacity through the inline slider', async () => {
    renderRecap();
    await loadedT1();
    await userEvent.click(rowOf('T1w')!);
    const nv = lastNiivueInstance()!;
    const slider = document.querySelector('.recap-layer-inline-opacity input') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '0.4' } });
    await waitFor(() => {
      const touched = nv.setOpacity.mock.calls.some(c => Math.abs(Number(c[1]) - 0.4) < 1e-6)
        || nv.volumes.some(v => Math.abs(Number(v.opacity) - 0.4) < 1e-6);
      expect(touched).toBe(true);
    });
    expect(slider.value).toBe('0.4');
  });

  it('shows layer actions only for the selected layer', async () => {
    renderRecap();
    await loadedT1();
    await subTab('Files');
    await userEvent.click(await screen.findByText('lesion', { selector: '.index-row__name' }));
    await subTab('Loaded');
    await waitFor(() => expect(document.querySelectorAll('.index-list .index-row')).toHaveLength(2));
    await userEvent.click(rowOf('lesion')!);
    // One colormap button + one set of actions, for the selected layer only.
    const cmaps = () => document.querySelectorAll('.floating-card .colormap-dropdown-container button');
    await waitFor(() => expect(cmaps()).toHaveLength(1));
    expect(document.querySelector('.floating-card h2')!.textContent).toBe('lesion');
    await userEvent.click(rowOf('T1w')!);
    await waitFor(() => expect(rowOf('T1w')).toHaveAttribute('aria-selected', 'true'));
    expect(rowOf('lesion')).toHaveAttribute('aria-selected', 'false');
    expect(cmaps()).toHaveLength(1);
    expect(document.querySelector('.floating-card h2')!.textContent).toBe('T1w');
  });

  it('shows tract actions only for the selected tract, and the actions move with the selection', async () => {
    renderRecap();
    await userEvent.click(rail(/Tracts/));
    await subTab('Available');
    await waitFor(() => expect(getUrls().some(u => u.endsWith('/tract-files'))).toBe(true));
    await userEvent.click(await screen.findByText('CST_L', { selector: '.index-row__name' }));
    await userEvent.click(await screen.findByText('CST_R', { selector: '.index-row__name' }));
    await subTab('Loaded');
    await waitFor(() => expect(document.querySelectorAll('.index-list .index-row')).toHaveLength(2));
    expect(screen.queryAllByRole('button', { name: /^Tracking$/ })).toHaveLength(0);
    await userEvent.click(rowOf('CST_R')!);
    await waitFor(() => expect(rowOf('CST_R')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getAllByRole('button', { name: /^Tracking$/ })).toHaveLength(1);
    expect(document.querySelector('.floating-card h2')!.textContent).toBe('CST_R');
    await userEvent.click(rowOf('CST_L')!);
    await waitFor(() => expect(rowOf('CST_L')).toHaveAttribute('aria-selected', 'true'));
    expect(document.querySelector('.floating-card h2')!.textContent).toBe('CST_L');
    expect(screen.getAllByRole('button', { name: /^Tracking$/ })).toHaveLength(1);
  });

  it('shows the grid preloader until the main volume is drawn', async () => {
    renderRecap();
    expect(document.querySelector('.viewer-preload .grid-ripple')).not.toBeNull();
    await waitFor(() => expect(document.querySelector('canvas')).not.toBeNull());
    await waitFor(() => expect(document.querySelector('.viewer-preload')).toBeNull(), { timeout: 3000 });
  });

  it('plan actions: select a plan, rename it without whitespaces, and delete only after confirming', async () => {
    getOverrides['/resection-plans'] = () => ({ data: [{ name: 'Plan_A', maskPath: 'm', historyPath: 'h', volumePath: T1 }] });
    renderRecap();
    await userEvent.click(rail(/Plans/));
    const row = await waitFor(() => { const r = rowOf('Plan_A'); expect(r).not.toBeNull(); return r!; });
    expect(screen.queryByRole('button', { name: /Load plan/ })).toBeNull();
    await userEvent.click(row);
    expect(await screen.findByRole('button', { name: /^Load plan$/ })).toBeInTheDocument();
    await userEvent.click(screen.getByTitle(/rename/i));
    const input = document.querySelector('.resection-plan-name-input') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Plan B{Enter}');
    await waitFor(() => expect(rowOf('Plan_B')).not.toBeNull());
    expect(rowOf('Plan_B')).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }));
    expect(deleteSpy.mock.calls.some(c => String(c[0]).includes('resection-plans'))).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    await waitFor(() => expect(deleteSpy.mock.calls.some(c => String(c[0]).includes('resection-plans/Plan_B'))).toBe(true));
    await waitFor(() => expect(rowOf('Plan_B')).toBeNull());
  });

  it('renders without crashing when the nifti-tree request fails', async () => {
    getOverrides['/nifti-tree'] = () => new Error('Network Error');
    getOverrides['/tract-files'] = () => new Error('Network Error');
    renderRecap();
    await waitFor(() => expect(getUrls().filter(u => u.endsWith('/nifti-tree')).length).toBeGreaterThan(0));
    await panel();
    expect(document.querySelector('.index-row')).toBeNull();
    expect(fetchedUrls().some(u => u.includes('/nifti-file?'))).toBe(false);
    await userEvent.click(rail(/Tracts/));
    await waitFor(() => expect(document.querySelector('.tract-list-error')?.textContent).toMatch(/fail|error/i));
  });

  it('tears down the viewer and cleans session temps on unmount', async () => {
    const { unmount } = renderRecap();
    await loadedT1();
    unmount();
    await waitFor(() => expect(deleteSpy.mock.calls.some(c => String(c[0]).endsWith('/cleanup-session-temps'))).toBe(true));
    expect(document.querySelector('.index-row')).toBeNull();
  });

  it('ignores pre-existing completed trackBundles runs on mount and sends targeted bundle options on Tracking', async () => {
    stable.runs = {
      runs: {
        oldRun: {
          data: {
            run_id: 'oldRun',
            subject_id: 'subject-001',
            status: 'completed',
            modules: ['trackBundles'],
            module_progress: [{ name: 'trackBundles', status: 'completed' }],
          },
          logs: [],
        },
      },
      addRun: () => {},
      addSyntheticRun: () => {},
      updateSyntheticRun: () => {},
    } as any;
    renderRecap();
    await waitFor(() => expect(getUrls().some(u => u.endsWith('/tract-files'))).toBe(true));
    await userEvent.click(rail(/Tracts/));
    // Historical completed run must NOT dump existing tracts into Loaded on mount.
    expect(document.querySelectorAll('.index-list .index-row')).toHaveLength(0);

    await subTab('Available');
    await userEvent.click(await screen.findByText('CST_R', { selector: '.index-row__name' }));
    await subTab('Loaded');
    await userEvent.click(rowOf('CST_R')!);
    await userEvent.click(await screen.findByRole('button', { name: /^Tracking$/ }));
    await waitFor(() => expect(postSpy.mock.calls.some(c => String(c[0]).endsWith('/run'))).toBe(true));
    const runCall = postSpy.mock.calls.find(c => String(c[0]).endsWith('/run'))!;
    expect((runCall[1] as any).selection.module_options).toEqual({
      trackBundles: { bundle: 'CST_R', force: true },
    });
  });

  it('initializes ROI groups and ROIs with underscores and strips whitespaces during rename', async () => {
    renderRecap();
    await loadedT1();
    await userEvent.click(rail(/Tracts/));
    const addBtn = await waitFor(() => {
      const btn = document.querySelector('.index-panel .resection-plan-add-row') as HTMLElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    await userEvent.click(addBtn);
    await waitFor(() => expect(rowOf('Untitled_1')).not.toBeNull());
    const roiInput = await waitFor(() => {
      const el = document.querySelector('.label-edit-input') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(roiInput.value).toBe('ROI_1');
    await userEvent.clear(roiInput);
    await userEvent.type(roiInput, 'My Seed ROI{Enter}');
    await waitFor(() => expect(screen.getByText('My_Seed_ROI')).toBeInTheDocument());
  });

  it('links ROIs to each tract: hides/restores ROIs when a tract or ROI group is hidden, and deletes ROIs with the tract', async () => {
    const roiTree = {
      name: 'subject-001', path: '', type: 'dir',
      children: [
        ...tree.children,
        {
          name: 'processed', path: 'processed', type: 'dir',
          children: [
            {
              name: 'segmentations', path: 'processed/segmentations', type: 'dir',
              children: [
                {
                  name: 'roi', path: 'processed/segmentations/roi', type: 'dir',
                  children: [
                    {
                      name: 'CST_L', path: 'processed/segmentations/roi/CST_L', type: 'dir',
                      children: [{ name: 'include_1.nii.gz', path: 'processed/segmentations/roi/CST_L/include_1.nii.gz', type: 'file' }],
                    },
                    {
                      name: 'CST_R', path: 'processed/segmentations/roi/CST_R', type: 'dir',
                      children: [{ name: 'include_1.nii.gz', path: 'processed/segmentations/roi/CST_R/include_1.nii.gz', type: 'file' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    getOverrides['/nifti-tree'] = () => ({ data: roiTree });
    deleteSpy.mockResolvedValue({ data: { status: 'ok', deleted_files: [] } } as never);

    renderRecap();
    await loadedT1();
    const nv = lastNiivueInstance()!;
    nv.loadDrawing.mockImplementation(async (img: any) => {
      nv.drawBitmap = new Uint8Array(8);
      if (img?.url?.includes('CST_L')) {
        nv.drawBitmap.fill(1, 0, 4);
      } else if (img?.url?.includes('CST_R')) {
        nv.drawBitmap.fill(1, 4, 8);
      }
    });

    await userEvent.click(rail(/Tracts/));
    await subTab('Available');
    await userEvent.click(await screen.findByText('CST_L', { selector: '.index-row__name' }));
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([1, 1, 1, 1, 0, 0, 0, 0]));

    // Adding a second tract merges its ROIs without erasing CST_L's ROIs.
    await userEvent.click(await screen.findByText('CST_R', { selector: '.index-row__name' }));
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([1, 1, 1, 1, 2, 2, 2, 2]));

    await subTab('Loaded');
    const cstlRow = rowOf('CST_L')!;
    const modeBtn = within(cstlRow).getByRole('button');
    nv.refreshDrawing.mockClear();

    // Cycle CST_L: solid -> ghost (ROIs remain visible) -> hidden (CST_L ROIs hide, CST_R ROIs stay visible).
    await userEvent.click(modeBtn);
    await userEvent.click(modeBtn);
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([0, 0, 0, 0, 2, 2, 2, 2]));
    expect(nv.refreshDrawing).toHaveBeenCalled();

    // Unhiding CST_L restores its ROIs immediately.
    nv.refreshDrawing.mockClear();
    await userEvent.click(modeBtn);
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([1, 1, 1, 1, 2, 2, 2, 2]));
    expect(nv.refreshDrawing).toHaveBeenCalled();

    // Deleting CST_L removes its mesh and clears its ROIs both on backend and in viewer bitmap.
    await userEvent.click(cstlRow);
    await userEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    const confirmDeleteBtn = await waitFor(() => {
      const btn = document.querySelector('.tract-delete-action') as HTMLElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    await userEvent.click(confirmDeleteBtn);
    await waitFor(() =>
      expect(deleteSpy.mock.calls.some(c =>
        String(c[0]).includes('/delete-tract') && (c[1] as any)?.params?.tract_path === TCK
      )).toBe(true)
    );
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([0, 0, 0, 0, 2, 2, 2, 2]));
    await waitFor(() => expect(rowOf('CST_L')).toBeNull());

    // Creating a virtual ROI group also supports hiding its ROIs and deleting on backend on removal.
    const createBtn = document.querySelector('.index-panel .resection-plan-add-row') as HTMLElement;
    await userEvent.click(createBtn);
    await waitFor(() => expect(rowOf('Untitled_1')).not.toBeNull());
    await screen.findByDisplayValue('ROI_3');
    nv.drawBitmap![0] = 3;
    fireEvent.mouseUp(nv.canvas);

    const groupRow = rowOf('Untitled_1')!;
    const groupModeBtn = within(groupRow).getByRole('button');
    await userEvent.click(groupModeBtn);
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([0, 0, 0, 0, 2, 2, 2, 2]));
    await userEvent.click(groupModeBtn);
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([3, 0, 0, 0, 2, 2, 2, 2]));

    await userEvent.click(await screen.findByRole('button', { name: /Remove group/i }));
    await waitFor(() =>
      expect(deleteSpy.mock.calls.some(c =>
        String(c[0]).includes('/delete-tract') && (c[1] as any)?.params?.tract_path === 'generated/roi_groups/Untitled_1'
      )).toBe(true)
    );
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([0, 0, 0, 0, 2, 2, 2, 2]));
  });

  it('warns before overwriting a same-name tract and hides parent when saving under a new name', async () => {
    const editedPath = 'processed/tracts/tck/CST_L_trimmed.tck';
    let currentTracts = [{ name: 'CST_L.tck', path: TCK }, { name: 'CST_R.tck', path: TCK2 }];
    const roiTree = {
      ...tree,
      children: [
        ...tree.children,
        {
          name: 'processed', path: 'processed', type: 'dir',
          children: [{
            name: 'segmentations', path: 'processed/segmentations', type: 'dir',
            children: [{
              name: 'roi', path: 'processed/segmentations/roi', type: 'dir',
              children: [{
                name: 'CST_L', path: 'processed/segmentations/roi/CST_L', type: 'dir',
                children: [{ name: 'ROI_1.nii.gz', path: 'processed/segmentations/roi/CST_L/ROI_1.nii.gz', type: 'file' }],
              }],
            }],
          }],
        },
      ],
    };
    getOverrides['/nifti-tree'] = () => ({ data: roiTree });
    getOverrides['/tract-files'] = () => ({ data: { tracts: currentTracts } });
    NVMeshMock.loadFromUrl.mockImplementation(async (opts: Record<string, any> = {}) => {
      const m = new NVMeshMock(opts) as any;
      m.id = opts.path || opts.url;
      m.pts = new Float32Array(18).map((_, i) => i);
      m.offsetPt0 = Uint32Array.from([0, 3, 6]);
      m.unloadMesh = vi.fn();
      return m;
    });
    const postMock = postSpy as unknown as ReturnType<typeof vi.fn>;
    const basePostImpl = postMock.getMockImplementation()!;
    postMock.mockImplementation(async (url: string, body: any) => {
      if (url.endsWith('/save-tract')) {
        const fd = body as FormData;
        const overwritePath = fd.get('overwrite_path');
        const uploaded = fd.get('file') as File | null;
        const fname = uploaded?.name || 'CST_L.tck';
        if (overwritePath) {
          return { data: { status: 'ok', path: String(overwritePath), filename: String(overwritePath).split('/').pop() } };
        }
        const outPath = `processed/tracts/tck/${fname}`;
        currentTracts = [...currentTracts, { name: fname, path: outPath }];
        return { data: { status: 'ok', path: outPath, filename: fname } };
      }
      return basePostImpl(url, body);
    });

    renderRecap();
    await loadedT1();
    const nv = lastNiivueInstance()!;
    nv.loadDrawing.mockImplementation(async (img: any) => {
      nv.drawBitmap = new Uint8Array(8);
      if (img?.url?.includes('CST_L')) nv.drawBitmap.fill(1, 0, 4);
    });

    // Load CST_L (with ROI) and CST_R so we have a parent tract selected
    await userEvent.click(rail(/Tracts/));
    await subTab('Available');
    await userEvent.click(await screen.findByText('CST_L', { selector: '.index-row__name' }));
    await waitFor(() => expect(nv.meshes.some(m => String(m.name).includes('CST_L'))).toBe(true));

    // Enter tract edit mode & open Save Tract dialog
    const editBtn = screen.getByRole('button', { name: /Tract edit mode/i });
    await userEvent.click(editBtn);
    const openSaveBtn = await screen.findByTitle('Export edited tractogram (.tck)');
    await userEvent.click(openSaveBtn);

    // Pre-filled with parent name -> immediate overwrite warning and no POST on first Save click
    const input = await screen.findByPlaceholderText('Enter tract name');
    expect((input as HTMLInputElement).value).toBe('CST_L');
    await screen.findByTestId('save-tract-overwrite-warning');

    const saveCallsBefore = () => postMock.mock.calls.filter(c => String(c[0]).endsWith('/save-tract'));
    await userEvent.click(screen.getByTestId('save-tract-submit'));
    expect(saveCallsBefore()).toHaveLength(0);
    expect(await screen.findByTestId('save-tract-submit')).toHaveTextContent('Overwrite');

    // Confirming overwrite sends overwrite_path and immediately reloads CST_L
    const loadsBeforeOverwrite = fetchedUrls().filter(u => u.includes(TCK)).length;
    await userEvent.click(screen.getByTestId('save-tract-submit'));
    await waitFor(() => expect(saveCallsBefore()).toHaveLength(1));
    expect((saveCallsBefore()[0][1] as FormData).get('overwrite_path')).toBe(TCK);
    await waitFor(() => expect(fetchedUrls().filter(u => u.includes(TCK)).length).toBeGreaterThan(loadsBeforeOverwrite));

    // Re-enter edit mode and save under a NEW name containing spaces (spaces converted to underscores)
    await userEvent.click(editBtn);
    await userEvent.click(await screen.findByTitle('Export edited tractogram (.tck)'));
    const input2 = await screen.findByPlaceholderText('Enter tract name');
    await userEvent.clear(input2);
    await userEvent.type(input2, 'CST L trimmed');
    expect((input2 as HTMLInputElement).value).toBe('CST_L_trimmed');
    expect(screen.queryByTestId('save-tract-overwrite-warning')).toBeNull();

    await userEvent.click(screen.getByTestId('save-tract-submit'));
    await waitFor(() => expect(saveCallsBefore()).toHaveLength(2));
    expect((saveCallsBefore()[1][1] as FormData).get('overwrite_path')).toBeNull();

    // Parent tract is hidden (mesh removed + ROI hidden) and new tract is immediately shown & loaded
    await waitFor(() => expect(fetchedUrls().some(u => u.includes(editedPath))).toBe(true));
    await waitFor(() => expect(nv.meshes.some(m => String(m.name).includes('CST_L_trimmed'))).toBe(true));
    await waitFor(() => expect(nv.meshes.some(m => m.name === 'CST_L.tck')).toBe(false));
    await waitFor(() => expect(Array.from(nv.drawBitmap ?? [])).toEqual([0, 0, 0, 0, 0, 0, 0, 0]));
    await subTab('Loaded');
    expect(rowOf('CST_L_trimmed')).not.toBeNull();
  });
});
