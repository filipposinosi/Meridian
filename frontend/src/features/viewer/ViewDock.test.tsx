import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ViewDock } from './ViewDock';
import { animateView, VIEW_PRESETS } from './cameraViews';
import { en } from '../../locales/en';

vi.mock('./cameraViews', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cameraViews')>()),
  animateView: vi.fn(() => () => {}),
}));

const frames = new Map<number, FrameRequestCallback>();
let nextId = 1;

const fakeNv = () => {
  const canvas = document.createElement('canvas');
  return {
    canvas,
    scene: { renderAzimuth: 110, renderElevation: 10 },
    setRenderAzimuthElevation: vi.fn(),
  } as any;
};

beforeEach(() => {
  vi.mocked(animateView).mockClear();
  frames.clear();
  nextId = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { const id = nextId++; frames.set(id, cb); return id; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const setup = (nv: any = fakeNv(), home: { azimuth: number; elevation: number } | null = { azimuth: 110, elevation: 10 }) => {
  const getHomeView = vi.fn(() => home);
  render(<ViewDock nv={nv} getHomeView={getHomeView} />);
  return { nv, getHomeView };
};

const label = (key: keyof typeof en.viewer.viewDock) => en.viewer.viewDock[key];
const openViews = () => userEvent.click(screen.getByRole('button', { name: label('views') }));

describe('ViewDock', () => {
  it.each([
    ['left', 'left'], ['right', 'right'], ['top', 'top'], ['bottom', 'bottom'], ['front', 'front'], ['back', 'back'],
  ] as const)('clicking %s tweens the camera to its preset', async (key, presetId) => {
    const { nv } = setup();
    await openViews();
    await userEvent.click(screen.getByRole('button', { name: label(key) }));
    expect(animateView).toHaveBeenCalledWith(nv, VIEW_PRESETS[presetId]);
  });

  it('Reset tweens back to the captured home view', async () => {
    const { nv, getHomeView } = setup(fakeNv(), { azimuth: 110, elevation: 10 });
    await userEvent.click(screen.getByRole('button', { name: label('reset') }));
    expect(getHomeView).toHaveBeenCalled();
    expect(animateView).toHaveBeenCalledWith(nv, { azimuth: 110, elevation: 10 });
  });

  it('Reset does nothing when no home view was captured', async () => {
    setup(fakeNv(), null);
    await userEvent.click(screen.getByRole('button', { name: label('reset') }));
    expect(animateView).not.toHaveBeenCalled();
  });

  it('the auto-rotate toggle reflects its state in aria-pressed', async () => {
    setup();
    const toggle = screen.getByRole('button', { name: label('autoRotate') });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('a pointerdown on the 3D canvas stops the rotation', async () => {
    const { nv } = setup();
    const toggle = screen.getByRole('button', { name: label('autoRotate') });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.pointerDown(nv.canvas);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(frames.size).toBe(0);
  });

  it('clicking a view stops the rotation', async () => {
    setup();
    const toggle = screen.getByRole('button', { name: label('autoRotate') });
    await userEvent.click(toggle);
    await openViews();
    await userEvent.click(screen.getByRole('button', { name: label('front') }));
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(frames.size).toBe(0);
  });

  it('a changed viewer clears the pressed state, so the next click starts a spin', async () => {
    const first = fakeNv();
    const getHomeView = vi.fn(() => null);
    const { rerender } = render(<ViewDock nv={first} getHomeView={getHomeView} />);
    const toggle = screen.getByRole('button', { name: label('autoRotate') });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    rerender(<ViewDock nv={fakeNv()} getHomeView={getHomeView} />);
    expect(screen.getByRole('button', { name: label('autoRotate') })).toHaveAttribute('aria-pressed', 'false');
    expect(frames.size).toBe(0);
  });

  it('is inert until the viewer exists', () => {
    setup(null);
    for (const key of ['views', 'reset', 'autoRotate'] as const) {
      expect(screen.getByRole('button', { name: label(key) })).toBeDisabled();
    }
  });

  it('the view letters sit in one popover that closes on pick, Escape and outside click', async () => {
    setup();
    expect(screen.queryByRole('button', { name: label('left') })).toBeNull();
    await openViews();
    expect(screen.getByRole('button', { name: label('views') })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: label('views') }).hasAttribute('data-tooltip')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: label('left') }));
    expect(screen.queryByRole('button', { name: label('left') })).toBeNull();
    await openViews();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: label('views') }));
    expect(screen.getByRole('button', { name: label('views') }).getAttribute('data-tooltip')).toBe(label('views'));
    expect(screen.queryByRole('button', { name: label('left') })).toBeNull();
    await openViews();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('button', { name: label('left') })).toBeNull();
  });
});
