import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContrastPanel } from './ContrastPanel';

const m = vi.hoisted(() => ({ set: vi.fn(() => true), mod: vi.fn(() => true), can: vi.fn((_nv: any, _v: any) => true), look: vi.fn(() => false) }));
vi.mock('./renderPresets', () => ({
  getLayerTissue: () => ({ preset: null, modality: null, detected: { modality: 'ct' } }),
  setLayerTissuePreset: m.set,
  setLayerModality: m.mod,
  canLayerHaveTissue: m.can,
}));
vi.mock('./tissue', async (orig) => ({ ...(await orig<any>()), requestTissueLook: m.look }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

// A small CT: air at -1000, soft tissue ~40, bone ~700.
const makeVolume = () => {
  const img = new Float32Array(1000);
  for (let i = 0; i < 1000; i++) img[i] = i < 400 ? -1000 : i < 800 ? 40 : 700;
  img[0] = 1500;
  return { id: 'a', name: 'sub_ct.nii.gz', img, nVox3D: 1000, hdr: {}, colormapInvert: false };
};
const setup = (over = {}) => {
  const vol = makeVolume();
  const nv = { volumes: [vol], updateGLVolume: vi.fn(), drawScene: vi.fn() };
  const props = {
    nv, volume: vol, path: 'p.nii', subject: 's', name: 'sub_ct.nii.gz', low: 0, high: 1,
    range: { min: -1000, max: 1500 }, onWindow: vi.fn(), onReset: vi.fn(), planningSafe: false, tissueEnabled: true, ...over,
  };
  render(<ContrastPanel {...props} />);
  return props;
};

describe('ContrastPanel', () => {
  it('shows CT presets and applies one on click', () => {
    const p = setup();
    fireEvent.click(screen.getByRole('button', { name: /^Bone\s*5$/ }));
    const [lo, hi] = p.onWindow.mock.calls[0];
    expect(lo).toBeCloseTo((-800 + 1000) / 2500, 2);
    expect(hi).toBeCloseTo(1, 2);
  });
  it('number keys apply presets but not while typing', () => {
    const p = setup();
    fireEvent.keyDown(document.body, { key: '8' });
    expect(p.onWindow).toHaveBeenCalledWith(0, 1);
    p.onWindow.mockClear();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Level' }), { key: '8' });
    expect(p.onWindow).not.toHaveBeenCalled();
  });
  it('commits level on Enter', () => {
    const p = setup();
    const input = screen.getByRole('textbox', { name: 'Level' });
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onWindow).toHaveBeenCalled();
  });
  it('invert toggles colormapInvert and refreshes GL', () => {
    const p = setup();
    fireEvent.click(screen.getByRole('switch'));
    expect(p.volume.colormapInvert).toBe(true);
    expect(p.nv.updateGLVolume).toHaveBeenCalled();
  });
  it('reset calls onReset', () => {
    const p = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Reset window' }));
    expect(p.onReset).toHaveBeenCalled();
  });
  it('3D tissue: preset and modality calls, hidden under planning-safe', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: /Skin/ }));
    expect(m.set).toHaveBeenCalled();
    cleanup();
    setup({ planningSafe: true });
    expect(screen.queryByText('3D tissue')).toBeNull();
  });
  it('tissue modality override calls setLayerModality', () => {
    const p = setup();
    fireEvent.click(screen.getByRole('button', { name: 'T2' }));
    expect(m.mod).toHaveBeenCalledWith(p.nv, 'a', 't2');
  });
  it('overlay: tissue controls act on the overlay id and skip the global look', () => {
    const bg = { ...makeVolume(), id: 'bg' };
    const ov = { ...makeVolume(), id: 'ov' };
    const nv = { volumes: [bg, ov], updateGLVolume: vi.fn(), drawScene: vi.fn() };
    render(<ContrastPanel nv={nv} volume={ov} path="o.nii" subject="s" name="flair" low={0} high={1} range={{ min: -1000, max: 1500 }}
      onWindow={vi.fn()} onReset={vi.fn()} planningSafe={false} tissueEnabled />);
    fireEvent.click(screen.getByRole('button', { name: /Skin/ }));
    expect(m.set).toHaveBeenCalledWith(nv, 'ov', expect.any(String));
    expect(m.look).toHaveBeenCalledWith(nv, expect.any(String), 'ov');
    fireEvent.click(screen.getByRole('button', { name: 'T2' }));
    expect(m.mod).toHaveBeenCalledWith(nv, 'ov', 't2');
  });
  it('layer that cannot have tissue hides the tissue section', () => {
    m.can.mockReturnValueOnce(false);
    setup();
    expect(screen.queryByRole('button', { name: /Skin/ })).toBeNull();
  });
  it('scalar map with a tiny range: level/width fields show and commit real values', () => {
    const vol = { ...makeVolume(), name: 'sub_AD.nii.gz' };
    const onWindow = vi.fn();
    render(<ContrastPanel nv={{ volumes: [vol], updateGLVolume: vi.fn(), drawScene: vi.fn() }} volume={vol} path="ad.nii" subject="s" name="sub_AD.nii.gz"
      low={0} high={1} range={{ min: 0, max: 0.0034 }} onWindow={onWindow} onReset={vi.fn()} planningSafe tissueEnabled={false} />);
    expect((screen.getByRole('textbox', { name: 'Width' }) as HTMLInputElement).value).toBe('0.0034');
    const w = screen.getByRole('textbox', { name: 'Width' });
    fireEvent.change(w, { target: { value: '0.001' } });
    fireEvent.keyDown(w, { key: 'Enter' });
    const [lo, hi] = onWindow.mock.calls[0];
    expect(hi - lo).toBeCloseTo(0.001 / 0.0034, 2);
  });
});
