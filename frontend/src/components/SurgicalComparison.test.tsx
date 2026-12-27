import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import SurgicalComparison from './SurgicalComparison';

const get = vi.spyOn(axios, 'get') as any;

const plans = [{ name: 'plan-1', maskPath: '/m1', historyPath: '/h1', volumePath: '/v1' }];
const lesions = [{ name: 'lesion.nii.gz', path: '/anat/lesion.nii.gz' }];
const atlases = [{ atlas_id: 'schaefer100', methods: [{ name: 'count', networks_7: [], networks_17: [] }] }];

let state: { plans: any; atlases: any; impact: any; baseline: any; post: any };
function route() {
  get.mockImplementation(async (url: string, cfg?: any) => {
    if (url.endsWith('/resection-plans')) { if (state.plans instanceof Error) throw state.plans; return { data: state.plans }; }
    if (url.endsWith('/connectivity/atlases')) { if (state.atlases instanceof Error) throw state.atlases; return { data: { atlases: state.atlases } }; }
    if (url.endsWith('/tract-impact') || url.endsWith('/mask-tract-impact')) { if (state.impact instanceof Error) throw state.impact; return { data: { tracts: state.impact } }; }
    if (url.endsWith('/connectivity/matrix/from-tractogram')) return { data: state.baseline };
    if (url.endsWith('/connectivity/matrix') || url.endsWith('/mask-connectivity/matrix')) { if (state.post instanceof Error) throw state.post; return { data: state.post }; }
    throw new Error(`unexpected ${url} ${JSON.stringify(cfg)}`);
  });
}

const slot = (s: 'A' | 'B') => screen.getByRole('combobox', { name: `Comparison slot ${s}` });

