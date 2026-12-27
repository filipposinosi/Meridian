import { describe, expect, it, vi, type Mock } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ExportPopover } from './ExportPopover';

function setup(over: Partial<React.ComponentProps<typeof ExportPopover>> = {}) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  const props = {
    open: true, anchorEl: anchor, onClose: vi.fn(), tractCount: 2, surfaceCount: 1,
    formats: new Set(['tck']), onFormatsChange: vi.fn(), volumeMode: 'mesh', onVolumeModeChange: vi.fn(),
    meshFormat: 'stl', onMeshFormatChange: vi.fn(), onExport: vi.fn(), ...over,
  };
  render(<ExportPopover {...props} />);
  return props;
}

describe('ExportPopover', () => {
  it('toggles tract formats and picks a layer mode', () => {
    const p = setup();
    expect(screen.getByTestId('export-fmt-tck')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('export-fmt-trk'));
    expect([...(p.onFormatsChange as Mock).mock.calls[0][0]].sort()).toEqual(['tck', 'trk']);
    fireEvent.click(screen.getByTestId('export-mode-dicom'));
    expect(p.onVolumeModeChange).toHaveBeenCalledWith('dicom');
  });

  it('blocks export with tracts but no format', () => {
    setup({ formats: new Set() });
    expect(screen.getAllByRole('button').find(b => b.textContent === 'Export')).toBeDisabled();
  });
});
