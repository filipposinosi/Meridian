import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { LayerActions } from './LayerActions';
import { useSkullStrip } from './useSkullStrip';
import { en } from '../../locales/en';

afterEach(cleanup);
const ti = en.subjectRecap.inspector;
const btn = (name: string) => screen.queryAllByRole('button', { name }).find(e => e.tagName === 'BUTTON');

const base = {
  isVisible: true, isAddingFile: false, firstAnatVolume: 'T1.nii.gz', referencePath: 'T1.nii.gz', onSetReference: vi.fn(),
  isMesh: false, removeFileFromRail: vi.fn(),
  renderInlineLayerOpacity: () => <span />, renderLayerColormapPicker: () => <span />, renderLayerControls: () => null,
  mode: 'solid' as const, onCycleMode: vi.fn(), revealFileInTree: vi.fn(),
};

describe('skull-strip inspector button', () => {
  it('runs for a continuous anatomical volume', () => {
    const onRun = vi.fn();
    render(<LayerActions {...base} path="processed/T2.nii.gz" skullStrip={{ continuous: true, available: true, running: false, onRun }} />);
    fireEvent.click(btn(ti.skullStrip)!);
    expect(onRun).toHaveBeenCalled();
  });

  it('is disabled with the reason as tooltip when SynthStrip or Docker is missing', () => {
    render(<LayerActions {...base} path="processed/T2.nii.gz" skullStrip={{ continuous: true, available: false, reason: 'Docker is installed but not running', running: false, onRun: vi.fn() }} />);
    const b = btn(ti.skullStrip)!;
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute('title', 'Docker is installed but not running');
  });

  it('shows the running state and cannot be re-clicked', () => {
    render(<LayerActions {...base} path="processed/T2.nii.gz" skullStrip={{ continuous: true, available: true, running: true, onRun: vi.fn() }} />);
    expect(btn(ti.skullStripRunning)).toBeDisabled();
  });

  it('is absent for labels, masks, meshes and when not wired', () => {
    const ss = { continuous: false, available: true, running: false, onRun: vi.fn() };
    const { rerender } = render(<LayerActions {...base} path="processed/lesion_mask.nii.gz" skullStrip={ss} />);
    expect(btn(ti.skullStrip)).toBeUndefined();
    rerender(<LayerActions {...base} path="processed/aparc+aseg.nii.gz" skullStrip={ss} />);
    expect(btn(ti.skullStrip)).toBeUndefined();
    rerender(<LayerActions {...base} path="processed/T2.nii.gz" isMesh skullStrip={{ ...ss, continuous: true }} />);
    expect(btn(ti.skullStrip)).toBeUndefined();
    rerender(<LayerActions {...base} path="processed/T2.nii.gz" />);
    expect(btn(ti.skullStrip)).toBeUndefined();
  });
});

describe('useSkullStrip', () => {
  const get = vi.spyOn(axios, 'get') as any;
  const post = vi.spyOn(axios, 'post') as any;
  beforeEach(() => { get.mockReset(); post.mockReset(); });
  const opts = () => ({ subject: 's1', onDone: vi.fn(async () => {}), notify: vi.fn(), doneMsg: 'ok', failedMsg: 'fail', missingMsg: 'missing' });

  it('reports availability from the dependency status', async () => {
    get.mockResolvedValue({ data: { installed: false, error: 'Docker is installed but not running' } });
    const { result } = renderHook(() => useSkullStrip(opts()));
    await waitFor(() => expect(result.current.reason).toBe('Docker is installed but not running'));
    expect(result.current.available).toBe(false);
  });

  it('starts a job, polls to done and hands the outputs over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const o = opts();
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/dependencies/synthstrip')) return { data: { installed: true } };
      return { data: { id: 'j1', status: 'done', outputs: { brain: 'a_desc-brain.nii.gz', mask: 'a_desc-brainmask.nii.gz' } } };
    });
    post.mockResolvedValue({ data: { id: 'j1', status: 'running' } });
    const { result } = renderHook(() => useSkullStrip(o));
    await waitFor(() => expect(result.current.available).toBe(true));
    let p: Promise<void>;
    act(() => { p = result.current.run('anat/a.nii.gz'); });
    expect(post).toHaveBeenCalledWith('/api/subjects/s1/skullstrip-file', { source_path: 'anat/a.nii.gz' });
    await waitFor(() => expect(result.current.running['anat/a.nii.gz']).toBe(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); await p; });
    expect(o.onDone).toHaveBeenCalledWith({ brain: 'a_desc-brain.nii.gz', mask: 'a_desc-brainmask.nii.gz', source: 'anat/a.nii.gz' });
    expect(o.notify).toHaveBeenCalledWith('ok', 'success');
    expect(result.current.running).toEqual({});
    vi.useRealTimers();
  });

  it('surfaces a backend refusal and clears the running state', async () => {
    const o = opts();
    get.mockResolvedValue({ data: { installed: true } });
    post.mockRejectedValue({ response: { data: { detail: 'Docker is not installed.' } }, isAxiosError: true });
    const { result } = renderHook(() => useSkullStrip(o));
    await act(async () => { await result.current.run('anat/a.nii.gz'); });
    expect(o.notify).toHaveBeenCalledWith(expect.stringContaining('Docker is not installed'), 'error');
    expect(o.onDone).not.toHaveBeenCalled();
    expect(result.current.running).toEqual({});
  });
});
