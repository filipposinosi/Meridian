import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from './Modal';

describe('Modal', () => {
  it('renders nothing when closed', () => {
    render(<Modal isOpen={false} onClose={() => {}} title="T">body</Modal>);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders an accessible dialog labelled by its title, with body and footer', () => {
    render(<Modal isOpen onClose={() => {}} title="Settings" footer={<span>foot</span>}>body text</Modal>);
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText(/body text/)).toBeInTheDocument();
    expect(screen.getByText(/foot/)).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('uses ariaLabel when there is no title', () => {
    render(<Modal isOpen onClose={() => {}} ariaLabel="Custom label" showCloseButton={false}>x</Modal>);
    expect(screen.getByRole('dialog', { name: 'Custom label' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('calls onClose on Escape, close button and overlay click, but not on content click', async () => {
    const onClose = vi.fn();
    render(<Modal isOpen onClose={onClose} title="T"><p>inner</p></Modal>);
    await userEvent.click(screen.getByText(/inner/));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button'));
    expect(onClose).toHaveBeenCalledTimes(2);
    await userEvent.click(screen.getByRole('dialog').parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('moves focus into the dialog and restores overflow on unmount', () => {
    const { unmount } = render(<Modal isOpen onClose={() => {}} title="T">x</Modal>);
    expect(screen.getByRole('dialog')).toHaveFocus();
    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('traps Tab focus between first and last focusable elements', async () => {
    render(
      <Modal isOpen onClose={() => {}} title="T" showCloseButton={false}>
        <button>one</button>
        <button>two</button>
      </Modal>,
    );
    const one = screen.getByRole('button', { name: 'one' });
    const two = screen.getByRole('button', { name: 'two' });
    // jsdom has no layout: offsetParent is null, so force it for the visibility filter
    for (const el of [one, two]) Object.defineProperty(el, 'offsetParent', { get: () => document.body });
    two.focus();
    await userEvent.tab();
    expect(one).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(two).toHaveFocus();
  });
});
