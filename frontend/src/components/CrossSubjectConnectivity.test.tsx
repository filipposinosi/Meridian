import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import CrossSubjectConnectivity from './CrossSubjectConnectivity';

vi.mock('./ConnectivityBox', () => ({
  ConnectivityHeatmap: ({ labels }: any) => <div data-testid="heatmap">{labels.join(',')}</div>,
  formatNumber: (n: number) => String(n),
  MeasureInfoButton: () => null,
}));

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

const subjects: any[] = [{ id: 'sub-1' }, { id: 'sub-2' }];
let optionsResp: any;
let measures: any;
let optionsFail: boolean;

const stat = (mean: number) => ({ mean, std: 0.5, min: 0, max: 1, n: 2 });

describe('CrossSubjectConnectivity', () => {
  beforeEach(() => {
    get.mockReset(); post.mockReset();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    });
    optionsFail = false;
    optionsResp = {
      subjects_requested: ['sub-1', 'sub-2'],
      atlases: [
        { atlas_id: 'schaefer100', subjects: ['sub-1', 'sub-2'], subject_count: 2, methods: ['count', 'sift', 'microstructure'], networks_7: ['Vis', 'Default'], networks_17: [] },
        { atlas_id: 'aal', subjects: ['sub-1'], subject_count: 1, methods: ['volume'], networks_7: [], networks_17: [] },
      ],
      skipped: [],
    };
    measures = {
      atlas: 'schaefer100', method: 'count', length_method: null, network_type: null, network_name: null, hemisphere: null,
      n_subjects: 2, subjects_requested: ['sub-1', 'sub-2'], subjects: [],
      skipped: [{ subject_id: 'sub-2', reason: 'no matrix', status: 404 }],
      matrix: { shape: [2, 2], mean: [[0, 1], [1, 0]], std: [[0, 0], [0, 0]], labels: ['A', 'B'] },
      descriptive_summary: { nodes: stat(100), edges: stat(450) },
      measures_summary: { modularity: stat(0.42) },
    };
    get.mockImplementation(async () => {
      if (optionsFail) throw { response: { data: { detail: 'options exploded' } } };
      return { data: optionsResp };
    });
    post.mockImplementation(async () => ({ data: measures }));
  });

  it('shows empty message with no subjects', () => {
    render(<CrossSubjectConnectivity subjects={[]} />);
    expect(screen.getByText('Add subjects before running group connectivity analysis.')).toBeInTheDocument();
  });

  it('requests options for all subjects and renders atlas / matrix pills with defaults', async () => {
    render(<CrossSubjectConnectivity subjects={subjects} />);
    const atlasBtn = await screen.findByRole('button', { name: 'schaefer100' });
    expect(get.mock.calls[0][0]).toMatch(/\/connectivity\/cross-subject\/options$/);
    expect(get.mock.calls[0][1]).toEqual({ params: { subjects: 'sub-1,sub-2' } });
    await waitFor(() => expect(atlasBtn).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByRole('button', { name: 'count' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows loading while options are fetched', () => {
    get.mockReturnValue(new Promise(() => {}));
    render(<CrossSubjectConnectivity subjects={subjects} />);
    expect(screen.getByText('Loading atlases...')).toBeInTheDocument();
  });

  it('shows options error and keeps compute disabled', async () => {
    optionsFail = true;
    render(<CrossSubjectConnectivity subjects={subjects} />);
    expect(await screen.findByText('options exploded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Compute metrics/ })).toBeDisabled();
  });

  it('shows no-matrices message when no atlases', async () => {
    optionsResp = { ...optionsResp, atlases: [] };
    render(<CrossSubjectConnectivity subjects={subjects} />);
    expect(await screen.findByText(/No connectivity matrices found/)).toBeInTheDocument();
  });

  it('compute posts defaults and renders matrix, stats, measures and skipped list', async () => {
    render(<CrossSubjectConnectivity subjects={subjects} />);
    const compute = await screen.findByRole('button', { name: /Compute metrics/ });
    await waitFor(() => expect(compute).toBeEnabled());
    await userEvent.click(compute);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toMatch(/\/connectivity\/cross-subject\/measures$/);
    expect(post.mock.calls[0][1]).toEqual({ subjects: ['sub-1', 'sub-2'], atlas: 'schaefer100', method: 'count', avg_node_wise: true });
    expect(await screen.findByTestId('heatmap')).toHaveTextContent('A,B');
    expect(screen.getByText('modularity')).toBeInTheDocument();
    expect(screen.getByText('450')).toBeInTheDocument();
    expect(screen.getByText(/1 subject skipped/)).toBeInTheDocument();
    expect(screen.getByText(/no matrix/)).toBeInTheDocument();
    // results are never persisted
    expect(localStorage.length).toBe(0);
  });

  it('includes network, hemisphere and microstructure options in the payload', async () => {
    render(<CrossSubjectConnectivity subjects={subjects} />);
    const compute = await screen.findByRole('button', { name: /Compute metrics/ });
    await waitFor(() => expect(compute).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'microstructure' }));
    await userEvent.click(screen.getByRole('button', { name: "Yeo's 7 networks" }));
    await userEvent.click(await screen.findByRole('button', { name: 'Default' }));
    await userEvent.click(screen.getByRole('button', { name: 'Left' }));
    await userEvent.click(screen.getByRole('button', { name: 'MD' }));
    await userEvent.click(compute);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({
      method: 'microstructure', network_type: '7networks', network_name: 'Default', hemisphere: 'left', scalar: 'adc',
    });
    expect(post.mock.calls[0][1]).not.toHaveProperty('length_method');
  });

  it('sends the raw scalar key for other microstructure metrics and none for other methods', async () => {
    render(<CrossSubjectConnectivity subjects={subjects} />);
    const compute = await screen.findByRole('button', { name: /Compute metrics/ });
    await waitFor(() => expect(compute).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'microstructure' }));
    await userEvent.click(screen.getByRole('button', { name: 'RD' }));
    await userEvent.click(compute);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ method: 'microstructure', scalar: 'rd' });
    post.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'sift' }));
    await userEvent.click(compute);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).not.toHaveProperty('scalar');
  });

  it('17-network button disabled when atlas has none; switching atlas picks its first method', async () => {
    render(<CrossSubjectConnectivity subjects={subjects} />);
    await screen.findByRole('button', { name: 'schaefer100' });
    expect(screen.getByRole('button', { name: "Yeo's 17 networks" })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'aal' }));
    expect(screen.getByRole('button', { name: 'volume' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: "Yeo's 7 networks" })).toBeDisabled();
  });

  it('shows compute error from the backend', async () => {
    post.mockRejectedValue({ response: { data: { detail: 'compute exploded' } } });
    render(<CrossSubjectConnectivity subjects={subjects} />);
    const compute = await screen.findByRole('button', { name: /Compute metrics/ });
    await waitFor(() => expect(compute).toBeEnabled());
    await userEvent.click(compute);
    expect(await screen.findByText('compute exploded')).toBeInTheDocument();
    expect(screen.queryByTestId('heatmap')).toBeNull();
  });

  it('does not restore a previous result on remount and purges legacy xconn_ cache entries', async () => {
    localStorage.setItem('xconn_sub-1,sub-2_schaefer100_count_all_full_both', '{"matrix":{}}');
    localStorage.setItem('unrelated', 'keep');
    const first = render(<CrossSubjectConnectivity subjects={subjects} />);
    const compute = await screen.findByRole('button', { name: /Compute metrics/ });
    await waitFor(() => expect(compute).toBeEnabled());
    await userEvent.click(compute);
    await screen.findByTestId('heatmap');
    first.unmount();
    expect(localStorage.getItem('xconn_sub-1,sub-2_schaefer100_count_all_full_both')).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('keep');
    render(<CrossSubjectConnectivity subjects={subjects} />);
    await screen.findByRole('button', { name: /Compute metrics/ });
    expect(screen.queryByTestId('heatmap')).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
