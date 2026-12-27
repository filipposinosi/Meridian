import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import StorageUsageButton from './StorageUsage';

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

const usage = {
  subjects: [{ subject_id: 'sub-1', cache_bytes: 2048, tmp_bytes: 0 }],
  total_cache_bytes: 2048,
  total_tmp_bytes: 5 * 1024 * 1024,
};

const openPopover = () => userEvent.click(screen.getByRole('button', { name: 'Storage' }));

describe('StorageUsageButton', () => {
  beforeEach(() => {
    get.mockReset(); post.mockReset();
    get.mockResolvedValue({ data: usage });
    post.mockResolvedValue({ data: {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('does not fetch until opened, then shows per-subject sizes and totals', async () => {
    render(<StorageUsageButton />);
    expect(get).not.toHaveBeenCalled();
    await openPopover();
    expect(await screen.findByText('sub-1')).toBeInTheDocument();
    expect(get.mock.calls[0][0]).toMatch(/\/storage\/usage$/);
    expect(screen.getByText('2 KB', { selector: '.lat-storage__size' })).toBeInTheDocument();
    expect(screen.getByText('5 MB', { selector: 'b' })).toBeInTheDocument();
  });

  it('shows loading while the request is in flight', async () => {
    get.mockReturnValue(new Promise(() => {}));
    render(<StorageUsageButton />);
    await openPopover();
    expect(await screen.findByText('Loading...', { exact: false })).toBeInTheDocument();
  });

  it('shows empty state when nothing is cached', async () => {
    get.mockResolvedValue({ data: { subjects: [], total_cache_bytes: 0, total_tmp_bytes: 0 } });
    render(<StorageUsageButton />);
    await openPopover();
    expect(await screen.findByText('No cached or temp data')).toBeInTheDocument();
    expect(screen.queryByText('Purge cache')).toBeNull();
  });

  it('shows an error and retries', async () => {
    get.mockRejectedValueOnce(new Error('offline'));
    render(<StorageUsageButton />);
    await openPopover();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Failed to load storage usage');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('sub-1')).toBeInTheDocument();
    expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('purge requires confirmation, posts the target, then refreshes', async () => {
    render(<StorageUsageButton />);
    await openPopover();
    await userEvent.click(await screen.findByRole('button', { name: 'Purge cache' }));
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText('Delete cached data for all subjects?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toMatch(/\/storage\/purge$/);
    expect(post.mock.calls[0][1]).toEqual({ targets: ['cache'] });
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('cancel on confirm aborts purge; tmp purge uses tmp target', async () => {
    render(<StorageUsageButton />);
    await openPopover();
    await userEvent.click(await screen.findByRole('button', { name: 'Purge temp' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Purge temp' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.any(String), { targets: ['tmp'] }));
  });

  it('shows purge error', async () => {
    post.mockRejectedValue(new Error('nope'));
    render(<StorageUsageButton />);
    await openPopover();
    await userEvent.click(await screen.findByRole('button', { name: 'Purge cache' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Purge failed');
  });

  it('hover then click fetches usage only once', async () => {
    render(<StorageUsageButton />);
    const btn = screen.getByRole('button', { name: 'Storage' });
    await userEvent.hover(btn);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await userEvent.click(btn);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
