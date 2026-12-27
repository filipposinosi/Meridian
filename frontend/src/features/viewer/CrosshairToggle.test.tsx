import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CrosshairToggle } from './CrosshairToggle';
import { tileCrossLines } from './slicePlanes3D';

const mkNv = () => ({ setCrosshairWidth: vi.fn(), setCrosshairColor: vi.fn() });

describe('CrosshairToggle', () => {
  it('keeps NiiVue crosshair off and reports toggles', async () => {
    const nv = mkNv();
    const onChange = vi.fn();
    render(<CrosshairToggle nv={nv} on={false} onChange={onChange} />);
    expect(nv.setCrosshairWidth).toHaveBeenLastCalledWith(0);
    const btn = screen.getByRole('button');
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(btn);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('renders nothing without a viewer', () => {
    const { container } = render(<CrosshairToggle nv={null} on onChange={() => {}} />);
    expect(container.querySelector('button')).toBeNull();
  });
});

describe('tileCrossLines', () => {
  const tile = (axCorSag: number) => ({ axCorSag, leftTopWidthHeight: [100, 0, 200, 100], leftTopMM: [-100, -50], fovMM: [200, 100] });

  it('colours each line by the plane it is', () => {
    expect(tileCrossLines(tile(0), [0, 0, 0]).map(l => l.axis)).toEqual(['sagittal', 'coronal']);
    expect(tileCrossLines(tile(1), [0, 0, 0]).map(l => l.axis)).toEqual(['sagittal', 'axial']);
    expect(tileCrossLines(tile(2), [0, 0, 0]).map(l => l.axis)).toEqual(['coronal', 'axial']);
  });

  it('maps mm to tile pixels with y up', () => {
    const [v, h] = tileCrossLines(tile(1), [50, 999, 25]); // coronal: x = mm[0], y = mm[2]
    expect(v.x0).toBe(100 + (150 / 200) * 200);
    expect(h.y0).toBe(100 - (75 / 100) * 100);
  });

  it('ignores 3D/invalid tiles', () => {
    expect(tileCrossLines(tile(4), [0, 0, 0])).toEqual([]);
  });
});
