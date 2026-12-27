import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TractEditorOverlay, { TractEditorTools } from './TractEditorOverlay';

const pane = (axCorSag: number, left = 0) => ({
  axCorSag, rect: { left, top: 0, width: 100, height: 80 }, worldToScreen: null, fovMM: null, topLeftMM: null,
});

function makeApi(over: any = {}): any {
  return {
    editMode: true,
    primitiveType: 'box',
    lineRadius: 10,
    counts: { a: { total: 100, deleted: 20, preview: 5 }, b: { total: 50, deleted: 0, preview: 0 } },
    canUndo: true, canRedo: false,
    activeRect: null, activeLine: null, activePane: null,
    setPrimitiveType: vi.fn(), setLineRadius: vi.fn(), cancelPrimitive: vi.fn(),
    undo: vi.fn(), redo: vi.fn(), resetAll: vi.fn(), exportEdited: vi.fn(),
    beginDraw: vi.fn(), updateDraw: vi.fn(), endDraw: vi.fn(),
    getAllPanes: vi.fn(() => [pane(0), pane(1, 110)]),
    ...over,
  };
}

describe('TractEditorTools', () => {
  it('shows aggregate counts across tracts (total / preview / remaining)', () => {
    render(<TractEditorTools api={makeApi()} />);
    const counts = document.querySelector('.te-counts')!;
    expect(counts.textContent).toBe('150' + '5' + '130');
  });

  it('primitive buttons switch type and reflect pressed state', () => {
    const api = makeApi();
    render(<TractEditorTools api={api} />);
    expect(screen.getByLabelText('Box selection (B)')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByLabelText('Lasso selection (L)'));
    expect(api.setPrimitiveType).toHaveBeenCalledWith('line');
  });

  it('radius slider only for line mode and reports integer value', () => {
    const { rerender } = render(<TractEditorTools api={makeApi()} />);
    expect(screen.queryByRole('slider')).toBeNull();
    const api = makeApi({ primitiveType: 'line' });
    rerender(<TractEditorTools api={api} />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '25' } });
    expect(api.setLineRadius).toHaveBeenCalledWith(25);
    expect(screen.getByText('10px')).toBeInTheDocument();
  });

  it('history buttons honour disabled state and call the api', () => {
    const api = makeApi();
    render(<TractEditorTools api={api} />);
    fireEvent.click(screen.getByTitle('Undo'));
    expect(api.undo).toHaveBeenCalled();
    expect(screen.getByTitle('Redo')).toBeDisabled();
    fireEvent.click(screen.getByTitle('Reset all deletions'));
    expect(api.resetAll).toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Cancel selection (Esc)'));
    expect(api.cancelPrimitive).toHaveBeenCalled();
  });

  it('export uses api.exportEdited unless onExport override is provided', () => {
    const api = makeApi();
    const { rerender } = render(<TractEditorTools api={api} />);
    fireEvent.click(screen.getByTitle(/Export edited tractogram/));
    expect(api.exportEdited).toHaveBeenCalledTimes(1);
    const onExport = vi.fn();
    rerender(<TractEditorTools api={api} onExport={onExport} />);
    fireEvent.click(screen.getByTitle(/Export edited tractogram/));
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(api.exportEdited).toHaveBeenCalledTimes(1);
  });
});

describe('TractEditorOverlay', () => {
  let nv: HTMLCanvasElement;
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const host = document.createElement('div');
    nv = document.createElement('canvas');
    host.appendChild(nv);
    document.body.appendChild(host);
  });

  it('renders nothing without a Niivue canvas', () => {
    const { container } = render(<TractEditorOverlay api={makeApi()} niivueCanvas={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when edit mode is off', () => {
    const { container } = render(<TractEditorOverlay api={makeApi({ editMode: false })} niivueCanvas={nv} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('creates one overlay canvas per Niivue pane plus the tool bar', async () => {
    const { container } = render(<TractEditorOverlay api={makeApi()} niivueCanvas={nv} />);
    await waitFor(() => expect(container.querySelectorAll('canvas.tract-editor-overlay')).toHaveLength(2));
    expect(container.querySelector('canvas[data-pane="axial"]')).toBeInTheDocument();
    expect(container.querySelector('canvas[data-pane="coronal"]')).toBeInTheDocument();
    expect(container.querySelector('.tract-editor-bar')).toBeInTheDocument();
  });

  it('hideBar omits the floating bar', async () => {
    const { container } = render(<TractEditorOverlay api={makeApi()} niivueCanvas={nv} hideBar />);
    await waitFor(() => expect(container.querySelectorAll('canvas.tract-editor-overlay')).toHaveLength(2));
    expect(container.querySelector('.tract-editor-bar')).toBeNull();
  });

  it('pointer down/move/up on a pane forwards pane-local coordinates', async () => {
    const api = makeApi();
    const { container } = render(<TractEditorOverlay api={api} niivueCanvas={nv} />);
    await waitFor(() => expect(container.querySelectorAll('canvas.tract-editor-overlay')).toHaveLength(2));
    const c = container.querySelector('canvas[data-pane="axial"]') as HTMLCanvasElement;
    c.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 80, right: 110, bottom: 100, x: 10, y: 20, toJSON() {} }) as DOMRect;
    (c as any).setPointerCapture = vi.fn();
    (c as any).releasePointerCapture = vi.fn();
    const ev = (type: string, x: number, y: number) =>
      fireEvent(c, Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }), { pointerId: 1 }));
    ev('pointerdown', 40, 50);
    expect(api.beginDraw).toHaveBeenCalledWith(expect.objectContaining({ axCorSag: 0 }), 30, 30);
    ev('pointermove', 60, 70);
    expect(api.updateDraw).toHaveBeenCalledWith(50, 50);
    ev('pointerup', 60, 70);
    expect(api.endDraw).toHaveBeenCalled();
  });

  it('ignores non-primary mouse buttons', async () => {
    const api = makeApi();
    const { container } = render(<TractEditorOverlay api={api} niivueCanvas={nv} />);
    await waitFor(() => expect(container.querySelectorAll('canvas.tract-editor-overlay')).toHaveLength(2));
    const c = container.querySelector('canvas[data-pane="axial"]') as HTMLCanvasElement;
    fireEvent(c, Object.assign(new MouseEvent('pointerdown', { bubbles: true, button: 2 }), { pointerId: 1 }));
    expect(api.beginDraw).not.toHaveBeenCalled();
  });

  it('keyboard shortcuts: Escape cancels, B/L switch primitive; ignored in inputs', async () => {
    const api = makeApi();
    render(<TractEditorOverlay api={api} niivueCanvas={nv} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(api.cancelPrimitive).toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'l' });
    expect(api.setPrimitiveType).toHaveBeenCalledWith('line');
    fireEvent.keyDown(window, { key: 'B' });
    expect(api.setPrimitiveType).toHaveBeenCalledWith('box');
    api.setPrimitiveType.mockClear();
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'l' });
    expect(api.setPrimitiveType).not.toHaveBeenCalled();
  });
});
