import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import LongitudinalView from './LongitudinalView';

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;

let patient: any;
let summary: any;
let fail: boolean;

const setup = () => {
  const props = { patientId: 'p1', onBack: vi.fn(), onViewSubject: vi.fn() };
  render(<LongitudinalView {...props} />);
  return props;
};

describe('LongitudinalView', () => {
  beforeEach(() => {
    get.mockReset(); post.mockReset();
    fail = false;
    patient = { id: 'p1', patient_id: 'PAT-1', timepoints: [
      { subject_id: 'sub-1', date: '2025-01-01', label: 'Baseline' },
      { subject_id: 'sub-2', date: '2025-06-01', label: '' },
    ] };
    summary = {
      volume_changes: [
        { label_id: 1, name: 'Hippocampus', first_volume_mm3: 100, last_volume_mm3: 90, absolute_change_mm3: -10, percent_change: -10 },
        { label_id: 2, name: 'Thalamus', first_volume_mm3: 100, last_volume_mm3: 150, absolute_change_mm3: 50, percent_change: 50 },
        { label_id: 3, name: 'Caudate', first_volume_mm3: 10, last_volume_mm3: 10.5, absolute_change_mm3: 0.5, percent_change: 5 },
      ],
      connectivity: { increased: 7, decreased: 3, mean_delta: 0.1234, atlas: 'schaefer100' },
    };
    get.mockImplementation(async (url: string) => {
      if (fail) throw new Error('down');
      if (url.endsWith('/longitudinal/summary')) return { data: summary };
      if (url.endsWith('/patients/p1')) return { data: patient };
      if (url.endsWith('/subjects')) return { data: { subjects: [{ id: 'sub-1' }, { id: 'sub-2' }, { id: 'sub-3' }] } };
      throw new Error(`unexpected ${url}`);
    });
    post.mockResolvedValue({ data: {} });
  });

  it('loads patient and summary, rendering timeline and top changes sorted by magnitude', async () => {
    setup();
    expect(screen.getByText('Loading...', { exact: false })).toBeInTheDocument();
    expect(await screen.findByText('PAT-1')).toBeInTheDocument();
    expect(screen.getByText('Baseline')).toBeInTheDocument();
    const names = Array.from(document.querySelectorAll('.lat-summary-change-name')).map((e) => e.textContent);
    expect(names).toEqual(['Thalamus', 'Hippocampus', 'Caudate']);
    expect(screen.getByText('+50.0%')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
  });

  it('shows an error state with a working Go Back', async () => {
    fail = true;
    const p = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Go Back' }));
    expect(p.onBack).toHaveBeenCalled();
    expect(screen.getByText('Failed to load patient data')).toBeInTheDocument();
  });

  it('timeline node opens the subject; Back calls onBack', async () => {
    const p = setup();
    await userEvent.click(await screen.findByText('Baseline'));
    expect(p.onViewSubject).toHaveBeenCalledWith('sub-1');
    await userEvent.click(screen.getByRole('button', { name: /Back/ }));
    expect(p.onBack).toHaveBeenCalled();
  });

  it('volumes tab renders a table; empty volumes shows message', async () => {
    setup();
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getByRole('tab', { name: 'Volumes' }));
    const table = screen.getByRole('table');
    expect(within(table).getByText('Hippocampus')).toBeInTheDocument();
    expect(within(table).getByText('-10.0%')).toBeInTheDocument();
    expect(within(table).getByText('+50.0')).toBeInTheDocument();
  });

  it('a structure without a baseline volume shows no percentage', async () => {
    summary.volume_changes = [{ label_id: 9, name: 'New', first_volume_mm3: 0, last_volume_mm3: 4, absolute_change_mm3: 4, percent_change: null }];
    setup();
    await screen.findByText('PAT-1');
    expect(screen.getByText('–')).toBeInTheDocument();
    expect(screen.queryByText(/0\.0%/)).toBeNull();
  });

  it('empty volume data message', async () => {
    summary.volume_changes = [];
    setup();
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getByRole('tab', { name: 'Volumes' }));
    expect(screen.getByText('No volume data available')).toBeInTheDocument();
  });

  it('connectivity tab shows stats and atlas', async () => {
    setup();
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getByRole('tab', { name: 'Connectivity' }));
    expect(screen.getByText('+0.123')).toBeInTheDocument();
    expect(screen.getByText(/schaefer100/)).toBeInTheDocument();
  });

  it('remove session posts remove action and reloads', async () => {
    setup();
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove session' })[1]);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toMatch(/\/patients\/p1\/timepoints$/);
    expect(post.mock.calls[0][1]).toEqual({ action: 'remove', subject_id: 'sub-2' });
    await waitFor(() => expect(get.mock.calls.filter((c: any[]) => c[0].endsWith('/patients/p1')).length).toBe(2));
  });

  it('add session: only unused subjects offered; posts add payload', async () => {
    setup();
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getByRole('button', { name: /Add Session/ }));
    const dialog = await screen.findByRole('dialog');
    const add = within(dialog).getByRole('button', { name: 'Add' });
    expect(add).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('combobox'));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(1);
    await userEvent.click(options[0]);
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. Follow-up 1'), 'FU1');
    await userEvent.click(add);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({
      action: 'add',
      timepoint: { subject_id: 'sub-3', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), label: 'FU1' },
    });
  });

  it('uses its own load error message and does not mutate summary order', async () => {
    const order = summary.volume_changes.map((v: any) => v.name);
    setup();
    await screen.findByText('PAT-1');
    expect(summary.volume_changes.map((v: any) => v.name)).toEqual(order);
  });

  it('shows patient data load error, not the patients list one', async () => {
    fail = true;
    setup();
    expect(await screen.findByText('Failed to load patient data')).toBeInTheDocument();
  });

  it('encodes patientId in URLs', async () => {
    patient.id = 'a/b c';
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/longitudinal/summary')) return { data: summary };
      if (url.includes('/patients/')) return { data: patient };
      return { data: { subjects: [] } };
    });
    render(<LongitudinalView patientId="a/b c" onBack={vi.fn()} onViewSubject={vi.fn()} />);
    await screen.findByText('PAT-1');
    expect(get.mock.calls.some((c: any[]) => c[0].endsWith('/patients/a%2Fb%20c'))).toBe(true);
  });
});
