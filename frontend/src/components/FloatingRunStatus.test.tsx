import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import FloatingRunStatus from './FloatingRunStatus';

const addNotification = vi.fn();
const ctx: any = { runs: {}, autoAddedModules: {}, backendOnline: true };
vi.mock('./Notifications', () => ({ useNotifications: () => ({ addNotification }) }));
vi.mock('./RunContext', () => ({ useRuns: () => ctx }));

const fetchMock = vi.fn();
const mkRun = (over: any = {}, logs: string[] = []) => ({
  data: { run_id: 'r1', subject_id: 'sub-1', status: 'running', message: '', module_progress: [], ...over },
  logs,
});

describe('FloatingRunStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    ctx.runs = {};
    ctx.autoAddedModules = {};
    ctx.backendOnline = true;
  });

  it('renders nothing with no runs', () => {
    const { container } = render(<FloatingRunStatus />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows counts, subject and module rows', () => {
    ctx.runs = {
      r1: mkRun({ module_progress: [{ name: 'preprocessing', status: 'running', started: Date.now() / 1000 - 5, progress: 40 }] }),
      r2: mkRun({ run_id: 'r2', status: 'queued' }),
    };
    render(<FloatingRunStatus />);
    expect(screen.getByText('1 running')).toBeInTheDocument();
    expect(screen.getByText('sub-1')).toBeInTheDocument();
    expect(screen.getByText('preprocessing')).toBeInTheDocument();
  });

  it('cancel-all posts cancel for running and queued runs only', async () => {
    ctx.runs = {
      r1: mkRun(),
      r2: mkRun({ run_id: 'r2', status: 'queued' }),
      r3: mkRun({ run_id: 'r3', status: 'completed', message: 'done' }),
    };
    render(<FloatingRunStatus />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Cancel all' })[0]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.endsWith('/run/r1/cancel'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/run/r2/cancel'))).toBe(true);
    expect(fetchMock.mock.calls[0][1]).toEqual({ method: 'POST' });
  });

  it('notifies on cancel failure', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    ctx.runs = { r1: mkRun() };
    render(<FloatingRunStatus />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel all' }));
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith(expect.stringContaining('Could not cancel'), 'error'));
  });

  it('skip module encodes the module name in the URL', async () => {
    ctx.runs = { r1: mkRun({ module_progress: [{ name: 'seg ment', status: 'pending' }] }) };
    render(<FloatingRunStatus />);
    await userEvent.click(screen.getByRole('button', { name: 'Skip module' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/run\/r1\/module\/seg%20ment\/skip$/);
  });

  it('hides skip buttons when backend is offline and disables cancel', () => {
    ctx.backendOnline = false;
    ctx.runs = { r1: mkRun({ module_progress: [{ name: 'm', status: 'running' }] }) };
    render(<FloatingRunStatus />);
    expect(screen.queryByRole('button', { name: 'Skip module' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel all' })).toBeDisabled();
  });

  it('finished run dismiss dispatches resetRun event', async () => {
    const handler = vi.fn();
    window.addEventListener('meridian:resetRun', handler);
    ctx.runs = { r1: mkRun({ status: 'error', message: 'boom' }) };
    render(<FloatingRunStatus />);
    expect(screen.getByText('boom')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0][0] as CustomEvent).detail).toEqual({ runId: 'r1' });
    window.removeEventListener('meridian:resetRun', handler);
  });

  it('opens the logs modal and parses log lines', async () => {
    ctx.runs = {
      r1: mkRun({ module_progress: [{ name: 'mod', status: 'completed' }] }, ['[12:00:01] recon: started', '[12:00:02] [ERROR] bad']),
    };
    render(<FloatingRunStatus />);
    await userEvent.click(screen.getByText('mod'));
    expect(await screen.findByText('recon:')).toBeInTheDocument();
    expect(screen.getByText('started')).toBeInTheDocument();
    expect(screen.getByText('12:00:01')).toBeInTheDocument();
  });

  it('collapse toggles body', async () => {
    ctx.runs = { r1: mkRun() };
    render(<FloatingRunStatus />);
    const header = screen.getAllByRole('button', { expanded: true })[0];
    await userEvent.click(header);
    await waitFor(() => expect(screen.queryByText('sub-1')).toBeNull());
  });

  it('collapses all but the first subject when multiple subjects', async () => {
    ctx.runs = { r1: mkRun(), r2: mkRun({ run_id: 'r2', subject_id: 'sub-2', module_progress: [{ name: 'hidden-mod', status: 'pending' }] }) };
    render(<FloatingRunStatus />);
    expect(screen.getByText('sub-2')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('hidden-mod')).toBeNull());
  });
});
