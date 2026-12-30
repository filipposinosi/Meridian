import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import ConnectivityBox, { ConnectivityHeatmap, drawMatrixCells, formatNumber, MeasureInfoButton } from './ConnectivityBox';

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

const atlases = [
  {
    atlas_id: 'schaefer100',
    labels: {},
    methods: [{ name: 'count', networks_7: ['Vis', 'Default'], networks_17: [] }],
  },
  { atlas_id: 'aal', labels: {}, methods: [{ name: 'microstructure', networks_7: [], networks_17: [] }] },
];
const matrix = { atlas: 'schaefer100', method: 'count', network_type: null, network_name: null, hemisphere: null, shape: [2, 2], labels: ['A', 'B'], matrix: [[0, 5], [5, 0]] };
const measures = {
  atlas: 'schaefer100', method: 'count', length_method: null, network_type: null, network_name: null, hemisphere: null,
  descriptive: { nodes: 100, edges: 450, density: 0.45, mean_strength: 12.5, max_strength: 99, min_strength: 1, total_streamlines: 123456 },
  measures: { modularity: 0.4321, clustering: [1, 3], weird_thing: 'abc' },
};

let scalars: any;
let failMatrix: boolean;
function route() {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/connectivity/atlases')) return { data: { atlases } };
    if (url.endsWith('/microstructure-scalars')) return { data: scalars };
    if (url.endsWith('/connectivity/matrix')) {
      if (failMatrix) throw Object.assign(new Error('x'), { response: { data: { detail: 'matrix exploded' } } });
      return { data: matrix };
    }
    if (url.endsWith('/connectivity/measures')) return { data: measures };
    throw new Error(`unexpected ${url}`);
  });
}

describe('ConnectivityBox', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    scalars = { scalars: [{ name: 'fa', label: 'FA', exists: true }, { name: 'md', label: 'MD', exists: false }], tensor_exists: true, can_compute: true };
    failMatrix = false;
    route();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('shows the error message when atlases fail to load', async () => {
    get.mockImplementation(async () => { throw Object.assign(new Error('x'), { response: { data: { detail: 'backend down' } } }); });
    render(<ConnectivityBox subject="sub-001" />);
    expect(await screen.findByText(/backend down/)).toBeInTheDocument();
  });

  it('shows empty state when there are no atlases', async () => {
    get.mockImplementation(async () => ({ data: { atlases: [] } }));
    render(<ConnectivityBox subject="sub-001" />);
    expect(await screen.findByText(/No connectivity matrices found/)).toBeInTheDocument();
  });

  it('loads atlases, matrix and graph metrics with formatted values', async () => {
    render(<ConnectivityBox subject="sub-001" />);
    expect(screen.getByText(/Loading atlases/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'schaefer100' })).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: /Connectivity matrix heatmap/ })).toBeInTheDocument();
    expect(await screen.findByText(/^123,456$/)).toBeInTheDocument(); // total streamlines
    expect(screen.getByText(/^0\.45$/)).toBeInTheDocument(); // density
    expect(screen.getByText(/^0\.432$/)).toBeInTheDocument(); // modularity
    expect(screen.getByText(/mean · n=2/)).toBeInTheDocument(); // clustering array summary
    expect(screen.getByText(/"abc"/)).toBeInTheDocument(); // non-numeric JSON fallback
    expect(screen.getByText('Total streamlines')).toBeInTheDocument();

    const matrixCall = get.mock.calls.find((c: any[]) => c[0].endsWith('/connectivity/matrix'));
    expect(matrixCall[0]).toBe('/api/subjects/sub-001/connectivity/matrix');
    expect(matrixCall[1].params).toEqual({ atlas: 'schaefer100', method: 'count' });
  });

  it('refetches with hemisphere and network scope params', async () => {
    render(<ConnectivityBox subject="sub-001" />);
    await screen.findByRole('img', { name: /heatmap/ });
    await userEvent.click(screen.getByRole('button', { name: 'Left' }));
    await waitFor(() => {
      const last = get.mock.calls.filter((c: any[]) => c[0].endsWith('/connectivity/matrix')).pop();
      expect(last[1].params).toEqual({ atlas: 'schaefer100', method: 'count', hemisphere: 'left' });
    });
    expect(screen.getByRole('button', { name: "Yeo's 17 networks" })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: "Yeo's 7 networks" }));
    await waitFor(() => {
      const last = get.mock.calls.filter((c: any[]) => c[0].endsWith('/connectivity/measures')).pop();
      expect(last[1].params).toEqual({ atlas: 'schaefer100', method: 'count', hemisphere: 'left', network_type: '7networks', network_name: 'Vis' });
    });
    expect(screen.getByRole('button', { name: 'Default' })).toBeInTheDocument();
  });

  it('shows matrix error with retry that refetches', async () => {
    failMatrix = true;
    render(<ConnectivityBox subject="sub-001" />);
    expect(await screen.findByText(/matrix exploded/)).toBeInTheDocument();
    failMatrix = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('img', { name: /heatmap/ })).toBeInTheDocument();
    expect(screen.queryByText(/matrix exploded/)).not.toBeInTheDocument();
  });

  it('microstructure: disables missing scalars and creates them on demand', async () => {
    render(<ConnectivityBox subject="sub-001" />);
    await userEvent.click(await screen.findByRole('button', { name: 'aal' }));
    const md = await screen.findByRole('button', { name: 'MD' });
    expect(md).toBeDisabled();
    expect(screen.getByRole('button', { name: 'FA' })).toBeEnabled();
    post.mockResolvedValue({ data: {} });
    scalars = { ...scalars, scalars: [{ name: 'fa', label: 'FA', exists: true }, { name: 'md', label: 'MD', exists: true }] };
    await userEvent.click(screen.getByRole('button', { name: /create/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/subjects/sub-001/connectivity/microstructure-scalars/create'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'MD' })).toBeEnabled());
  });

  it('shows an alert when creating scalars fails', async () => {
    render(<ConnectivityBox subject="sub-001" />);
    await userEvent.click(await screen.findByRole('button', { name: 'aal' }));
    post.mockRejectedValue(new Error('no'));
    await userEvent.click(await screen.findByRole('button', { name: /create/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not compute the scalars/);
  });

  it('shows measures error text', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/connectivity/atlases')) return { data: { atlases } };
      if (url.endsWith('/connectivity/matrix')) return { data: matrix };
      throw new Error('measures broke');
    });
    render(<ConnectivityBox subject="sub-001" />);
    expect(await screen.findByText(/measures broke/)).toBeInTheDocument();
  });
});

