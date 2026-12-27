import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dashboard from './Dashboard';

const ctx: any = { runs: {}, backendOnline: true };
vi.mock('./RunContext', () => ({ useRuns: () => ctx }));

const fetchMock = vi.fn();
const nowS = () => Date.now() / 1000;
const done = { modules: Object.fromEntries(['preprocessing', 'reconstruction', 'segmentBrainStructures', 'autotracking'].map((k) => [k, { status: 'completed' }])) };
const subjects: any[] = [
  { id: 'sub-a', has_preprocessed: true, pending_tractograms: 0, modified_at: 300, ...done },
  { id: 'sub-b', has_preprocessed: false, pending_tractograms: 0, modified_at: 200, modules: {} },
];
let history: any;
const json = (data: any) => ({ ok: true, status: 200, json: async () => data });

function setup(props: any = {}) {
  const p = { subjects, onNavigateToSubjects: vi.fn(), onSelect: vi.fn(), ...props };
  return { p, ...render(<Dashboard {...p} />) };
}

describe('Dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ctx.runs = {};
    ctx.backendOnline = true;
    history = {
      runs: [
        { run_id: 'h1', subject_id: 'sub-a', modules: ['preprocessing', 'reconstruction'], status: 'completed', started_at: nowS() - 200, finished_at: nowS() - 100, duration_s: 125 },
        { run_id: 'h2', subject_id: 'sub-b', modules: ['autotracking'], status: 'error', started_at: nowS() - 500, finished_at: nowS() - 400, duration_s: 5 },
        { run_id: 'h3', subject_id: 'sub-b', modules: ['x'], status: 'completed', started_at: 1, finished_at: 2, duration_s: 1 },
      ],
    };
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => json(history));
    vi.stubGlobal('fetch', fetchMock);
  });

  it('shows loading placeholders then history-derived stats', async () => {
    setup();
    expect(screen.getByRole('status')).toHaveTextContent('Loading activity');
    expect(await screen.findByText('preprocessing · reconstruction')).toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/runs\/history\?limit=200$/);
    // 2 runs in the last 7 days, 1 failed
    const cell = (label: string) => screen.getAllByText(label, { selector: '.lat-stat-cell__label' })[0].parentElement!.querySelector('.lat-stat-cell__value')!.textContent;
    expect(cell('Runs, last 7 days')).toBe('2');
    expect(cell('Failed, last 7 days')).toBe('1');
    expect(cell('Total subjects')).toBe('2');
    expect(cell('Preprocessed')).toBe('1');
    expect(cell('Unprocessed')).toBe('1');
    expect(screen.queryByText('Fully processed')).toBeNull();
    expect(screen.getByText('2m 05s')).toBeInTheDocument();
  });

  it('shows error with retry when the first load fails', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load run history.');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('autotracking')).toBeInTheDocument();
  });

  it('shows empty activity state', async () => {
    history = { runs: [] };
    setup();
    expect(await screen.findByText('No runs yet')).toBeInTheDocument();
  });

  it('live runs appear as Running rows ahead of history', async () => {
    ctx.runs = { live: { data: { run_id: 'live', subject_id: 'sub-b', status: 'running', elapsed: 42, module_progress: [{ name: 'recon' }] }, logs: [] } };
    setup();
    expect(await screen.findByText('recon')).toBeInTheDocument();
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0);
    expect(screen.getByText('42s')).toBeInTheDocument();
  });

  it('clicking an activity subject / recent subject selects it', async () => {
    const { p } = setup();
    await screen.findByText('autotracking');
    await userEvent.click(screen.getAllByRole('button', { name: 'sub-a' })[0]);
    expect(p.onSelect).toHaveBeenCalledWith('sub-a');
  });

  it('falls back to navigate when onSelect missing, and header/view-all buttons navigate', async () => {
    const { p } = setup({ onSelect: undefined });
    await screen.findByText('autotracking');
    await userEvent.click(screen.getAllByRole('button', { name: 'sub-b' })[0]);
    expect(p.onNavigateToSubjects).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: /View all/ }));
    expect(p.onNavigateToSubjects).toHaveBeenCalledTimes(2);
  });

  it('empty subjects shows empty state with add action', async () => {
    const { p } = setup({ subjects: [] });
    expect(screen.getByText('No subjects yet')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add Subject' }));
    expect(p.onNavigateToSubjects).toHaveBeenCalled();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('shows the load error with retry instead of the empty subjects state', async () => {
    const onRetry = vi.fn();
    setup({ subjects: [], loadError: 'Library offline', onRetry });
    expect(screen.getByText('Library offline')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });
});
