import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ResectionPanel } from './ResectionPanel';
import type { UseResectionApi } from './useResection';
import { en } from '../../locales/en';

afterEach(cleanup);
const r = en.resection;

const api = (over: Partial<UseResectionApi> = {}): UseResectionApi => ({ ...base(), ...over });
function base(): UseResectionApi {
  return {
    ready: true, enabled: true, setEnabled: vi.fn(), brushRadiusMm: 10, setBrushRadius: vi.fn(),
    forcePct: 50, setForcePct: vi.fn(), mode: 'derivedVolume', setMode: vi.fn(),
    tool: 'resect', setTool: vi.fn(), pushMode: 'radial', setPushMode: vi.fn(), displaceForcePct: 30, setDisplaceForcePct: vi.fn(),
    hasUndo: true, hasRedo: false, maskedVoxels: 0, undo: vi.fn(), redo: vi.fn(), reset: vi.fn(),
  } as unknown as UseResectionApi;
}

describe('ResectionPanel tools', () => {
  it('Resect shows carve mode and the carve force; Displace button switches the tool', () => {
    const a = api();
    render(<ResectionPanel api={a} />);
    expect(screen.getByRole('button', { name: r.carve })).toBeTruthy();
    expect(screen.queryByRole('button', { name: r.pushSmudge })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: r.toolDisplace }));
    expect(a.setTool).toHaveBeenCalledWith('displace');
  });

  it('Displace shows push mode and its own 1-100 force slider, hides carve controls', () => {
    const a = api({ tool: 'displace', pushMode: 'radial', displaceForcePct: 30 });
    render(<ResectionPanel api={a} />);
    expect(screen.queryByRole('button', { name: r.carve })).toBeNull();
    expect(screen.getByRole('button', { name: r.pushRadial }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: r.pushSmudge }));
    expect(a.setPushMode).toHaveBeenCalledWith('smudge');
    const slider = screen.getByLabelText(new RegExp(r.displaceForce)) as HTMLInputElement;
    expect([slider.min, slider.max, slider.value]).toEqual(['1', '100', '30']);
    fireEvent.change(slider, { target: { value: '65' } });
    expect(a.setDisplaceForcePct).toHaveBeenCalledWith(65);
    expect(screen.getByText(r.dragToDisplace)).toBeTruthy();
  });

  it('undo, redo and reset stay available in both tools', () => {
    const a = api({ tool: 'displace' });
    render(<ResectionPanel api={a} />);
    fireEvent.click(screen.getByRole('button', { name: r.undo }));
    fireEvent.click(screen.getByRole('button', { name: r.reset }));
    expect(a.undo).toHaveBeenCalled();
    expect(a.reset).toHaveBeenCalled();
  });
});
