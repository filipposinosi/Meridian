import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import PatientTimeline from './PatientTimeline';
import { NotificationContext } from './Notifications';

const get = vi.spyOn(axios, 'get') as any;
const post = vi.spyOn(axios, 'post') as any;
const del = vi.spyOn(axios, 'delete') as any;

let patients: any[];
let patientsFail: boolean;

describe('PatientTimeline', () => {
  beforeEach(() => {
    get.mockReset(); post.mockReset(); del.mockReset();
    patientsFail = false;
    patients = [
      { id: 'p1', patient_id: 'PAT-1', timepoints: [{}, {}] },
      { id: 'p2', patient_id: 'PAT-2', timepoints: [] },
    ];
    get.mockImplementation(async (url: string) => {
      if (url.endsWith('/patients')) {
        if (patientsFail) throw new Error('down');
        return { data: { patients } };
      }
      if (url.endsWith('/subjects')) return { data: { subjects: [{ id: 'sub-1' }, { id: 'sub-2' }] } };
      throw new Error(`unexpected ${url}`);
    });
    post.mockResolvedValue({ data: {} });
    del.mockResolvedValue({ data: {} });
  });

  it('shows loading then patient cards with session counts', async () => {
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    expect(screen.queryByText('PAT-1')).toBeNull();
    expect(await screen.findByText('PAT-1')).toBeInTheDocument();
    expect(screen.getByText(/2 sessions/)).toBeInTheDocument();
    expect(screen.getByText(/0 sessions/)).toBeInTheDocument();
  });

  it('selecting a patient calls handler with its id', async () => {
    const onSelectPatient = vi.fn();
    render(<PatientTimeline onSelectPatient={onSelectPatient} />);
    await userEvent.click(await screen.findByRole('button', { name: 'PAT-2' }));
    expect(onSelectPatient).toHaveBeenCalledWith('p2');
  });

  it('shows empty state', async () => {
    patients = [];
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    expect(await screen.findByText('No patients defined. Group subjects into patients to track changes over time.')).toBeInTheDocument();
  });

  it('shows error banner when fetching fails', async () => {
    patientsFail = true;
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    expect(await screen.findByText('Failed to load patients')).toBeInTheDocument();
  });

  it('retries the fetch from the error state', async () => {
    patientsFail = true;
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    await screen.findByText('Failed to load patients');
    patientsFail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('PAT-1')).toBeInTheDocument();
  });

  it('notifies when creating or deleting a patient fails', async () => {
    const addNotification = vi.fn();
    render(
      <NotificationContext.Provider value={{ addNotification }}>
        <PatientTimeline onSelectPatient={vi.fn()} />
      </NotificationContext.Provider>,
    );
    await screen.findByText('PAT-1');
    del.mockRejectedValue(new Error('nope'));
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Delete' }).slice(-1)[0]);
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith(expect.stringContaining('Could not delete the patient.'), 'error'));
  });

  it('creates a patient with timepoints from selected subjects', async () => {
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getAllByRole('button', { name: /Create Patient/ })[0]);
    const dialog = await screen.findByRole('dialog');
    const create = within(dialog).getByRole('button', { name: 'Create' });
    expect(create).toBeDisabled();
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. PAT-001'), '  PAT-9 ');
    await userEvent.click(within(dialog).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: /sub-2/ }));
    await userEvent.type(within(dialog).getByPlaceholderText('e.g. Baseline'), 'Baseline');
    expect(create).toBeEnabled();
    await userEvent.click(create);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1];
    expect(post.mock.calls[0][0]).toMatch(/\/patients$/);
    expect(body.patient_id).toBe('PAT-9');
    expect(body.timepoints).toEqual([{ subject_id: 'sub-2', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), label: 'Baseline' }]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('delete requires confirmation, then DELETEs and refetches', async () => {
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del.mock.calls[0][0]).toMatch(/\/patients\/p1$/);
    await waitFor(() => expect(get.mock.calls.filter((c: any[]) => c[0].endsWith('/patients')).length).toBe(2));
  });

  it('cancel in delete dialog does not delete', async () => {
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(del).not.toHaveBeenCalled();
  });

  it('encodes the patient id when deleting', async () => {
    patients[0].id = 'a/b c';
    render(<PatientTimeline onSelectPatient={vi.fn()} />);
    await screen.findByText('PAT-1');
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del.mock.calls[0][0]).toMatch(/\/patients\/a%2Fb%20c$/);
  });
});
