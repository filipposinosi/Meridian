import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AddSubject, { SUBJECT_ID_PATTERN, ScanInfo } from './AddSubject';

const scans: ScanInfo[] = [
  { src_path: '/d/a', filename: 'a', series_description: 'MPRAGE', inferred_modality: 'T1w', dimensions: '256x256', resolution: '1mm', slice_count: 10, snapshot: 'abc' },
  { src_path: '/d/b', filename: 'b', series_description: 'LOCALIZER', inferred_modality: 'skip', dimensions: '64x64', resolution: '5mm', slice_count: 3, snapshot: null },
];

function setup(over: any = {}) {
  const props: any = {
    newSubjectId: 'sub-1', setNewSubjectId: vi.fn(), dicomPath: '/dicom', setDicomPath: vi.fn(),
    onConvert: vi.fn(), conversionStep: 'idle', conversionScans: null, onFinalize: vi.fn(async () => {}),
    ...over,
  };
  return { props, ...render(<AddSubject {...props} />) };
}

describe('AddSubject', () => {
  beforeEach(() => { delete (window as any).electron; });

  it('SUBJECT_ID_PATTERN mirrors backend rule', () => {
    expect(SUBJECT_ID_PATTERN.test('sub_01.a-b')).toBe(true);
    expect(SUBJECT_ID_PATTERN.test('-bad')).toBe(false);
    expect(SUBJECT_ID_PATTERN.test('.bad')).toBe(false);
    expect(SUBJECT_ID_PATTERN.test('a'.repeat(129))).toBe(false);
  });

  it('Load button calls onConvert', async () => {
    const { props } = setup();
    await userEvent.click(screen.getByRole('button', { name: /Load/ }));
    expect(props.onConvert).toHaveBeenCalledTimes(1);
  });

  it('is disabled without subject id or path', () => {
    setup({ newSubjectId: '' });
    expect(screen.getByRole('button', { name: /Load/ })).toBeDisabled();
  });

  it('flags invalid subject id and blocks convert', () => {
    const { props } = setup({ newSubjectId: '-bad' });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Load/ })).toBeDisabled();
    expect(props.onConvert).not.toHaveBeenCalled();
  });

  it('typing forwards to setNewSubjectId', async () => {
    const { props } = setup({ newSubjectId: '' });
    await userEvent.type(document.getElementById('addsub-subject-id')!, 'x');
    expect(props.setNewSubjectId).toHaveBeenCalledWith('x');
  });

  it('Browse uses electron.selectFolder', async () => {
    (window as any).electron = { selectFolder: vi.fn(async () => '/picked') };
    const { props } = setup();
    await userEvent.click(screen.getByRole('button', { name: /Browse/ }));
    await waitFor(() => expect(props.setDicomPath).toHaveBeenCalledWith('/picked'));
  });

  it('converting state disables inputs and shows scanning label', () => {
    setup({ conversionStep: 'converting' });
    expect(screen.getByText(/Scanning series/)).toBeInTheDocument();
    expect(document.getElementById('addsub-subject-id')).toBeDisabled();
  });

  it('error state shows message and retry re-invokes onConvert', async () => {
    const { props } = setup({ conversionStep: 'error' });
    expect(screen.getByText(/Conversion failed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onConvert).toHaveBeenCalled();
  });

  it('shows existing patient banner', async () => {
    setup({ existingPatientIds: ['PAT-1'] });
    await userEvent.type(document.getElementById('addsub-patient-id')!, 'PAT-1');
    expect(screen.getByText(/PAT-1 exists/)).toBeInTheDocument();
  });

  it('review: inferred modalities are sent on confirm, edits override, patient link fires', async () => {
    const onPatientLink = vi.fn();
    const { props } = setup({ conversionStep: 'review', conversionScans: scans, onPatientLink });
    expect(screen.getByText('MPRAGE')).toBeInTheDocument();
    // change second scan to FLAIR
    const cards = document.querySelectorAll('.scan-card');
    await userEvent.click(Array.from(cards[1].querySelectorAll('button')).find((b) => b.textContent === 'FLAIR')!);
    await userEvent.click(screen.getByRole('button', { name: /Confirm import/ }));
    await waitFor(() => expect(props.onFinalize).toHaveBeenCalledWith({ '/d/a': 'T1w', '/d/b': 'FLAIR' }));
    await waitFor(() => expect(onPatientLink).toHaveBeenCalledWith('sub-1', 'sub-1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)));
  });

  it('review: confirm disabled when everything is skipped', () => {
    setup({ conversionStep: 'review', conversionScans: [scans[1]] });
    expect(screen.getByRole('button', { name: /Confirm import/ })).toBeDisabled();
  });

  it('review: empty scans shows empty message', () => {
    setup({ conversionStep: 'review', conversionScans: [] });
    expect(screen.getByText(/No usable scans/)).toBeInTheDocument();
  });

  it('finalize failure is swallowed and does not link patient', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onPatientLink = vi.fn();
    const onFinalize = vi.fn(async () => { throw new Error('x'); });
    setup({ conversionStep: 'review', conversionScans: scans, onPatientLink, onFinalize });
    await userEvent.click(screen.getByRole('button', { name: /Confirm import/ }));
    await waitFor(() => expect(onFinalize).toHaveBeenCalled());
    expect(onPatientLink).not.toHaveBeenCalled();
  });
});