describe('formatNumber', () => {
  it('formats zero, integers, decimals, tiny/huge and non-numbers', () => {
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(1234)).toBe('1,234');
    expect(formatNumber(0.45)).toBe('0.45');
    expect(formatNumber(0.00001)).toBe('1.00e-5');
    expect(formatNumber(12345.5)).toBe('1.23e+4');
    expect(formatNumber('x')).toBe('x');
    expect(formatNumber(Infinity)).toBe('Infinity');
  });
});

describe('ConnectivityHeatmap', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  it('shows summary line, then hover detail with labels via keyboard navigation', () => {
    render(<ConnectivityHeatmap matrix={[[0, 5], [5, 1]]} labels={['A', 'B']} />);
    expect(screen.getAllByText(/2 × 2/)[0]).toBeInTheDocument();
    const cvs = screen.getByRole('img', { name: /heatmap/ });
    fireEvent.focus(cvs);
    expect(screen.getByText('= 0', { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(cvs, { key: 'ArrowRight' });
    fireEvent.keyDown(cvs, { key: 'ArrowDown' });
    const live = cvs.parentElement!.parentElement!.querySelector('[aria-live]')!;
    expect(live).toHaveTextContent('B ↔ B = 1');
    fireEvent.blur(cvs);
    expect(live).toHaveTextContent(/2 × 2/);
  });

  it('falls back to #index labels when labels are missing', () => {
    render(<ConnectivityHeatmap matrix={[[1, 2], [3, 4]]} labels={[]} />);
    const cvs = screen.getByRole('img');
    fireEvent.focus(cvs);
    expect(cvs.parentElement!.parentElement!.querySelector('[aria-live]')).toHaveTextContent('#1 ↔ #1 = 1');
  });
});

describe('MeasureInfoButton', () => {
  it('renders nothing for unknown measures', () => {
    const { container } = render(<MeasureInfoButton measureKey="not_a_measure" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('toggles a popover with the measure description (aliases resolve)', async () => {
    render(<MeasureInfoButton measureKey="clustering" />);
    const btn = screen.getByRole('button', { name: /About Clustering coefficient/ });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText(/Average probability that a node's neighbors/)).toBeInTheDocument();
  });
});

describe('drawMatrixCells', () => {
  it('leaves no backdrop lines on a dense matrix', () => {
    const covered = new Set<number>();
    const ctx: any = { fillRect: (x: number, y: number, w: number) => { if (y === 0) for (let k = x; k < x + w; k++) covered.add(k); } };
    const cvs = document.createElement('canvas');
    vi.spyOn(cvs, 'getContext').mockReturnValue(ctx);
    drawMatrixCells(cvs, 156, 320, () => 'red');
    expect(covered.size).toBe(cvs.width);
  });
});
