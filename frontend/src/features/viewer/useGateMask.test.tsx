import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ set: vi.fn(), resolve: vi.fn(), same: vi.fn(() => true) }));
vi.mock('../../lib/cineProgram', () => ({ setCineGateMask: m.set }));
vi.mock('./tissue', () => ({ resolveTissueLayer: m.resolve }));
vi.mock('./gateWindow', () => ({ sameGrid: m.same }));

import { useGateMask } from './useGateMask';

const file = (path: string) => ({ name: path.split('/').pop()!, path, type: 'file' as const });
const treeWith = (...paths: string[]) => ({ name: 'r', path: '', type: 'dir' as const, children: paths.map(file) });
const nv = {};
const vol = {};
const gate = { dilateMm: 2, fallbackPeelMm: 10 };

afterEach(() => { vi.clearAllMocks(); m.same.mockImplementation(() => true); });

const base = () => ({
  nv, subject: 's1', tree: treeWith('sub/anat/a_desc-brainmask.nii.gz'),
  layers: [{ path: 'sub/anat/a.nii.gz', volume: vol }], loadMask: vi.fn(async () => ({ mask: 1 })),
});

describe('useGateMask', () => {
  it('loads and applies the mask for a gated layer', async () => {
    m.resolve.mockReturnValue({ gate });
    const o = base();
    const { result } = renderHook(() => useGateMask(o));
    await waitFor(() => expect(m.set).toHaveBeenCalledWith(nv, { mask: 1 }));
    expect(o.loadMask).toHaveBeenCalledWith('sub/anat/a_desc-brainmask.nii.gz');
    expect(result.current.gateMissing('sub/anat/a.nii.gz')).toBe(false);
  });

  it('reports a missing mask and clears', () => {
    m.resolve.mockReturnValue({ gate });
    const o = { ...base(), tree: treeWith('sub/anat/a.nii.gz') };
    const { result } = renderHook(() => useGateMask(o));
    expect(result.current.gateMissing('sub/anat/a.nii.gz')).toBe(true);
    expect(m.set).toHaveBeenCalledWith(nv, null);
    expect(o.loadMask).not.toHaveBeenCalled();
  });

  it('clears when no layer has a gated preset', () => {
    m.resolve.mockReturnValue({});
    const o = base();
    const { result } = renderHook(() => useGateMask(o));
    expect(m.set).toHaveBeenCalledWith(nv, null);
    expect(result.current.gateMissing('sub/anat/a.nii.gz')).toBe(false);
  });

  it('clears on subject change', async () => {
    m.resolve.mockReturnValue({ gate });
    const o = base();
    const { rerender } = renderHook((p) => useGateMask(p), { initialProps: o });
    await waitFor(() => expect(m.set).toHaveBeenCalledWith(nv, { mask: 1 }));
    m.set.mockClear();
    rerender({ ...o, subject: 's2', layers: [] });
    expect(m.set).toHaveBeenCalledWith(nv, null);
    expect(m.set).not.toHaveBeenCalledWith(nv, { mask: 1 });
  });

  it('skips re-applying an unchanged mask on repeated version bumps, re-applies when cine changes', async () => {
    m.set.mockClear(); // the previous test's unmount clears the mask after afterEach
    m.resolve.mockReturnValue({ gate });
    const o = { ...base(), version: 0, cineKey: 'off' };
    const { rerender } = renderHook((p) => useGateMask(p), { initialProps: o });
    await waitFor(() => expect(m.set).toHaveBeenCalledTimes(1));
    rerender({ ...o, version: 1 });
    rerender({ ...o, version: 2 });
    await new Promise(r => setTimeout(r, 20));
    expect(m.set).toHaveBeenCalledTimes(1);
    rerender({ ...o, version: 2, cineKey: 'active' });
    await waitFor(() => expect(m.set).toHaveBeenCalledTimes(2));
  });

  it('discards a stale load when the subject switched meanwhile', async () => {
    m.resolve.mockReturnValue({ gate });
    let resolveLoad!: (v: any) => void;
    const o = { ...base(), loadMask: vi.fn(() => new Promise<any>(r => { resolveLoad = r; })) };
    const { rerender } = renderHook((p) => useGateMask(p), { initialProps: o });
    rerender({ ...o, subject: 's2', layers: [] });
    resolveLoad({ mask: 'stale' });
    await new Promise(r => setTimeout(r, 20));
    expect(m.set).not.toHaveBeenCalledWith(nv, { mask: 'stale' });
  });

  it('hands over the mask once for layers with different dilations (each layer cuts the field itself)', async () => {
    const bg = {}, ov = {};
    m.resolve.mockImplementation((_nv: any, v: any) => ({ gate: { dilateMm: v === bg ? 0 : 3, fallbackPeelMm: 10 } }));
    const o = { ...base(), layers: [{ path: 'sub/anat/a.nii.gz', volume: bg }, { path: 'sub/anat/b.nii.gz', volume: ov }] };
    renderHook(() => useGateMask(o));
    await waitFor(() => expect(m.set).toHaveBeenCalledWith(nv, { mask: 1 }));
    expect(m.set.mock.calls.every((c: unknown[]) => c.length === 2)).toBe(true);
  });

  it('does not use a mask on another grid than the layer: no gate, and the layer reads as missing a mask', async () => {
    m.resolve.mockReturnValue({ gate });
    m.same.mockImplementation(() => false);
    const o = base();
    const { result } = renderHook(() => useGateMask(o));
    await waitFor(() => expect(result.current.gateMissing('sub/anat/a.nii.gz')).toBe(true));
    expect(m.set).not.toHaveBeenCalledWith(nv, { mask: 1 });
    expect(result.current.gateBound('sub/anat/a.nii.gz')).toBe(false);
    expect(result.current.gateMaskFor('sub/anat/a.nii.gz')).toBeNull();
  });
});
