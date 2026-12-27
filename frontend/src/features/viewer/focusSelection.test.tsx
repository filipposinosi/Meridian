import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { applyTractFocus, bindCanvasFocusClicks, bindEscapeClear, fadeFactor, fadeRgb, focusRgb } from './focusSelection';
import { FocusChip } from './FocusChip';
import { en } from '../../locales/en';

describe('focusRgb', () => {
  const focus = { path: 'a', id: 5, name: 'x' };
  const back = [1, 1, 1, 1];
  it('keeps the focused label and fades the others toward the background', () => {
    expect(focusRgb(focus, 'a', 5, [10, 20, 30], back)).toEqual([10, 20, 30]);
    expect(focusRgb(focus, 'a', 6, [0, 100, 255], back)).toEqual([204, 224, 255]);
    expect(focusRgb(focus, 'b', 6, [0, 100, 255], back)).toEqual([0, 100, 255]);
    expect(focusRgb(null, 'a', 6, [0, 100, 255], back)).toEqual([0, 100, 255]);
  });
});

describe('fade factor by background luminance', () => {
  it('is 0.8 on light and 0.6 on dark backgrounds, shared by label fade', () => {
    expect(fadeFactor([0.97, 0.97, 0.98, 1])).toBe(0.8);
    expect(fadeFactor([0.06, 0.07, 0.09, 1])).toBe(0.6);
    expect(fadeRgb([100, 100, 100], [1, 1, 1])).toEqual([224, 224, 224]);
    expect(fadeRgb([100, 100, 100], [0, 0, 0])).toEqual([40, 40, 40]);
  });
});

describe('applyTractFocus', () => {
  type M = { fiberColor: string; rgba255: Uint8Array };
  const setup = () => {
    const meshes: Record<string, M> = {
      a: { fiberColor: 'fixed', rgba255: new Uint8Array([255, 0, 0, 255]) },
      b: { fiberColor: 'Local', rgba255: new Uint8Array([0, 200, 100, 255]) },
    };
    const paint = vi.fn((m: M, l: { fiberColor: string; rgba255: Uint8Array }) => { m.fiberColor = l.fiberColor; m.rgba255 = l.rgba255; });
    return { meshes, saved: new Map(), paint };
  };
  const back = [0.1, 0.1, 0.1, 1];
  it('blends others toward the (dark) background and restores the exact colour state', () => {
    const { meshes, saved, paint } = setup();
    applyTractFocus(meshes, 'a', saved, back, paint);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(Array.from(meshes.a.rgba255)).toEqual([255, 0, 0, 255]);
    expect(meshes.b.fiberColor).toBe('fixed');
    expect(Array.from(meshes.b.rgba255)).toEqual([Math.round(0 + (25.5 - 0) * 0.6), Math.round(200 + (25.5 - 200) * 0.6), Math.round(100 + (25.5 - 100) * 0.6), 255]);
    applyTractFocus(meshes, null, saved, back, paint);
    expect(meshes.b.fiberColor).toBe('Local');
    expect(Array.from(meshes.b.rgba255)).toEqual([0, 200, 100, 255]);
    expect(saved.size).toBe(0);
  });
  it('composes raw -> ghost -> focus and restores exactly when both clear', () => {
    const { meshes, saved, paint } = setup();
    const ghostOnly = (() => { const g = setup(); applyTractFocus(g.meshes, null, g.saved, back, g.paint, new Set(['b'])); return Array.from(g.meshes.b.rgba255); })();
    expect(ghostOnly).not.toEqual([0, 200, 100, 255]);
    expect(Array.from(meshes.a.rgba255)).toEqual([255, 0, 0, 255]);
    applyTractFocus(meshes, 'a', saved, back, paint, new Set(['b']));
    const twice = fadeRgb(fadeRgb([0, 200, 100], back), back);
    expect(Array.from(meshes.b.rgba255).slice(0, 3)).toEqual(twice);
    expect(Array.from(meshes.a.rgba255)).toEqual([255, 0, 0, 255]);
    // un-ghost while focus stays: recomputed from raw, single dim
    applyTractFocus(meshes, 'a', saved, back, paint, new Set());
    expect(Array.from(meshes.b.rgba255).slice(0, 3)).toEqual(fadeRgb([0, 200, 100], back));
    // ghost the focused tract: it dims once even though focus keeps it
    applyTractFocus(meshes, 'a', saved, back, paint, new Set(['a']));
    expect(Array.from(meshes.a.rgba255).slice(0, 3)).toEqual(fadeRgb([255, 0, 0], back));
    applyTractFocus(meshes, null, saved, back, paint, new Set());
    expect(meshes.b.fiberColor).toBe('Local');
    expect(Array.from(meshes.b.rgba255)).toEqual([0, 200, 100, 255]);
    expect(Array.from(meshes.a.rgba255)).toEqual([255, 0, 0, 255]);
    expect(saved.size).toBe(0);
  });
  it('refocusing restores before refading', () => {
    const { meshes, saved, paint } = setup();
    applyTractFocus(meshes, 'a', saved, back, paint);
    applyTractFocus(meshes, 'b', saved, back, paint);
    expect(meshes.b.fiberColor).toBe('Local');
    expect(Array.from(meshes.b.rgba255)).toEqual([0, 200, 100, 255]);
    expect(meshes.a.fiberColor).toBe('fixed');
    expect(meshes.a.rgba255[0]).not.toBe(255);
    applyTractFocus(meshes, null, saved, back, paint);
    expect(Array.from(meshes.a.rgba255)).toEqual([255, 0, 0, 255]);
  });
});

