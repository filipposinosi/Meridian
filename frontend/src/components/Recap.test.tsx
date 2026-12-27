import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Recap from './Recap';

const addRun = vi.fn();
const addNotification = vi.fn();
const settings: any = { modules: { lesionDistanceThresholdMm: 10 }, user_preferences: {} };

vi.mock('./RunContext', () => ({ useRuns: () => ({ addRun }) }));
vi.mock('./Notifications', () => ({ useNotifications: () => ({ addNotification }) }));
vi.mock('../contexts/SettingsContext', () => ({ useSettings: () => ({ settings }) }));
vi.mock('./ConnectivityBox', () => ({ default: ({ subject }: { subject: string }) => <div>{`connectivity-box ${subject}`}</div> }));

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;
const put = vi.spyOn(axios, 'put') as any;

const subjects = [{ id: 'sub-001', has_preprocessed: true, pending_tractograms: 0 }];

interface Routes {
  clinical?: any;
  lesion?: any;
  tracts?: any;
  distances?: Record<string, any>;
}
function route(r: Routes) {
  get.mockImplementation(async (url: string, cfg: any) => {
    if (url.endsWith('/clinical')) {
      if (r.clinical instanceof Error) throw r.clinical;
      return { data: { clinical: r.clinical ?? {} } };
    }
    if (url.endsWith('/lesion-volume')) return { data: r.lesion ?? { found: false, volume_cm3: null } };
    if (url.endsWith('/tract-files')) {
      if (r.tracts instanceof Error) throw r.tracts;
      return { data: { tracts: r.tracts ?? [] } };
    }
    if (url.endsWith('/tract-lesion-distance')) {
      const d = r.distances?.[cfg.params.tract];
      if (d instanceof Error) throw d;
      return { data: d };
    }
    throw new Error(`unexpected ${url}`);
  });
}

const renderRecap = (over: Partial<React.ComponentProps<typeof Recap>> = {}) => {
  const props = { subjectId: 'sub-001', subjects, onBack: vi.fn(), onOpenViewer: vi.fn(), ...over };
  render(<Recap {...props} />);
  return props;
};

describe('Recap', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    put.mockReset();
    addRun.mockClear();
    addNotification.mockClear();
    settings.user_preferences = {};
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  it('shows unknown-subject state with a back button', async () => {
    route({});
    const p = renderRecap({ subjectId: 'ghost' });
    expect(screen.getByText(/Unknown Subject/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button'));
    expect(p.onBack).toHaveBeenCalledOnce();
  });

  it('shows no-lesion message and the connectivity box for a subject without lesion', async () => {
    route({});
    renderRecap();
    expect(await screen.findByText(/No segmented lesion mask/)).toBeInTheDocument();
    expect(screen.getByText(/connectivity-box sub-001/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('sub-001');
  });

  it('lists tracts sorted by distance with severity, volume and risk summary', async () => {
    route({
      lesion: { found: true, volume_cm3: 12.345 },
      tracts: [
        { name: 'AF_L.tck', path: '/p/AF_L.tck' },
        { name: 'CST_R.trk', path: '/p/CST_R.trk' },
        { name: 'IFOF.tck', path: '/p/IFOF.tck' },
      ],
      distances: {
        '/p/AF_L.tck': { min_distance_mm: 30, intersects: false },
        '/p/CST_R.trk': { distances: { tumorcore: { min_distance_mm: 4, intersects: false }, edema: { min_distance_mm: 2, intersects: true } } },
        '/p/IFOF.tck': { min_distance_mm: 8, intersects: false },
      },
    });
    renderRecap();
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').filter(r => r.className.includes('tract-row'));
    expect(rows.map(r => r.textContent)).toEqual([
      expect.stringMatching(/CST_R.*Intersects/),
      expect.stringMatching(/IFOF.*8\.0 mm/),
      expect.stringMatching(/AF_L.*30\.0 mm/),
    ]);
    expect(rows[0]).toHaveClass('lat-recap__tract-row--danger');
    expect(rows[1]).toHaveClass('lat-recap__tract-row--neutral');
    expect(screen.getByText(/12\.35 cm³ lesion/)).toBeInTheDocument();
    expect(screen.getAllByText(/2\/3 (tracts )?at risk/).length).toBeGreaterThan(0);
  });

  it('shows empty tracts message when none found and partial-failure count when some fail', async () => {
    route({ lesion: { found: true, volume_cm3: 1 }, tracts: [] });
    const { unmount } = render(<Recap subjectId="sub-001" subjects={subjects} onBack={() => {}} onOpenViewer={() => {}} />);
    expect(await screen.findByText(/No tract files found/)).toBeInTheDocument();
    unmount();

    route({
      lesion: { found: true, volume_cm3: 1 },
      tracts: [{ name: 'A.tck', path: '/a' }, { name: 'B.tck', path: '/b' }],
      distances: { '/a': { min_distance_mm: 5, intersects: false }, '/b': new Error('fail') },
    });
    renderRecap();
    expect(await screen.findByText(/Distance could not be measured for 1 tract\./)).toBeInTheDocument();
    expect(screen.getAllByRole('row').some(r => /^A/.test(r.textContent || ''))).toBe(true);
  });

  it('shows error state for tract-file failure and retries', async () => {
    route({ lesion: { found: true, volume_cm3: 1 }, tracts: new Error('tract boom') });
    renderRecap();
    expect(await screen.findByText(/Tract distances could not be loaded/)).toBeInTheDocument();
    route({ lesion: { found: true, volume_cm3: 1 }, tracts: [{ name: 'A.tck', path: '/a' }], distances: { '/a': { min_distance_mm: 5, intersects: false } } });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('table')).toBeInTheDocument());
  });

  it('shows a load error alert when clinical load fails', async () => {
    route({ clinical: new Error('clin boom') });
    renderRecap();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Some subject data could not be loaded/);
  });

  it('displays existing clinical data and edits + saves it via PUT', async () => {
    route({ clinical: { indication: 'Glioma', age: '45' } });
    put.mockResolvedValue({ data: { clinical: { indication: 'Glioma', age: '46' } } });
    renderRecap();
    expect(await screen.findByText(/^Glioma$/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const age = screen.getAllByRole('textbox')[1];
    expect(age).toHaveValue('45');
    await userEvent.clear(age);
    await userEvent.type(age, '46');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(put.mock.calls[0][0]).toBe('/api/subjects/sub-001/clinical');
    expect(put.mock.calls[0][1]).toEqual({ clinical: { indication: 'Glioma', age: '46' } });
    expect(await screen.findByText(/^46$/)).toBeInTheDocument();
  });

  it('keeps the form open and notifies when saving fails', async () => {
    route({});
    put.mockRejectedValue(new Error('save boom'));
    renderRecap();
    await userEvent.click(await screen.findByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith(expect.stringMatching(/Could not save clinical data/), 'error'));
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('back-to-viewer button calls onOpenViewer', async () => {
    route({});
    const p = renderRecap();
    await userEvent.click(screen.getByRole('button', { name: /Back to viewer/ }));
    expect(p.onOpenViewer).toHaveBeenCalledOnce();
  });
});
