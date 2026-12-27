import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { NotificationProvider, useNotifications } from './Notifications';

vi.mock('motion/react', () => {
  const motion = new Proxy({}, {
    get: (_t, tag: string) =>
      React.forwardRef(({ layout, initial, animate, exit, transition, ...rest }: any, ref) =>
        React.createElement(tag, { ...rest, ref })),
  });
  return { motion, AnimatePresence: ({ children }: any) => <>{children}</> };
});
vi.mock('@iconify/react/offline', () => ({ Icon: () => null }));

let api: ReturnType<typeof useNotifications>;
function Probe() {
  api = useNotifications();
  return null;
}
const setup = () => render(<NotificationProvider><Probe /></NotificationProvider>);

describe('Notifications', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('pushes notifications with type class', () => {
    setup();
    act(() => {
      api.addNotification('saved', 'success');
      api.addNotification('broke', 'error');
    });
    expect(screen.getByText(/^saved$/).closest('.notification')).toHaveClass('notification-success');
    expect(screen.getByText(/^broke$/).closest('.notification')).toHaveClass('notification-error');
  });

  it('dismisses via the close button', () => {
    setup();
    act(() => api.addNotification('hello', 'info'));
    fireEvent.click(document.querySelector('.notification-close')!);
    expect(screen.queryByText(/^hello$/)).not.toBeInTheDocument();
  });

  it('auto-dismisses after the default 5s', () => {
    setup();
    act(() => api.addNotification('bye', 'warning'));
    act(() => { vi.advanceTimersByTime(4999); });
    expect(screen.getByText(/^bye$/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText(/^bye$/)).not.toBeInTheDocument();
  });

  it('honours a custom duration and dismisses independently', () => {
    setup();
    act(() => {
      api.addNotification('quick', 'info', 1000);
      api.addNotification('slow', 'info', 3000);
    });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByText(/^quick$/)).not.toBeInTheDocument();
    expect(screen.getByText(/^slow$/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.queryByText(/^slow$/)).not.toBeInTheDocument();
  });

  it('useNotifications throws outside a provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Probe />)).toThrow(/NotificationProvider/);
    spy.mockRestore();
  });
});
