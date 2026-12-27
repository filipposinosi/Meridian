import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ConnectionBanner from './ConnectionBanner';

const runs = { backendOnline: true, retryBackendNow: vi.fn() };
const settings = { loadError: null as unknown, reloadSettings: vi.fn(async () => {}) };

vi.mock('./RunContext', () => ({ useRuns: () => runs }));
vi.mock('../contexts/SettingsContext', () => ({ useSettings: () => settings }));

describe('ConnectionBanner', () => {
  beforeEach(() => {
    runs.backendOnline = true;
    settings.loadError = null;
    runs.retryBackendNow.mockClear();
    settings.reloadSettings.mockClear();
  });

  it('renders nothing when backend online and settings loaded', () => {
    const { container } = render(<ConnectionBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows offline alert and retries backend', async () => {
    runs.backendOnline = false;
    render(<ConnectionBanner />);
    expect(screen.getByRole('alert')).toHaveTextContent('Backend unreachable');
    await userEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(runs.retryBackendNow).toHaveBeenCalledOnce();
    expect(settings.reloadSettings).not.toHaveBeenCalled();
  });

  it('shows settings error status and reloads settings', async () => {
    settings.loadError = new Error('boom');
    render(<ConnectionBanner />);
    const status = screen.getByRole('status');
    expect(status).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button'));
    expect(settings.reloadSettings).toHaveBeenCalledOnce();
    expect(runs.retryBackendNow).not.toHaveBeenCalled();
  });
});
