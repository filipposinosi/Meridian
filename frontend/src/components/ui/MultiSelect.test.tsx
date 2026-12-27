import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MultiSelect } from './MultiSelect';

const opts = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
  { value: 'c', label: 'Gamma' },
];

describe('MultiSelect', () => {
  it('renders a multiselectable listbox with selected state and count', () => {
    render(<MultiSelect label="Bundles" options={opts} value={['b']} onChange={() => {}} />);
    const list = screen.getByRole('listbox', { name: 'Bundles' });
    expect(list).toHaveAttribute('aria-multiselectable', 'true');
    expect(screen.getByRole('option', { name: /Beta/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option', { name: /Alpha/ })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText(/1 selected/)).toBeInTheDocument();
  });

  it('adds and removes values via onChange', async () => {
    const onChange = vi.fn();
    render(<MultiSelect label="Bundles" options={opts} value={['b']} onChange={onChange} />);
    await userEvent.click(screen.getByRole('option', { name: /Alpha/ }));
    expect(onChange).toHaveBeenLastCalledWith(['b', 'a']);
    await userEvent.click(screen.getByRole('option', { name: /Beta/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('hides search below threshold, shows above and filters; empty text on no match', async () => {
    const { rerender } = render(<MultiSelect label="L" options={opts} value={[]} onChange={() => {}} />);
    expect(screen.queryByPlaceholderText(/Search/)).not.toBeInTheDocument();
    rerender(<MultiSelect label="L" options={opts} value={[]} onChange={() => {}} searchThreshold={2} emptyText="No hits" selectedText="none chosen" />);
    const search = screen.getByPlaceholderText(/Search/);
    await userEvent.type(search, 'gam');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await userEvent.clear(search);
    await userEvent.type(search, 'xyz');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(/No hits/)).toBeInTheDocument();
    expect(screen.getByText(/none chosen/)).toBeInTheDocument();
  });
});
