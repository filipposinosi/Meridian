import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Popover } from './Popover';

function setup(props: Partial<React.ComponentProps<typeof Popover>> = {}) {
  const onClose = vi.fn();
  const anchor = document.createElement(`button`);
  document.body.appendChild(anchor);
  const utils = render(
    <Popover open anchorEl={anchor} onClose={onClose} {...props}>
      <div>pop content</div>
    </Popover>,
  );
  return { onClose, anchor, ...utils };
}

describe('Popover', () => {
  it('renders children in a portal on document.body when open', () => {
    const { container } = setup();
    expect(screen.getByText(/pop content/)).toBeInTheDocument();
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when closed', () => {
    setup({ open: false });
    expect(screen.queryByText(/pop content/)).not.toBeInTheDocument();
  });

  it('renders nothing without an anchor element', () => {
    setup({ anchorEl: null });
    expect(screen.queryByText(/pop content/)).not.toBeInTheDocument();
  });

  it('closes on Escape', () => {
    const { onClose } = setup();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on outside mousedown but not on inside or anchor mousedown', () => {
    const { onClose, anchor } = setup();
    fireEvent.mouseDown(screen.getByText(/pop content/));
    fireEvent.mouseDown(anchor);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('positions below anchor by default and above for placement=top', () => {
    const { anchor, unmount } = setup();
    anchor.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 30, right: 80, width: 50, height: 20, x: 30, y: 100, toJSON() {} });
    unmount();
    const { rerender } = render(<Popover open anchorEl={anchor} onClose={() => {}} className="x">c1</Popover>);
    const el = screen.getByText(/c1/);
    expect(el.style.top).toBe('126px');
    expect(el.style.left).toBe('30px');
    rerender(<Popover open anchorEl={anchor} onClose={() => {}} placement="top">c1</Popover>);
    expect(screen.getByText(/c1/).style.bottom).toBe(`${window.innerHeight - 100 + 6}px`);
  });

  it('exposes a drag handle that floats on drag and snaps back on double click', () => {
    setup();
    const handle = screen.getByRole('button', { name: 'Drag popover' });
    const pop = handle.parentElement as HTMLElement;
    expect(pop).not.toHaveClass('is-floating');
    fireEvent.mouseDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(window, { clientX: 40, clientY: 40 });
    fireEvent.mouseUp(window);
    expect(pop).toHaveClass('is-floating');
    fireEvent.doubleClick(handle);
    expect(pop).not.toHaveClass('is-floating');
  });
});
