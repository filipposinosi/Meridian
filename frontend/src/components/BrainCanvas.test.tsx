import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import BrainCanvas from './BrainCanvas';

let ctx: any;
let roCallbacks: Array<() => void>;
let roDisconnect: ReturnType<typeof vi.fn>;
let reduced: boolean;

beforeEach(() => {
  reduced = false;
  roCallbacks = [];
  roDisconnect = vi.fn();
  // Any method call on the 2D context is a recorded no-op.
  const calls: Record<string, number> = {};
  ctx = new Proxy({ calls }, {
    get(target: any, prop: string) {
      if (prop in target) return target[prop];
      return (...args: any[]) => {
        calls[prop] = (calls[prop] || 0) + 1;
        if (prop === 'createRadialGradient') return { addColorStop: () => {} };
        return args[0];
      };
    },
    set(target: any, prop: string, value: any) { target[prop] = value; return true; },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx);
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduced && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { roCallbacks.push(cb); }
    observe() {}
    disconnect() { roDisconnect(); }
  });
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => { vi.restoreAllMocks(); });

describe('BrainCanvas', () => {
  it('renders an aria-hidden canvas with the class name merged', () => {
    const { container } = render(<BrainCanvas className="extra" />);
    const c = container.querySelector('canvas')!;
    expect(c).toHaveClass('brain-canvas', 'extra');
    expect(c).toHaveAttribute('aria-hidden', 'true');
  });

  it('sizes the canvas to its parent (DPR capped at 2) and schedules an animation loop', () => {
    vi.stubGlobal('devicePixelRatio', 3);
    const { container } = render(<div><BrainCanvas /></div>);
    const c = container.querySelector('canvas')!;
    const w = window.innerWidth, h = window.innerHeight; // jsdom parent has no layout
    expect(c.width).toBe(w * 2);
    expect(c.height).toBe(h * 2);
    expect(c.style.width).toBe(`${w}px`);
    expect(requestAnimationFrame).toHaveBeenCalled();
    expect(ctx.calls.clearRect).toBeUndefined(); // nothing drawn until a frame fires
  });

  it('animation frame draws edges and nodes', () => {
    let frame: ((t: number) => void) | undefined;
    (requestAnimationFrame as any).mockImplementation((cb: any) => { frame = cb; return 1; });
    render(<BrainCanvas />);
    frame!(performance.now() + 4000);
    expect(ctx.calls.clearRect).toBe(1);
    expect(ctx.calls.arc).toBeGreaterThan(50); // ~130 nodes x (halo + core + highlight)
    expect(ctx.calls.stroke).toBeGreaterThan(0);
    expect(ctx.calls.createRadialGradient).toBeGreaterThan(0);
  });

  it('prefers-reduced-motion renders one static frame without starting a loop', () => {
    reduced = true;
    render(<BrainCanvas />);
    expect(ctx.calls.clearRect).toBe(1);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('resize rebuilds the scene, and unmount disconnects the observer and cancels animation', () => {
    const { unmount } = render(<BrainCanvas />);
    const before = (requestAnimationFrame as any).mock.calls.length;
    roCallbacks[0]();
    expect((requestAnimationFrame as any).mock.calls.length).toBe(before + 1);
    unmount();
    expect(roDisconnect).toHaveBeenCalled();
    expect(cancelAnimationFrame).toHaveBeenCalled();
  });

  it('does nothing when 2D context is unavailable', () => {
    (HTMLCanvasElement.prototype.getContext as any).mockImplementation(() => null);
    const { container } = render(<BrainCanvas />);
    expect(container.querySelector('canvas')).toBeInTheDocument();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });
});
