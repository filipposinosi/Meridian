import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { ClipPlaneToggle } from './ClipPlaneToggle';
import { DEFAULT_CLIP_PREFS, type ClipPrefs } from './clipPlane';
import { CLIP_STORAGE_KEY, readClipPrefs, useClipPrefs } from './renderPrefs';

const mkNv = () => ({
  opts: { isClipAllVolumes: false } as { isClipAllVolumes: boolean },
  setClipPlane: vi.fn(),
  onClipPlaneChange: (_plane?: number[]) => {},
  scene: { renderAzimuth: 33, renderElevation: 12, clipPlaneDepthAziElevs: [[2, 0, 0]], clipPlanes: [[0, 0, 0, 2]] },
});

function Harness({ nv, initial }: { nv: any; initial?: Partial<ClipPrefs> }) {
  const [prefs, setPrefs] = useState<ClipPrefs>({ ...DEFAULT_CLIP_PREFS, ...initial });
  return <ClipPlaneToggle nv={nv} prefs={prefs} onChange={p => setPrefs(s => ({ ...s, ...p }))} />;
}

const CLIP_LABEL = /Clip the 3D volumes/;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  });
});

describe('ClipPlaneToggle', () => {
  it('renders nothing without a viewer', () => {
    const { container } = render(<ClipPlaneToggle nv={null} prefs={DEFAULT_CLIP_PREFS} onChange={() => {}} />);
    expect(container.querySelector('button')).toBeNull();
  });

  it('applies the active depth when on, then the off sentinel', async () => {
    const nv = mkNv();
    render(<Harness nv={nv} />);
    const btn = screen.getByRole('button', { name: CLIP_LABEL });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([2, 0, 0]);
    await userEvent.click(btn);
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0, 0, 90]);
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('clip-popover')).toBeInTheDocument();
    await userEvent.click(btn);
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([2, 0, 0]);
  });

  it('clips overlay volumes too while on and restores the option when off', async () => {
    const nv = mkNv();
    nv.opts.isClipAllVolumes = false;
    render(<Harness nv={nv} />);
    expect(nv.opts.isClipAllVolumes).toBe(false);
    const btn = screen.getByRole('button', { name: CLIP_LABEL });
    await userEvent.click(btn);
    expect(nv.opts.isClipAllVolumes).toBe(true);
    await userEvent.click(btn);
    expect(nv.opts.isClipAllVolumes).toBe(false);
  });

  it('restores the clip-all option when unmounted while on', async () => {
    const nv = mkNv();
    const { unmount } = render(<Harness nv={nv} initial={{ on: true }} />);
    expect(nv.opts.isClipAllVolumes).toBe(true);
    unmount();
    expect(nv.opts.isClipAllVolumes).toBe(false);
  });

  it('re-applies on slider, orientation and flip changes', async () => {
    const nv = mkNv();
    render(<Harness nv={nv} initial={{ on: true }} />);
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0, 0, 90]);
    await userEvent.click(screen.getByRole('button', { name: 'Clip plane options' }));
    const slider = await screen.findByRole('slider');
    fireEvent.change(slider, { target: { value: '100' } });
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0.5, 0, 90]);
    await userEvent.click(screen.getByRole('radio', { name: 'Sagittal' }));
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0.5, 90, 0]);
    await userEvent.click(screen.getByRole('button', { name: 'Flip side' }));
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0.5, 270, 0]);
  });

  it('captures the camera angles when "view" is chosen', async () => {
    const nv = mkNv();
    render(<Harness nv={nv} initial={{ on: true }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Clip plane options' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Current view' }));
    expect(nv.setClipPlane).toHaveBeenLastCalledWith([0, 33, 12]);
  });

  it('keeps a drag from moving the plane while it is active', async () => {
    const nv = mkNv();
    nv.setClipPlane.mockImplementation((d: number[]) => { nv.scene.clipPlaneDepthAziElevs = [[...d]]; });
    render(<Harness nv={nv} initial={{ on: true }} />);
    // NiiVue's drag path: rotate the plane in the scene, then announce it.
    nv.scene.clipPlaneDepthAziElevs[0] = [0, 55, 60];
    act(() => { nv.onClipPlaneChange([0, 0, 0, 0]); });
    expect(nv.scene.clipPlaneDepthAziElevs[0]).toEqual([0, 0, 90]);
  });

  it('restores persisted prefs', () => {
    localStorage.setItem(CLIP_STORAGE_KEY, JSON.stringify({ on: true, orientation: 'coronal', depthPct: 25, flip: true, viewAziElev: [1, 2] }));
    expect(readClipPrefs()).toEqual({ on: false, orientation: 'coronal', depthPct: 25, flip: true, viewAziElev: [1, 2] });
    localStorage.setItem(CLIP_STORAGE_KEY, '{"on":true,"orientation":"bogus","depthPct":"x"}');
    expect(readClipPrefs()).toEqual({ ...DEFAULT_CLIP_PREFS, on: false });
    const nv = mkNv();
    function Persisted() {
      const [p, set] = useClipPrefs();
      return <ClipPlaneToggle nv={nv} prefs={p} onChange={set} />;
    }
    localStorage.setItem(CLIP_STORAGE_KEY, JSON.stringify({ on: true, orientation: 'sagittal', depthPct: 0, flip: false }));
    render(<Persisted />);
    expect(nv.setClipPlane).not.toHaveBeenCalledWith([-0.5, 90, 0]); // `on` is never restored: the clip starts off
  });

  it('saves changes', async () => {
    const nv = mkNv();
    function Persisted() {
      const [p, set] = useClipPrefs();
      return <ClipPlaneToggle nv={nv} prefs={p} onChange={set} />;
    }
    render(<Persisted />);
    await userEvent.click(screen.getByRole('button', { name: CLIP_LABEL }));
    const saved = JSON.parse(localStorage.getItem(CLIP_STORAGE_KEY)!);
    expect('on' in saved).toBe(false); // on/off is session-only; the plane's settings are kept
    expect(saved.orientation).toBe(DEFAULT_CLIP_PREFS.orientation);
  });
});
