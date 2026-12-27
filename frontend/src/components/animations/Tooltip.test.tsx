// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import Tooltip from './Tooltip';

afterEach(cleanup);

describe('Tooltip', () => {
  it('shows on keyboard focus immediately, describes the child, and adds no role=button wrapper', () => {
    render(<Tooltip content="Needs a subject"><button>Run</button></Tooltip>);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.focus(screen.getByRole('button'));
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('Needs a subject');
    expect(tip.id).toBeTruthy();
    expect(screen.getByRole('button').parentElement?.getAttribute('aria-describedby')).toBe(tip.id);
  });
});