describe('SurgicalComparison', () => {
  beforeEach(() => {
    get.mockReset();
    state = {
      plans,
      atlases,
      impact: [
        { name: 'CST_L', original_count: 1000, resected_count: 250, pct_removed: 25 },
        { name: 'AF_L', original_count: 400, resected_count: 360, pct_removed: 90 },
        { name: 'UF_L', original_count: 100, resected_count: 0, pct_removed: 0 },
      ],
      baseline: { matrix: [[0, 4], [4, 0]], labels: ['A', 'B'] },
      post: { matrix: [[0, 1], [1, 0]], labels: ['A', 'B'] },
    };
    route();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('shows empty state when there are no plans or lesion masks', async () => {
    state.plans = [];
    render(<SurgicalComparison subject="sub-001" />);
    expect(await screen.findByText(/No resection plans or lesion masks found/)).toBeInTheDocument();
  });

  it('shows load failure with retry that reloads', async () => {
    state.plans = new Error('boom');
    render(<SurgicalComparison subject="sub-001" />);
    expect(await screen.findByText(/Could not load plans and atlases/)).toBeInTheDocument();
    state.plans = plans;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: /slot A/ })).toBeInTheDocument();
  });

  it('shows both slots with a select prompt and lists plans and lesion masks', async () => {
    render(<SurgicalComparison subject="sub-001" lesionMasks={lesions} />);
    expect(await screen.findAllByText(/Select a resection plan or lesion mask/)).toHaveLength(2);
    const opts = within(slot('A')).getAllByRole('option').map(o => o.textContent);
    expect(opts).toEqual(['Select…', 'plan-1', 'lesion.nii.gz']);
    expect(await screen.findByRole('button', { name: 'schaefer100' })).toBeInTheDocument();
  });

  it('works with lesion masks only (no plans)', async () => {
    state.plans = [];
    render(<SurgicalComparison subject="sub-001" lesionMasks={lesions} />);
    const a = await screen.findByRole('combobox', { name: /slot A/ });
    expect(within(a).getByText('No resection plans yet')).toBeInTheDocument();
  });

  it('selecting a plan loads affected tracts (sorted, zero-removal hidden) and the delta heatmap', async () => {
    render(<SurgicalComparison subject="sub-001" lesionMasks={lesions} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot A/ }), 'plan:plan-1');
    expect(await screen.findByText('Tracts resected')).toBeInTheDocument();
    const rows = await waitFor(() => {
      const r = document.querySelectorAll('.sc-tract-row');
      expect(r.length).toBe(2);
      return Array.from(r);
    });
    expect(rows[0]).toHaveTextContent(/AF_L.*90\.0%.*360\/400/);
    expect(rows[1]).toHaveTextContent(/CST_L.*25\.0%.*250\/1,000/);
    expect(screen.queryByText(/^UF_L$/)).not.toBeInTheDocument();
    expect(screen.getByText(/2 bundles affected/)).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: /Disconnection heatmap/ })).toBeInTheDocument();
    expect(screen.getByText(/2 × 2 · max loss 3/)).toBeInTheDocument();

    const impactCall = get.mock.calls.find((c: any[]) => c[0].endsWith('/tract-impact'));
    expect(impactCall[0]).toBe('/api/subjects/sub-001/resection-plans/plan-1/tract-impact');
    const postCall = get.mock.calls.find((c: any[]) => c[0].endsWith('/resection-plans/plan-1/connectivity/matrix'));
    expect(postCall[1].params).toEqual({ atlas: 'schaefer100', method: 'count' });
  });

  it('selecting a lesion mask uses mask endpoints and shows the lesion badge and heading', async () => {
    render(<SurgicalComparison subject="sub-001" lesionMasks={lesions} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot B/ }), 'lesion:/anat/lesion.nii.gz');
    expect(await screen.findByText('Tracts intersecting lesion')).toBeInTheDocument();
    expect(screen.getByText(/^lesion$/, { selector: '.sc-lesion-badge' })).toBeInTheDocument();
    await waitFor(() => {
      const c = get.mock.calls.find((x: any[]) => x[0].endsWith('/mask-tract-impact'));
      expect(c[1].params).toEqual({ mask_path: '/anat/lesion.nii.gz' });
    });
    await waitFor(() => {
      const c = get.mock.calls.find((x: any[]) => x[0].endsWith('/mask-connectivity/matrix'));
      expect(c[1].params).toMatchObject({ mask_path: '/anat/lesion.nii.gz', atlas: 'schaefer100', method: 'count' });
    });
  });

  it('shows "no streamlines" message when nothing is removed', async () => {
    state.impact = [{ name: 'UF_L', original_count: 100, resected_count: 0, pct_removed: 0 }];
    render(<SurgicalComparison subject="sub-001" />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot A/ }), 'plan:plan-1');
    expect(await screen.findByText(/No streamlines removed by this plan/)).toBeInTheDocument();
  });

  it('shows impact error with retry', async () => {
    state.impact = Object.assign(new Error('x'), { response: { data: { detail: 'impact exploded' } } });
    render(<SurgicalComparison subject="sub-001" />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot A/ }), 'plan:plan-1');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/impact exploded/);
    state.impact = [{ name: 'AF_L', original_count: 10, resected_count: 5, pct_removed: 50 }];
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/^AF_L$/)).toBeInTheDocument();
  });

  it('shows the delta error when the post matrix fails', async () => {
    state.post = Object.assign(new Error('x'), { response: { data: { detail: 'no matrix for plan' } } });
    render(<SurgicalComparison subject="sub-001" />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot A/ }), 'plan:plan-1');
    expect(await screen.findByText(/no matrix for plan/)).toBeInTheDocument();
  });

  it('changing hemisphere refetches matrices with the hemisphere param', async () => {
    render(<SurgicalComparison subject="sub-001" />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: /slot A/ }), 'plan:plan-1');
    await screen.findByRole('img', { name: /Disconnection heatmap/ });
    await userEvent.click(screen.getByRole('button', { name: 'Right' }));
    await waitFor(() => {
      const calls = get.mock.calls.filter((c: any[]) => c[0].endsWith('/from-tractogram'));
      expect(calls.pop()[1].params).toEqual({ atlas: 'schaefer100', method: 'count', hemisphere: 'right' });
    });
  });

  it('deselecting a slot returns it to the prompt', async () => {
    render(<SurgicalComparison subject="sub-001" />);
    const a = await screen.findByRole('combobox', { name: /slot A/ });
    await userEvent.selectOptions(a, 'plan:plan-1');
    await screen.findByText('Tracts resected');
    await userEvent.selectOptions(a, '');
    expect(await screen.findAllByText(/Select a resection plan or lesion mask/)).toHaveLength(2);
  });
});
