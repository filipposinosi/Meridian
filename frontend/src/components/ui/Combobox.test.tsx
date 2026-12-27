import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Combobox, type ComboOption } from './Combobox';

const options: ComboOption[] = [
  { value: 'cst', label: 'Corticospinal', meta: 'projection' },
  { value: 'af', label: 'Arcuate' },
  { value: 'ifof', label: 'Inferior Fronto-Occipital' },
];

describe('Combobox', () => {
  it('opens on focus and lists all options', async () => {
    render(<Combobox options={options} onSelect={() => {}} />);
    const input = screen.getByRole('combobox');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(screen.getByText(/projection/)).toBeInTheDocument();
  });

  it('filters by label and by value, case-insensitively', async () => {
    render(<Combobox options={options} onSelect={() => {}} />);
    const input = screen.getByRole('combobox');
    await userEvent.type(input, 'ARC');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: /Arcuate/ })).toBeInTheDocument();
    await userEvent.clear(input);
    await userEvent.type(input, 'ifof');
    expect(screen.getByRole('option', { name: /Inferior/ })).toBeInTheDocument();
  });

  it('shows empty text when nothing matches and Enter does not select', async () => {
    const onSelect = vi.fn();
    render(<Combobox options={options} onSelect={onSelect} emptyText="Nothing here" />);
    const input = screen.getByRole('combobox');
    await userEvent.type(input, 'zzz{Enter}');
    expect(screen.getByText(/Nothing here/)).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('ArrowDown moves active option and Enter selects it, then clears and closes', async () => {
    const onSelect = vi.fn();
    render(<Combobox options={options} onSelect={onSelect} />);
    const input = screen.getByRole('combobox');
    await userEvent.click(input);
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('af');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('aria-expanded', 'false');
  });

  it('ArrowUp does not go below first option and ArrowDown clamps at last', async () => {
    const onSelect = vi.fn();
    render(<Combobox options={options} onSelect={onSelect} />);
    await userEvent.click(screen.getByRole('combobox'));
    await userEvent.keyboard('{ArrowUp}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenCalledWith('ifof');
  });

  it('Escape closes the list', async () => {
    render(<Combobox options={options} onSelect={() => {}} />);
    const input = screen.getByRole('combobox');
    await userEvent.click(input);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('clicking an option fires onSelect with its value', async () => {
    const onSelect = vi.fn();
    render(<Combobox options={options} onSelect={onSelect} />);
    await userEvent.click(screen.getByRole('combobox'));
    await userEvent.click(screen.getByRole('option', { name: /Corticospinal/ }));
    expect(onSelect).toHaveBeenCalledWith('cst');
  });

  it('keepQueryOnSelect keeps query and stays open', async () => {
    render(<Combobox options={options} onSelect={() => {}} keepQueryOnSelect />);
    const input = screen.getByRole('combobox');
    await userEvent.type(input, 'arc');
    await userEvent.click(screen.getByRole('option', { name: /Arcuate/ }));
    expect(input).toHaveValue('arc');
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });

  it('disabled combobox never opens', async () => {
    render(<Combobox options={options} onSelect={() => {}} disabled />);
    const input = screen.getByRole('combobox');
    expect(input).toBeDisabled();
    await userEvent.click(input);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});