describe('applyTractFocus after a recolour', () => {
  it('a recoloured ghosted tract stays ghosted in the new colour, and clear keeps the new colour', () => {
    const back = [0.1, 0.1, 0.1, 1];
    type L = { fiberColor: string; rgba255: Uint8Array };
    const m: L = { fiberColor: 'fixed', rgba255: new Uint8Array([255, 0, 0, 255]) };
    const saved: Map<string, L> = new Map();
    const paint = vi.fn((x: L, l: L) => { x.fiberColor = l.fiberColor; x.rgba255 = l.rgba255; });
    applyTractFocus({ t: m }, null, saved, back, paint, new Set(['t']));
    // recolour: the raw look goes back on the mesh and is forgotten (SubjectRecap.forgetFocusLook), then the new colour is painted
    const raw = saved.get('t')!;
    m.fiberColor = raw.fiberColor; m.rgba255 = raw.rgba255; saved.delete('t');
    m.rgba255 = new Uint8Array([0, 0, 255, 255]);
    applyTractFocus({ t: m }, null, saved, back, paint, new Set(['t']));
    expect(Array.from(m.rgba255).slice(0, 3)).toEqual(fadeRgb([0, 0, 255], back));
    applyTractFocus({ t: m }, null, saved, back, paint, new Set());
    expect(Array.from(m.rgba255)).toEqual([0, 0, 255, 255]);
  });
  it('paints nothing when the look is unchanged', () => {
    const m = { fiberColor: 'fixed', rgba255: new Uint8Array([1, 2, 3, 255]) };
    const paint = vi.fn();
    const saved = new Map();
    applyTractFocus({ t: m }, null, saved, [1, 1, 1, 1], paint);
    expect(paint).not.toHaveBeenCalled();
  });
});

describe('bindEscapeClear', () => {
  const make = (active = true, popover = false) => {
    const clear = vi.fn();
    const off = bindEscapeClear(document, { isActive: () => active, popoverOpen: () => popover, clear });
    return { clear, off };
  };
  it('Escape clears', () => {
    const { clear, off } = make();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(clear).toHaveBeenCalledTimes(1);
    off();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(clear).toHaveBeenCalledTimes(1);
  });
  it('ignored in an input, with a popover open, or when idle', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const a = make();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(a.clear).not.toHaveBeenCalled();
    a.off();
    const b = make(true, true);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(b.clear).not.toHaveBeenCalled();
    b.off();
    const c = make(false);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(c.clear).not.toHaveBeenCalled();
    c.off();
    input.remove();
  });
});

describe('bindCanvasFocusClicks', () => {
  const setup = (toolActive = false) => {
    const canvas = document.createElement('canvas');
    const onClick = vi.fn();
    const onDoubleClick = vi.fn();
    bindCanvasFocusClicks(canvas, { toolActive: () => toolActive, onClick, onDoubleClick });
    return { canvas, onClick, onDoubleClick };
  };
  it('fires for a still primary click only', () => {
    const { canvas, onClick } = setup();
    fireEvent.mouseDown(canvas, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 11, clientY: 10 });
    expect(onClick).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(canvas, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 40, clientY: 10 });
    fireEvent.mouseDown(canvas, { button: 2, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(canvas, { button: 2, clientX: 10, clientY: 10 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });
  it('is inert while a tool is active', () => {
    const { canvas, onClick, onDoubleClick } = setup(true);
    fireEvent.mouseDown(canvas, { button: 0 });
    fireEvent.mouseUp(canvas, { button: 0 });
    fireEvent.doubleClick(canvas);
    expect(onClick).not.toHaveBeenCalled();
    expect(onDoubleClick).not.toHaveBeenCalled();
  });
});

describe('FocusChip', () => {
  it('shows the name and clears via the button', () => {
    const onClear = vi.fn();
    render(<FocusChip name="Left-Hippocampus" onClear={onClear} />);
    expect(screen.getByText('Left-Hippocampus')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: en.subjectRecap.focusClear }));
    expect(onClear).toHaveBeenCalled();
  });
});
