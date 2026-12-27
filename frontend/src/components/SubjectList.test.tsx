import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SubjectList from './SubjectList';

const subjects: any[] = [
  { id: 'sub-done', has_preprocessed: true, pending_tractograms: 0, modules: {}, modified_at: Date.now() / 1000 - 3 * 86400 },
  { id: 'sub-pend', has_preprocessed: false, pending_tractograms: 2, modules: {} },
  { id: 'sub-miss', has_preprocessed: false, pending_tractograms: 0, modules: { preprocessing: { status: 'missing_inputs' } } },
  { id: 'Meridian', has_preprocessed: true, pending_tractograms: 0 },
];

function setup(over: any = {}) {
  const props: any = {
    subjects, selected: '', selectedBatch: [], sortMode: 'alpha', sortAsc: true,
    onSelect: vi.fn(), onAlphaSort: vi.fn(), onDateSort: vi.fn(), onRefresh: vi.fn(), onAdd: vi.fn(),
    onToggleBatch: vi.fn(), onSelectAllBatch: vi.fn(), onClearBatch: vi.fn(), onRunPipeline: vi.fn(), onCompare: vi.fn(),
    ...over,
  };
  render(<SubjectList {...props} />);
  return props;
}
const rows = () => document.querySelectorAll('.lat-table__row');

describe('SubjectList', () => {
  it('lists subjects, hides the Meridian app folder, shows pending tractograms', () => {
    setup();
    expect(rows()).toHaveLength(3);
    expect(screen.queryByText('Meridian')).toBeNull();
    expect(screen.getByText(/2 pending tractograms/)).toBeInTheDocument();
    expect(screen.getByText('3d')).toBeInTheDocument();
  });

  it('row click / Enter select; checkbox toggles batch without selecting', async () => {
    const p = setup();
    await userEvent.click(screen.getByText('sub-done'));
    expect(p.onSelect).toHaveBeenCalledWith('sub-done');
    (rows()[1] as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(p.onSelect).toHaveBeenCalledWith('sub-pend');
    p.onSelect.mockClear();
    await userEvent.click(screen.getByRole('checkbox', { name: 'sub-miss' }));
    expect(p.onToggleBatch).toHaveBeenCalledWith('sub-miss');
    expect(p.onSelect).not.toHaveBeenCalled();
  });

  it('search filters by id; no match shows message', async () => {
    setup();
    const input = screen.getByLabelText('Search by subject ID');
    await userEvent.type(input, 'PEND');
    expect(rows()).toHaveLength(1);
    await userEvent.clear(input);
    await userEvent.type(input, 'zzz');
    expect(screen.getByText('No subjects match the current filters.')).toBeInTheDocument();
  });

  it('status tabs filter processed / pending / error', async () => {
    setup();
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(4);
    await userEvent.click(tabs[1]);
    expect(rows()).toHaveLength(1);
    expect(screen.getByText('sub-done')).toBeInTheDocument();
    await userEvent.click(tabs[2]);
    expect(screen.getByText('sub-pend')).toBeInTheDocument();
    await userEvent.click(tabs[3]);
    expect(screen.getByText('sub-miss')).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
    await userEvent.click(tabs[0]);
    expect(rows()).toHaveLength(3);
  });

  it('header actions: refresh, add, sort', async () => {
    const p = setup({ sortMode: 'date', sortAsc: false });
    await userEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await userEvent.click(screen.getByRole('button', { name: /Add Subject/ }));
    await userEvent.click(screen.getByRole('button', { name: /Alphabetical/ }));
    const dateBtn = screen.getByRole('button', { name: /By date/ });
    expect(dateBtn).toHaveTextContent('↓');
    await userEvent.click(dateBtn);
    expect(p.onRefresh).toHaveBeenCalled();
    expect(p.onAdd).toHaveBeenCalled();
    expect(p.onAlphaSort).toHaveBeenCalled();
    expect(p.onDateSort).toHaveBeenCalled();
  });

  it('batch mode shows clear / compare / run pipeline', async () => {
    const p = setup({ selectedBatch: ['sub-done', 'sub-pend'] });
    await userEvent.click(await screen.findByRole('button', { name: /Run pipeline/ }));
    await userEvent.click(screen.getByRole('button', { name: /Compare/ }));
    await userEvent.click(screen.getByRole('button', { name: /Clear/ }));
    expect(p.onRunPipeline).toHaveBeenCalled();
    expect(p.onCompare).toHaveBeenCalled();
    expect(p.onClearBatch).toHaveBeenCalled();
  });

  it('select-all selects, or clears when all selected', async () => {
    const p = setup();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(p.onSelectAllBatch).toHaveBeenCalled();
  });

  it('select-all clears when everything selected', async () => {
    const p = setup({ selectedBatch: ['sub-done', 'sub-pend', 'sub-miss'] });
    const box = screen.getByRole('checkbox', { name: 'Select all' });
    expect(box).toBeChecked();
    await userEvent.click(box);
    expect(p.onClearBatch).toHaveBeenCalled();
  });

  it('empty list shows empty state; add button works', async () => {
    const p = setup({ subjects: [] });
    const empty = document.querySelector('.lat-table__empty') as HTMLElement;
    expect(within(empty).getByText('Add a subject to get started.')).toBeInTheDocument();
    await userEvent.click(within(empty).getByRole('button', { name: /Add Subject/ }));
    expect(p.onAdd).toHaveBeenCalled();
  });

  it('tolerates undefined subjects', () => {
    setup({ subjects: undefined });
    expect(rows()).toHaveLength(0);
  });

  it('shows an error with retry (not the empty state) when loading failed', async () => {
    const p = setup({ subjects: [], loadError: 'The subjects library is unavailable.' });
    expect(screen.getByText('The subjects library is unavailable.')).toBeInTheDocument();
    expect(screen.queryByText(/Add a subject to get started/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(p.onRefresh).toHaveBeenCalled();
  });
});
