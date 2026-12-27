import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { ImportPopover } from './ImportPopover';

vi.mock('axios');

function setup(onImported = vi.fn()) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  render(<ImportPopover open anchorEl={anchor} onClose={vi.fn()} subject="s1" onImported={onImported} />);
  return onImported;
}

afterEach(() => {
  delete (window as any).electron;
  vi.resetAllMocks();
});

describe('ImportPopover', () => {
  it('renders the four options with extension hints; DICOM is disabled outside Electron', () => {
    setup();
    for (const k of ['layer', 'dicom', 'tract', 'mesh']) expect(screen.getByTestId(`import-${k}`)).toBeInTheDocument();
    expect(screen.getByTestId('import-dicom')).toBeDisabled();
    expect(screen.getByTestId('import-layer')).toBeEnabled();
    expect(screen.getByText(/\.tck/)).toBeInTheDocument();
  });

  it('uses the native dialog in Electron and posts the chosen paths', async () => {
    const selectImport = vi.fn(async () => ['/x/a.nii.gz']);
    (window as any).electron = { selectImport };
    (axios.post as any).mockResolvedValue({ data: { imported: [{ path: 'processed/imported/layers/a.nii.gz', kind: 'layer' }], errors: [] } });
    const onImported = setup();
    expect(screen.getByTestId('import-dicom')).toBeEnabled();
    fireEvent.click(screen.getByTestId('import-layer'));
    await waitFor(() => expect(onImported).toHaveBeenCalledWith([{ path: 'processed/imported/layers/a.nii.gz', kind: 'layer' }]));
    expect(selectImport).toHaveBeenCalledWith({ kind: 'layer' });
    expect((axios.post as any).mock.calls[0][1]).toEqual({ paths: ['/x/a.nii.gz'], kind: 'layer' });
  });

  it('shows per-file errors', async () => {
    (window as any).electron = { selectImport: async () => ['/x/bad.obj'] };
    (axios.post as any).mockResolvedValue({ data: { imported: [], errors: [{ path: '/x/bad.obj', error: 'File not found' }] } });
    setup();
    fireEvent.click(screen.getByTestId('import-mesh'));
    expect(await screen.findByRole('alert')).toHaveTextContent('bad.obj');
    expect(screen.getByRole('alert')).toHaveTextContent('File not found');
  });
});
