import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RenderPresetPicker } from './RenderPresetPicker';
import { en } from '../../locales/en';
import {
  BACKDROP_STORAGE_KEY,
  CINE_STORAGE_KEY,
  PLANNING_SAFE_STORAGE_KEY,
  readCineBackdrop,
  readRenderPrefs,
  useCineBackdrop,
  useRenderPrefs,
  viewerPixelRatio,
} from './renderPrefs';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
});

afterEach(() => { cleanup(); store.clear(); });

const setup = (over = {}) => {
  const props = { planningSafe: false, onPlanningSafeChange: vi.fn(), ...over };
  render(<RenderPresetPicker {...props} />);
  return props;
};

const ALL = { contrast: 1.35, ao: 1.2, shadow: 0.75, specular: 0, rim: 0, depthCue: 0, exposure: 1 };

describe('RenderPresetPicker', () => {
  it('has no preset dropdown', () => {
    setup({ cine: ALL, onCineChange: vi.fn() });
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('renders every slider with a readout and reports changes', () => {
    const onCineChange = vi.fn();
    setup({ cine: ALL, onCineChange });
    for (const k of ['contrast', 'ao', 'shadow', 'specular', 'rim', 'depthCue', 'exposure'] as const) {
      expect(screen.getByRole('slider', { name: en.viewer.renderPicker[k] })).toBeTruthy();
    }
    expect(screen.getByRole('slider', { name: en.viewer.renderPicker.exposure }).closest('label')!.querySelector('output')!.textContent).toBe('1.00');
    fireEvent.change(screen.getByRole('slider', { name: en.viewer.renderPicker.rim }), { target: { value: '0.5' } });
    expect(onCineChange).toHaveBeenCalledWith({ rim: 0.5 });
  });

  it('reset restores the defaults and sliders are hidden under planning-safe', async () => {
    const onCineReset = vi.fn();
    setup({ cine: ALL, onCineChange: vi.fn(), onCineReset });
    await userEvent.click(screen.getByRole('button', { name: en.viewer.renderPicker.reset }));
    expect(onCineReset).toHaveBeenCalledTimes(1);
    cleanup();
    setup({ cine: ALL, onCineChange: vi.fn(), onCineReset, planningSafe: true });
    expect(screen.queryAllByRole('slider')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: en.viewer.renderPicker.reset })).toBeNull();
  });

  it('toggles planning-safe and de-emphasises the picker when on', async () => {
    const props = setup();
    await userEvent.click(screen.getByRole('checkbox'));
    expect(props.onPlanningSafeChange).toHaveBeenCalledWith(true);
  });

  it('hints at the 4-layer cap only beyond 4 layers and outside planning-safe', () => {
    setup({ layerCount: 5 });
    expect(screen.getByText(en.viewer.renderPicker.layerCapHint)).toBeTruthy();
    cleanup();
    setup({ layerCount: 4 });
    expect(screen.queryByText(en.viewer.renderPicker.layerCapHint)).toBeNull();
    cleanup();
    setup({ layerCount: 5, planningSafe: true });
    expect(screen.queryByText(en.viewer.renderPicker.layerCapHint)).toBeNull();
  });

  it('surfaces a failed apply as an alert, and stays quiet otherwise', () => {
    setup();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    setup({ applyFailed: true });
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('names the fallback reason, and greys out AO / shadow after an AO bake failure', () => {
    setup({ applyFailed: true, fallbackReason: 'GL error 0x502' });
    expect(screen.getByRole('alert').textContent).toContain('GL error 0x502');
    cleanup();
    setup({ cine: ALL, onCineChange: vi.fn(), aoFailed: true });
    expect(screen.getByRole('slider', { name: en.viewer.renderPicker.contrast })).not.toBeDisabled();
    expect(screen.getByRole('slider', { name: en.viewer.renderPicker.ao })).toBeDisabled();
    expect(screen.getByRole('slider', { name: en.viewer.renderPicker.shadow })).toBeDisabled();
  });

  it('shows planning-safe state', () => {
    setup({ planningSafe: true });
    expect(screen.getByRole('checkbox')).toBeChecked();
  });
});

describe('RenderPresetPicker accessibility', () => {
  it('exposes the planning-safe tooltip text as a visible, described hint', () => {
    setup();
    const hint = en.viewer.renderPicker.planningSafeTip;
    // Honest wording: names both the lighting and the tissue fading.
    expect(hint).toMatch(/lighting/);
    expect(hint).toMatch(/fading/);
    expect(screen.getByRole('checkbox')).toHaveAccessibleDescription(hint);
    expect(screen.getByText(hint)).toBeVisible();
    expect(screen.getByRole('checkbox')).toHaveAccessibleName('Planning-safe');
  });
});

describe('render prefs persistence', () => {
  it('defaults to planning-safe off with no overrides', () => {
    expect(readRenderPrefs()).toEqual({ planningSafe: false, cine: {}, slicePlanes: true, hiDpi: true });
  });

  it('silently drops a stored legacy look choice', () => {
    localStorage.setItem('meridian.viewer.renderPreset', 'cinematic-xray');
    expect(readRenderPrefs()).toEqual({ planningSafe: false, cine: {}, slicePlanes: true, hiDpi: true });
    expect(localStorage.getItem('meridian.viewer.renderPreset')).toBeNull();
  });

  it('persists planning-safe and slider changes, clamps stored values, and reset clears them', () => {
    localStorage.setItem(CINE_STORAGE_KEY, JSON.stringify({ exposure: 9, rim: 0.4 }));
    const { result } = renderHook(() => useRenderPrefs());
    expect(result.current.cine).toEqual({ rim: 0.4 });
    act(() => { result.current.setPlanningSafe(true); result.current.setCine({ exposure: 1.5 }); });
    expect(localStorage.getItem(PLANNING_SAFE_STORAGE_KEY)).toBe('true');
    expect(JSON.parse(localStorage.getItem(CINE_STORAGE_KEY)!)).toEqual({ rim: 0.4, exposure: 1.5 });
    act(() => result.current.resetCine());
    expect(result.current.cine).toEqual({});
    expect(localStorage.getItem(CINE_STORAGE_KEY)).toBeNull();
  });
});

describe('slice planes pref', () => {
  it('defaults on and persists the toggle', () => {
    expect(readRenderPrefs().slicePlanes).toBe(true);
    const { result } = renderHook(() => useRenderPrefs());
    act(() => result.current.setSlicePlanes(false));
    expect(result.current.slicePlanes).toBe(false);
    expect(readRenderPrefs().slicePlanes).toBe(false);
  });
});

describe('high-resolution pref', () => {
  it('defaults on and persists the opt-out', () => {
    expect(readRenderPrefs().hiDpi).toBe(true);
    const { result } = renderHook(() => useRenderPrefs());
    act(() => result.current.setHiDpi(false));
    expect(result.current.hiDpi).toBe(false);
    expect(readRenderPrefs().hiDpi).toBe(false);
  });

  it('caps the ratio at 2 and drops to 1 when off', () => {
    expect(viewerPixelRatio(true, 1)).toBe(1);
    expect(viewerPixelRatio(true, 1.5)).toBe(1.5);
    expect(viewerPixelRatio(true, 2)).toBe(2);
    expect(viewerPixelRatio(true, 3)).toBe(2);
    expect(viewerPixelRatio(true, 0.8)).toBe(1);
    expect(viewerPixelRatio(false, 3)).toBe(1);
  });

  it('toggle row appears only when a handler is given and reports changes', async () => {
    setup();
    expect(screen.queryByLabelText(en.viewer.renderPicker.hiDpi)).toBeNull();
    cleanup();
    const onHiDpiChange = vi.fn();
    setup({ hiDpi: true, onHiDpiChange, planningSafe: true });
    await userEvent.click(screen.getByLabelText(en.viewer.renderPicker.hiDpi));
    expect(onHiDpiChange).toHaveBeenCalledWith(false);
  });
});

describe('3D backdrop pref & selector', () => {
  it('defaults to obsidian and useCineBackdrop persists changes', () => {
    expect(readCineBackdrop()).toBe('obsidian');
    const { result } = renderHook(() => useCineBackdrop());
    expect(result.current[0]).toBe('obsidian');
    act(() => result.current[1]('slate'));
    expect(result.current[0]).toBe('slate');
    expect(localStorage.getItem(BACKDROP_STORAGE_KEY)).toBe('slate');
    expect(readCineBackdrop()).toBe('slate');
  });

  it('renders backdrop segmented buttons when onBackdropChange is passed', async () => {
    const onBackdropChange = vi.fn();
    setup({ backdrop: 'obsidian', onBackdropChange });
    const slateBtn = screen.getByRole('button', { name: en.viewer.renderPicker.backdropSlate });
    expect(slateBtn).toBeTruthy();
    await userEvent.click(slateBtn);
    expect(onBackdropChange).toHaveBeenCalledWith('slate');
  });
});

describe('Lighting rig & surgical presets', () => {
  it('renders light sphere and surgical presets when lightAngles is passed', async () => {
    const onLightAnglesChange = vi.fn();
    const onLightingPreset = vi.fn();
    const onCineChange = vi.fn();
    setup({
      lightAngles: { azimuth: 35, elevation: 40 },
      onLightAnglesChange,
      onLightingPreset,
      onCineChange,
      cine: ALL,
    });

    expect(screen.getByRole('application', { name: en.viewer.renderPicker.lightDirection })).toBeTruthy();
    expect(document.querySelector('.render-picker__value.render-picker__angle-value')?.textContent).toBe('+35°, +40°');
    const rakingBtn = screen.getByRole('button', { name: en.viewer.renderPicker.lightRaking });
    expect(rakingBtn).toBeTruthy();

    await userEvent.click(rakingBtn);
    expect(onLightingPreset).toHaveBeenCalledWith(expect.objectContaining({ lightAzimuth: 75, lightElevation: 22 }));
    expect(onLightAnglesChange).toHaveBeenCalledWith(75, 22);
  });
});

describe('Studio & Tissue tabs', () => {
  it('renders tabs when volume props are passed and toggles between them', async () => {
    const vol = { id: 'v1', name: 't1.nii.gz', img: new Float32Array(10), nVox3D: 10, hdr: {} };
    const nv = { volumes: [vol], updateGLVolume: vi.fn(), drawScene: vi.fn() };
    setup({
      nv,
      volume: vol,
      subject: 'sub-01',
      path: 't1.nii.gz',
      cine: ALL,
      onCineChange: vi.fn(),
    });

    const studioTab = screen.getByRole('tab', { name: en.viewer.renderPicker.tabStudio });
    const tissueTab = screen.getByRole('tab', { name: en.viewer.renderPicker.tabTissue });
    expect(studioTab).toBeTruthy();
    expect(tissueTab).toBeTruthy();

    // Default tab is studio, so sliders are present
    expect(screen.getByRole('slider', { name: en.viewer.renderPicker.contrast })).toBeTruthy();

    // Switch to tissue tab
    await userEvent.click(tissueTab);
    expect(screen.getByRole('button', { name: en.viewer.tissue.none })).toBeTruthy();
  });
});

describe('Tissue layer switch', () => {
  const mk = (id: string) => ({ id, name: `${id}.nii.gz`, img: new Float32Array(10), nVox3D: 10, hdr: {} });
  it('names the edited layer and switches between capable layers', async () => {
    const a = mk('a'), b = mk('b');
    const nv = { volumes: [a, b], updateGLVolume: vi.fn(), drawScene: vi.fn() };
    const onTissueLayerChange = vi.fn();
    setup({
      nv, volume: b, subject: 's', path: 'b.nii.gz', cine: ALL, onCineChange: vi.fn(), onTissueLayerChange,
      tissueLayers: [{ path: 'a.nii.gz', name: 'T1' }, { path: 'b.nii.gz', name: 'FLAIR' }],
    });
    await userEvent.click(screen.getByRole('tab', { name: en.viewer.renderPicker.tabTissue }));
    const sel = screen.getByRole('combobox', { name: en.viewer.renderPicker.tissueLayer }) as HTMLSelectElement;
    expect(sel).toHaveClass('render-picker__select');
    expect(sel.value).toBe('b.nii.gz');
    await userEvent.selectOptions(sel, 'a.nii.gz');
    expect(onTissueLayerChange).toHaveBeenCalledWith('a.nii.gz');
  });
  it('shows the layer name without a switch when only one layer qualifies', async () => {
    const a = mk('a');
    const nv = { volumes: [a], updateGLVolume: vi.fn(), drawScene: vi.fn() };
    setup({ nv, volume: a, subject: 's', path: 'a.nii.gz', tissueLayers: [{ path: 'a.nii.gz', name: 'T1' }], onTissueLayerChange: vi.fn() });
    await userEvent.click(screen.getByRole('tab', { name: en.viewer.renderPicker.tabTissue }));
    expect(document.querySelector('.render-picker__value.render-picker__layer-name[title="T1"]')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

describe('GPU progressive path-tracing status', () => {
  it('renders GPU convergence progress bar when maxSamples > 1 and not planning-safe', () => {
    setup({
      planningSafe: false,
      cineStatus: { sample: 8, maxSamples: 32, converged: false },
    });
    expect(screen.getByRole('status', { name: 'GPU progressive path-tracing' })).toBeTruthy();
    expect(screen.getByText('GPU · 8/32 SPP')).toBeTruthy();
    expect(screen.getByText(en.viewer.renderPicker.gpuRefining)).toBeTruthy();
  });

  it('renders GPU converged label when converged is true', () => {
    setup({
      planningSafe: false,
      cineStatus: { sample: 32, maxSamples: 32, converged: true },
    });
    expect(screen.getByRole('status', { name: 'GPU progressive path-tracing' })).toBeTruthy();
    expect(screen.getByText('GPU · 32/32 SPP')).toBeTruthy();
    expect(screen.getByText(en.viewer.renderPicker.gpuConverged)).toBeTruthy();
  });

  it('does not render GPU status bar when planningSafe is true', () => {
    setup({
      planningSafe: true,
      cineStatus: { sample: 8, maxSamples: 32, converged: false },
    });
    expect(screen.queryByRole('status', { name: 'GPU progressive path-tracing' })).toBeNull();
  });

  it('renders GPU path-tracing toggle when onProgressiveChange is passed', async () => {
    const onProgressiveChange = vi.fn();
    setup({
      planningSafe: false,
      progressive: false,
      onProgressiveChange,
    });
    const toggle = screen.getByRole('checkbox', { name: en.viewer.renderPicker.gpuPathTracing }) as HTMLInputElement;
    expect(toggle).toBeTruthy();
    expect(toggle.checked).toBe(false);
    await userEvent.click(toggle);
    expect(onProgressiveChange).toHaveBeenCalledWith(true);
  });

  it('hides GPU status bar when progressive is explicitly false', () => {
    setup({
      planningSafe: false,
      progressive: false,
      cineStatus: { sample: 8, maxSamples: 32, converged: false },
    });
    expect(screen.queryByRole('status', { name: 'GPU progressive path-tracing' })).toBeNull();
  });

  it('defaults GPU sample denominator to 12 when maxSamples is omitted', () => {
    setup({
      planningSafe: false,
      cineStatus: { state: 'active' },
    });
    expect(screen.getByRole('status', { name: 'GPU progressive path-tracing' })).toBeTruthy();
    expect(screen.getByText('GPU · 1/12 SPP')).toBeTruthy();
    expect(screen.getByText(en.viewer.renderPicker.gpuRefining)).toBeTruthy();
  });
});

