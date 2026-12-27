import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import CrossSubjectTractometry from './CrossSubjectTractometry';

const addNotification = vi.fn();
vi.mock('./Notifications', () => ({ useNotifications: () => ({ addNotification }) }));
vi.mock('./charts/GroupTractometryChart', () => ({
  GroupTractometryChart: ({ result }: any) => <div data-testid="chart">{result.metric}:{result.n_subjects}</div>,
}));

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

const subjects: any[] = [{ id: 'sub-1' }, { id: 'sub-2' }];
const file = (name: string, base: string) => ({ name, path: `${base}/processed/tracts/${name}`, type: 'file' });
const tree = (names: string[]) => ({ name: 'root', path: 'root', type: 'dir', children: [{ name: 'tracts', path: 'x', type: 'dir', children: names.map((n) => file(n, '/data')) }] });
let trees: Record<string, any>;
let result: any;

const resultFor = (over: any = {}) => ({
  tract_name: 'AF_left', metric: 'fa', n_points: 3, n_subjects: 1,
  subjects: [{ subject_id: 'sub-1', tract: 'p', tract_basename: 'AF_left', n_streamlines: 1234, mean: [], std: [],
    lesion_distance: { distances: { edema: { min_distance_mm: 4.26, mean_lesion_voxel_distance_mm: 5, lesion_mask: 'm', intersects: true } } } }],
  skipped: [{ subject_id: 'sub-2', reason: 'no fa map', status: 404 }],
  group_mean: [], group_std: [], group_sem: [], average_lesion_distance_mm: 4.26, lesion_distance_subjects: 1, x: [], ...over,
});

describe('CrossSubjectTractometry', () => {
  beforeEach(() => {
    vi.clearAllMocks(); get.mockReset(); post.mockReset();
    trees = {
      'sub-1': tree(['AF_left.tck', 'CST_left.tck', 'notes.txt']),
      'sub-2': tree(['AF_left.tck']),
    };
    result = resultFor();
    get.mockImplementation(async (url: string) => {
      const m = url.match(/subjects\/([^/]+)\/nifti-tree/);
      if (m && trees[m[1]]) return { data: trees[m[1]] };
      throw new Error('404');
    });
    post.mockImplementation(async () => ({ data: result }));
  });

  it('shows scanning state then grouped tracts sorted by presence count', async () => {
    render(<CrossSubjectTractometry subjects={subjects} />);
    expect(screen.getByText(/Scanning tracts/)).toBeInTheDocument();
    const rows = await screen.findAllByRole('button', { name: /_left/ });
    expect(rows.map((r) => r.querySelector('.xtract__row-name')!.textContent)).toEqual(['AF_left', 'CST_left']);
    expect(rows[0].querySelector('.xtract__row-badge')!.textContent).toBe('2');
  });

  it('shows empty state when no tracts exist (including failed tree requests)', async () => {
    trees = {};
    render(<CrossSubjectTractometry subjects={subjects} />);
    expect(await screen.findByText(/No processed tracts found/)).toBeInTheDocument();
  });

  it('search filters tract groups, with empty message', async () => {
    render(<CrossSubjectTractometry subjects={subjects} />);
    await screen.findByText('CST_left');
    const input = screen.getByPlaceholderText('Search tract name (e.g. AF_left)');
    await userEvent.type(input, 'cst');
    expect(screen.queryByText('AF_left')).toBeNull();
    await userEvent.clear(input);
    await userEvent.type(input, 'zzz');
    expect(screen.getByText('No matching tract groups.')).toBeInTheDocument();
  });

  it('selecting a tract and computing posts the cross-subject request and renders results', async () => {
    render(<CrossSubjectTractometry subjects={subjects} />);
    await userEvent.click(await screen.findByText('AF_left'));
    expect(await screen.findByText('Present in 2 / 2 subjects')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: /Compute tractometry/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toMatch(/\/tractometry\/cross-subject$/);
    expect(post.mock.calls[0][1]).toMatchObject({
      tract_name: 'AF_left', metric: 'fa', subjects: ['sub-1', 'sub-2'], n_points: 100, compute_lesion_distance: true,
    });
    expect(post.mock.calls[0][1].paths).toHaveLength(2);
    expect(await screen.findByTestId('chart')).toHaveTextContent('fa:1');
    expect(screen.getByText('1,234')).toBeInTheDocument();
    expect(screen.getByText('4.3 mm · hit')).toBeInTheDocument();
    expect(screen.getByText(/no fa map/)).toBeInTheDocument();
    expect(addNotification).toHaveBeenCalledWith(expect.stringContaining('Group tractometry: 1 subject · FA'), 'success');
  });

  it('switching metric re-runs with the new metric', async () => {
    render(<CrossSubjectTractometry subjects={subjects} />);
    await userEvent.click(await screen.findByText('AF_left'));
    await userEvent.click(await screen.findByRole('button', { name: /Compute tractometry/ }));
    await screen.findByTestId('chart');
    await userEvent.click(screen.getByRole('button', { name: 'MD' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][1].metric).toBe('md');
  });

  it('warns when no subject processed', async () => {
    result = resultFor({ n_subjects: 0, subjects: [] });
    render(<CrossSubjectTractometry subjects={subjects} />);
    await userEvent.click(await screen.findByText('AF_left'));
    await userEvent.click(await screen.findByRole('button', { name: /Compute tractometry/ }));
    expect(await screen.findByText(/No subjects could be sampled for FA/)).toBeInTheDocument();
    expect(addNotification).toHaveBeenCalledWith(expect.stringContaining('No subjects could be processed'), 'warning');
  });

  it('notifies with backend detail on failure', async () => {
    post.mockRejectedValue({ response: { data: { detail: 'boom detail' } } });
    render(<CrossSubjectTractometry subjects={subjects} />);
    await userEvent.click(await screen.findByText('AF_left'));
    await userEvent.click(await screen.findByRole('button', { name: /Compute tractometry/ }));
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('boom detail', 'error'));
    expect(screen.queryByTestId('chart')).toBeNull();
  });

  it('clicking the selected tract again deselects it', async () => {
    render(<CrossSubjectTractometry subjects={subjects} />);
    const row = await screen.findByText('AF_left');
    await userEvent.click(row);
    await screen.findByRole('button', { name: /Compute tractometry/ });
    await waitFor(() => expect(screen.queryByText('Select a tract group')).toBeNull());
    await userEvent.click(screen.getAllByText('AF_left')[0]);
    expect(await screen.findByText('Select a tract group')).toBeInTheDocument();
  });
});
