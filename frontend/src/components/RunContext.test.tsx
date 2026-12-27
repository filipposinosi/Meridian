import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import axios from 'axios';
import { RunProvider, useRuns } from './RunContext';
import { BACKEND_UNREACHABLE_EVENT } from '../lib/apiBase';

// NOTE: RunContext is SSE-driven (EventSource /runs/stream), not 2s polling; when
// offline it probes /health with exponential backoff (1s base). Tests follow the source.

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
}
const streamSource = () => FakeEventSource.instances.find((s) => s.url.endsWith('/runs/stream') && !s.closed)!;

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

let ctx: ReturnType<typeof useRuns>;
function Probe() {
  ctx = useRuns();
  return null;
}
const setup = () => render(<RunProvider><Probe /></RunProvider>);
const flush = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe('RunContext', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    get.mockReset();
    post.mockReset();
    get.mockResolvedValue({ data: { ok: true } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('subscribes to the runs stream and merges incoming runs', async () => {
    setup();
    expect(streamSource().url).toBe('/api/runs/stream');
    act(() => streamSource().emit([{ run_id: 'r1', subject: 'sub-1', status: 'queued', message: 'wait' }]));
    expect(ctx.runs.r1.data).toMatchObject({ run_id: 'r1', subject_id: 'sub-1', status: 'queued' });
    act(() => streamSource().emit([{ run_id: 'r1', subject: 'sub-1', status: 'completed', message: 'done' }]));
    expect(ctx.runs.r1.data.status).toBe('completed');
    expect(ctx.runs.r1.data.message).toBe('done');
  });

  it('opens a log stream for running runs and appends logs', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    const logs = FakeEventSource.instances.find((s) => s.url === '/api/run/r1/logs')!;
    expect(logs).toBeDefined();
    act(() => logs.emit('line 1'));
    act(() => logs.emit('line 2'));
    await flush(300);
    expect(ctx.runs.r1.logs).toEqual(['line 1', 'line 2']);
  });

  it('resets a run\'s logs when its log stream is reopened (backend replays from offset 0)', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    const first = FakeEventSource.instances.find((s) => s.url === '/api/run/r1/logs')!;
    act(() => first.emit('line 1'));
    act(() => first.emit('line 2'));
    await flush(300);
    expect(ctx.runs.r1.logs).toEqual(['line 1', 'line 2']);
    act(() => first.onerror!());
    await flush(1500);
    const second = FakeEventSource.instances.filter((s) => s.url === '/api/run/r1/logs')[1];
    expect(second).toBeDefined();
    act(() => second.emit('line 1'));
    act(() => second.emit('line 2'));
    act(() => second.emit('line 3'));
    await flush(300);
    expect(ctx.runs.r1.logs).toEqual(['line 1', 'line 2', 'line 3']);
  });

  it('caps retained log lines per run', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    const logs = FakeEventSource.instances.find((s) => s.url === '/api/run/r1/logs')!;
    act(() => { for (let i = 0; i < 5100; i++) logs.emit(`l${i}`); });
    await flush(300);
    expect(ctx.runs.r1.logs).toHaveLength(5000);
    expect(ctx.runs.r1.logs[4999]).toBe('l5099');
  });

  it('leaves the log stream open when the run finishes (backend closes it after draining)', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    const logs = FakeEventSource.instances.find((s) => s.url === '/api/run/r1/logs')!;
    act(() => logs.emit('line 1'));
    await flush(300);
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'error' }]));
    expect(logs.closed).toBe(false);
    act(() => logs.emit('final error line'));
    await flush(300);
    expect(ctx.runs.r1.logs).toEqual(['line 1', 'final error line']);
    // Backend ends the stream: no reconnect for a terminal run.
    act(() => logs.onerror!());
    await flush(5000);
    expect(FakeEventSource.instances.filter((s) => s.url === '/api/run/r1/logs')).toHaveLength(1);
  });

  it('opens a log stream once for a run that failed before any stream was attached', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r2', subject: 's', status: 'error' }]));
    const opened = FakeEventSource.instances.filter((s) => s.url === '/api/run/r2/logs');
    expect(opened).toHaveLength(1);
    act(() => opened[0].emit('boom'));
    await flush(300);
    expect(ctx.runs.r2.logs).toEqual(['boom']);
    act(() => opened[0].onerror!());
    act(() => streamSource().emit([{ run_id: 'r2', subject: 's', status: 'error' }]));
    expect(FakeEventSource.instances.filter((s) => s.url === '/api/run/r2/logs')).toHaveLength(1);
  });

  it('ignores malformed stream payloads', () => {
    setup();
    act(() => streamSource().emit('not json'));
    expect(ctx.runs).toEqual({});
    expect(ctx.backendOnline).toBe(true);
  });

  it('goes offline on stream error + failed probe, marking active runs disconnected', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      streamSource().onerror?.();
    });
    await flush();
    expect(ctx.backendOnline).toBe(false);
    expect(ctx.runs.r1.data.status).toBe('disconnected');
  });

  it('recovers via backoff probe, resyncs disconnected runs and reopens the stream', async () => {
    setup();
    act(() => streamSource().emit([{ run_id: 'r1', subject: 's', status: 'running' }]));
    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      window.dispatchEvent(new Event(BACKEND_UNREACHABLE_EVENT));
    });
    await flush();
    expect(ctx.backendOnline).toBe(false);

    const before = FakeEventSource.instances.length;
    get.mockResolvedValue({ data: {} });
    post.mockResolvedValue({ data: { runs: [{ run_id: 'r1', subject: 's', status: 'completed' }] } });
    await flush(1000);
    expect(ctx.backendOnline).toBe(true);
    expect(post).toHaveBeenCalledWith('/api/runs/status', { run_ids: ['r1'] });
    expect(ctx.runs.r1.data.status).toBe('completed');
    expect(FakeEventSource.instances.length).toBeGreaterThan(before);
  });

  it('treats an HTTP error response as the backend being alive', async () => {
    setup();
    get.mockRejectedValue({ response: { status: 500 } });
    await act(async () => {
      streamSource().onerror?.();
    });
    await flush();
    expect(ctx.backendOnline).toBe(true);
  });

  it('retryBackendNow probes immediately instead of waiting for backoff', async () => {
    setup();
    get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      streamSource().onerror?.();
    });
    await flush();
    expect(ctx.backendOnline).toBe(false);

    get.mockResolvedValue({ data: {} });
    await act(async () => {
      ctx.retryBackendNow();
    });
    await flush();
    expect(ctx.backendOnline).toBe(true);
  });

  it('addRun / synthetic run helpers / removeRun manage tracked state', () => {
    setup();
    act(() => ctx.addRun('r1', 'sub-1'));
    expect(ctx.runs.r1.data).toMatchObject({ status: 'starting', subject_id: 'sub-1' });
    act(() => ctx.addSyntheticRun('s1', 'sub-2', { status: 'running', logs: ['a'] }));
    act(() => ctx.updateSyntheticRun('s1', { appendLogs: ['b'], message: 'm' }));
    expect(ctx.runs.s1.logs).toEqual(['a', 'b']);
    expect(ctx.runs.s1.data.message).toBe('m');
    act(() => ctx.removeRun('r1'));
    expect(ctx.runs.r1).toBeUndefined();
    act(() => ctx.clearAllRuns());
    expect(ctx.runs).toEqual({});
  });

  it('startMultipleRuns posts and tracks returned run ids; rejects when none returned', async () => {
    setup();
    post.mockResolvedValueOnce({ data: { run_ids: ['a', 'b'], auto_added_modules: { a: ['x'] } } });
    await act(async () => {
      await ctx.startMultipleRuns(
        [
          { subject_id: 's1', modules: ['m'], moduleOptions: { m: {} } },
          { subject_id: 's2', modules: ['m'], moduleOptions: { m: {} } },
        ],
        'alg',
      );
    });
    expect(post).toHaveBeenCalledWith('/api/multi-run', {
      subject_ids: ['s1', 's2'],
      modules: ['m'],
      algorithm: 'alg',
      module_options: { m: {} },
    });
    expect(ctx.runs.b.data.subject_id).toBe('s2');
    expect(ctx.autoAddedModules).toEqual({ a: ['x'] });

    post.mockResolvedValueOnce({ data: { run_ids: [] } });
    await act(async () => {
      await expect(ctx.startMultipleRuns([{ subject_id: 's1', modules: [], moduleOptions: {} }])).rejects.toThrow(/no run IDs/);
    });
  });

  it('closes the streams on unmount', () => {
    const { unmount } = setup();
    const s = streamSource();
    unmount();
    expect(s.closed).toBe(true);
  });
});
