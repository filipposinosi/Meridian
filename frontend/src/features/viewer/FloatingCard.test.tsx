import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FloatingCard, clampCardWidth } from './FloatingCard';
import type { ComponentProps } from 'react';
import { en } from '../../locales/en';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  clear: () => store.clear(),
});
beforeEach(() => store.clear());
afterEach(cleanup);

const card = (p: Partial<ComponentProps<typeof FloatingCard>> = {}) => (
  <FloatingCard open onClose={() => {}} title="CST_L" {...p}><p>x</p></FloatingCard>
);

describe('FloatingCard', () => {
  it('clamps width between 280px and half the viewer', () => {
    expect(clampCardWidth(100, 1200)).toBe(280);
    expect(clampCardWidth(900, 1200)).toBe(600);
    expect(clampCardWidth(400, 1200)).toBe(400);
    expect(clampCardWidth(900, 400)).toBe(280);
  });

  it('resizes by keyboard within the clamp and persists the width', () => {
    render(card());
    const sep = screen.getByRole('separator');
    fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(localStorage.getItem('recap-card-width')).toBe('284');
    for (let i = 0; i < 40; i++) fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(localStorage.getItem('recap-card-width')).toBe('280');
  });

  it('cycles full, half, collapsed, persists, and exposes aria-expanded', () => {
    const { container } = render(card());
    const btn = screen.getByRole('button', { name: en.subjectRecap.cardHeight });
    const el = container.firstElementChild!;
    expect(el.getAttribute('data-state')).toBe('full');
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(btn);
    expect(el.getAttribute('data-state')).toBe('half');
    fireEvent.click(btn);
    expect(el.getAttribute('data-state')).toBe('collapsed');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem('recap-card-state')).toBe('collapsed');
    fireEvent.click(btn);
    expect(el.getAttribute('data-state')).toBe('full');
  });

  it('restores persisted state and width', () => {
    localStorage.setItem('recap-card-state', 'half');
    localStorage.setItem('recap-card-width', '420');
    const { container } = render(card());
    expect(container.firstElementChild!.getAttribute('data-state')).toBe('half');
    expect((container.firstElementChild as HTMLElement).style.width).toBe('420px');
  });

  it('commits the width when the drag is cancelled', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { cb(0); return 1; });
    render(card());
    const sep = screen.getByRole('separator');
    fireEvent(sep, new MouseEvent('pointermove', { bubbles: true, buttons: 1, clientX: -100 }));
    fireEvent.pointerCancel(sep);
    raf.mockRestore();
    expect(localStorage.getItem('recap-card-width')).toBe('280');
  });

  it('clamps only the rendered width to half the viewer and keeps the stored preference', () => {
    localStorage.setItem('recap-card-width', '900');
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1000, right: 1000 } as DOMRect);
    const { container } = render(card());
    rect.mockRestore();
    expect((container.querySelector('.floating-card') as HTMLElement).style.width).toBe('500px');
    expect(localStorage.getItem('recap-card-width')).toBe('900');
  });

  it('defaults to 300px wide', () => {
    const { container } = render(card());
    expect((container.firstElementChild as HTMLElement).style.width).toBe('300px');
  });

  it('shows the title, meta and a close button that calls onClose', () => {
    const onClose = vi.fn();
    render(card({ onClose, meta: 'processed/tracts/CST_L.tck', dot: 'rgb(1,2,3)' }));
    expect(screen.getByRole('heading', { name: 'CST_L' })).toBeTruthy();
    expect(screen.getByText('processed/tracts/CST_L.tck')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: en.subjectRecap.inspector.close }));
    expect(onClose).toHaveBeenCalled();
  });

  it('is hidden with no children mounted when closed, and never reserves canvas room', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const { container, rerender } = render(card(), { container: host });
    expect(host.style.getPropertyValue('--card-w')).toBe('');
    rerender(card({ open: false }));
    expect((container.firstElementChild as HTMLElement).hidden).toBe(true);
    expect(screen.queryByText('x')).toBeNull();
    expect(host.style.getPropertyValue('--card-w')).toBe('');
    host.remove();
  });
});
