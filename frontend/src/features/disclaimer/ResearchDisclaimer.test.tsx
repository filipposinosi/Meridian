import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const updateSetting = vi.fn();
vi.mock('../../contexts/SettingsContext', () => ({ useSettings: () => ({ updateSetting }) }));

import ResearchDisclaimer, { DISCLAIMER_VERSION, disclaimerAccepted } from './ResearchDisclaimer';

describe('ResearchDisclaimer', () => {
  beforeEach(() => { updateSetting.mockReset().mockResolvedValue(undefined); });

  it('needs the box ticked, then records version and time', async () => {
    render(<ResearchDisclaimer open />);
    const accept = screen.getByRole('button', { name: /i agree/i }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox'));
    expect(accept.disabled).toBe(false);
    await userEvent.click(accept);
    await waitFor(() => expect(updateSetting).toHaveBeenCalledWith('general', 'researchDisclaimer',
      expect.objectContaining({ version: DISCLAIMER_VERSION, acceptedAt: expect.any(String) })));
  });

  it('cannot be dismissed with Escape and has no close button', async () => {
    render(<ResearchDisclaimer open />);
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull();
  });

  it('shows an error when saving fails', async () => {
    updateSetting.mockRejectedValue(new Error('down'));
    render(<ResearchDisclaimer open />);
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: /i agree/i }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('treats only a current-version record as accepted', () => {
    expect(disclaimerAccepted(null)).toBe(false);
    expect(disclaimerAccepted({ version: DISCLAIMER_VERSION, acceptedAt: 'x' })).toBe(true);
    expect(disclaimerAccepted({ version: DISCLAIMER_VERSION - 1, acceptedAt: 'x' })).toBe(false);
  });
});
