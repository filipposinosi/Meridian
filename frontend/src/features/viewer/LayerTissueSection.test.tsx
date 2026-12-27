import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LayerTissueSection } from './LayerTissueSection';

vi.mock('./renderPresets', () => ({
  getLayerTissue: () => ({ preset: null, modality: null, detected: { modality: 'mri' } }),
  setLayerTissuePreset: vi.fn(() => true),
  canLayerHaveTissue: () => true,
}));
vi.mock('../../lib/cineProgram', () => ({ refreshCineLayers: vi.fn() }));
vi.mock('./tissuePersist', () => ({ saveTissue: vi.fn() }));
vi.mock('./TransferFunctionEditor', () => ({ TransferFunctionEditor: () => null }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

afterEach(() => cleanup());

const base = { nv: {}, volume: { id: 'a' }, subject: 's', path: 'p.nii.gz', planningSafe: false };
const hint = /No brain mask found/;

describe('LayerTissueSection gate hint', () => {
  it('shows the hint and skull-strip button when the mask is missing', () => {
    const onSkullStrip = vi.fn();
    render(<LayerTissueSection {...base} gateMissing onSkullStrip={onSkullStrip} />);
    expect(screen.getByText(hint)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skull strip for clean isolation' }));
    expect(onSkullStrip).toHaveBeenCalledTimes(1);
  });

  it('disables the button with the reason when SynthStrip is unavailable', () => {
    render(<LayerTissueSection {...base} gateMissing onSkullStrip={vi.fn()} skullStripDisabledReason="SynthStrip missing" />);
    const b = screen.getByRole('button', { name: 'Skull strip for clean isolation' }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe('SynthStrip missing');
  });

  it('notes the confinement when the mask is bound', () => {
    render(<LayerTissueSection {...base} gateBound />);
    expect(screen.getByText(/Confined to the brain mask/)).toBeTruthy();
    cleanup();
    render(<LayerTissueSection {...base} gateBound planningSafe />);
    expect(screen.queryByText(/Confined to the brain mask/)).toBeNull();
  });

  it('names the mask file that gates the layer', () => {
    render(<LayerTissueSection {...base} gateBound gateMask="processed/skullstrip/sub-1_T1w_desc-brainmask.nii.gz" />);
    expect(screen.getByText('sub-1_T1w_desc-brainmask.nii.gz')).toBeTruthy();
  });

  it('is hidden otherwise', () => {
    render(<LayerTissueSection {...base} onSkullStrip={vi.fn()} />);
    expect(screen.queryByText(hint)).toBeNull();
  });
});
