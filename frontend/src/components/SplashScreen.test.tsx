import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SplashScreen from './SplashScreen';

vi.mock('./BrainCanvas', () => ({ BrainCanvas: () => null }));

describe('SplashScreen', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
  });
  afterEach(() => vi.useRealTimers());

  it('dismisses even when the parent re-renders with a new onDismiss every 500ms', () => {
    const dismissed = vi.fn();
    const { rerender, container } = render(<SplashScreen isVisible onDismiss={() => dismissed()} />);
    for (let i = 0; i < 20; i++) {
      act(() => { vi.advanceTimersByTime(500); });
      rerender(<SplashScreen isVisible onDismiss={() => dismissed()} />);
    }
    expect(dismissed).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.splash-screen')).toBeNull();
    expect(sessionStorage.getItem('meridian_splash_shown')).toBe('true');
  });
});
