import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RegistrationPanel, pickPanelPath } from './RegistrationPanel';
import { initialRegistrationState, type RegistrationState } from './liveRegistration';

const PATH = 'sub/anat/T2w.nii.gz';
const fixture = (over: Partial<RegistrationState> = {}): RegistrationState => ({
  ...initialRegistrationState('affine', 'mi'),
  status: 'registering', live: true, level: 1, levels: 3, iteration: 12, lastMetric: -0.4321, stage: null,
  curves: [
    { level: 0, shrink: 4, points: [[0, -0.1], [10, -0.3], [20, -0.35]] },
    { level: 1, shrink: 2, points: [[0, -0.36], [6, -0.4], [12, -0.4321]] },
  ],
  ...over,
});

const setup = (state: RegistrationState, extra = {}) => {
  const onStop = vi.fn(); const onRerun = vi.fn();
  render(<RegistrationPanel states={{ [PATH]: state }} activeFile={PATH} referenceLabel="sub/anat/T1w.nii.gz"
    onStop={onStop} onRerun={onRerun} {...extra} />);
  return { onStop, onRerun };
};

describe('RegistrationPanel', () => {
  it('renders one line per level, live head and readouts', () => {
    setup(fixture());
    expect(screen.getAllByTestId('reg-line')).toHaveLength(2);
    expect(screen.getAllByTestId('reg-line')[1].getAttribute('data-live')).toBe('true');
    expect(screen.getAllByTestId('reg-line')[0].getAttribute('data-live')).toBe('false');
    expect(screen.getAllByTestId('reg-band')).toHaveLength(3);
    expect(screen.getByTestId('reg-head')).toBeTruthy();
    expect(screen.getAllByTestId('reg-plateau')).toHaveLength(1);
    expect(screen.getByTestId('reg-level').textContent).toBe('2/3');
    expect(screen.getByTestId('reg-iter').textContent).toBe('12');
    expect(screen.getByTestId('reg-metric').textContent).toBe('-0.4321');
    expect(screen.getByText('T2w.nii.gz')).toBeTruthy();
    expect(screen.getByText('4×')).toBeTruthy();
  });

  it('Stop and Re-run fire callbacks with the chosen options', async () => {
    const { onStop, onRerun } = setup(fixture());
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledWith(PATH);
    await userEvent.click(screen.getByRole('radio', { name: 'Rigid' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Sum of squared differences' }));
    await userEvent.click(screen.getByRole('button', { name: 'Re-run' }));
    expect(onRerun).toHaveBeenCalledWith(PATH, { transform: 'rigid', metric: 'ssd' });
  });

  it('hides Stop when finished and marks all levels done', () => {
    setup(fixture({ status: 'registered', level: 2 }));
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.queryByTestId('reg-head')).toBeNull();
    expect(screen.getAllByTestId('reg-plateau')).toHaveLength(2);
  });

  it('labels a stopped run, draws no tick on the interrupted level, and collapses/dismisses', async () => {
    setup(fixture({ status: 'failed', error: null }));
    expect(screen.getByTestId('reg-status').textContent).toBe('Stopped');
    expect(screen.queryByTestId('reg-head')).toBeNull();
    expect(screen.queryAllByTestId('reg-plateau')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: /Collapse/ }));
    expect(screen.queryByTestId('reg-chart')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Dismiss/ }));
    expect(screen.queryByTestId('reg-panel')).toBeNull();
  });

  it('disables Re-run when the layer cannot be re-run', () => {
    setup(fixture({ status: 'registered' }), { canRerun: () => false });
    expect((screen.getByRole('button', { name: 'Re-run' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('never shows cached (fast-path) layers that ran no live job', () => {
    const cached = { ...initialRegistrationState(), status: 'registered' as const };
    expect(pickPanelPath({ c: cached }, 'c')).toBeNull();
    expect(pickPanelPath({ c: cached, b: fixture({ status: 'registered' }) }, 'c')).toBe('b');
    const { container } = render(<RegistrationPanel states={{ c: cached }} activeFile="c" onStop={vi.fn()} onRerun={vi.fn()} />);
    expect(container.querySelector('[data-testid="reg-panel"]')).toBeNull();
  });

  it('picks a running layer when the active one has no run', () => {
    const states = { a: fixture({ status: 'registered' }), b: fixture() };
    expect(pickPanelPath(states, 'zzz')).toBe('b');
    expect(pickPanelPath({}, 'a')).toBeNull();
  });

  it('labels each level from the level events shrink factors, not a fixed 4/2/1', () => {
    setup(fixture({
      level: 2, levels: 3, iteration: 4,
      curves: [
        { level: 0, shrink: 8, points: [[0, -0.1], [10, -0.3]] },
        { level: 1, shrink: 4, points: [[0, -0.31], [10, -0.36]] },
        { level: 2, shrink: 2, points: [[0, -0.37], [4, -0.4]] },
      ],
    }));
    expect(screen.getAllByTestId('reg-band').map(b => b.textContent)).toEqual(['8×', '4×', '2×']);
    expect(screen.getByTestId('reg-level').textContent).toBe('3/3');
  });

  it('infers the label of a level that has no event yet from the known ones', () => {
    setup(fixture({
      level: 1, levels: 3, iteration: 3,
      curves: [{ level: 1, shrink: 2, points: [[0, -0.2], [3, -0.25]] }],
    }));
    expect(screen.getAllByTestId('reg-band').map(b => b.textContent)).toEqual(['4×', '2×', '1×']);
    expect(screen.getByTestId('reg-level').textContent).toBe('2/3');
  });

  it('renders a level the backend skipped (level event, zero iterations) without errors', () => {
    setup(fixture({
      level: 2, levels: 3, iteration: 2,
      curves: [
        { level: 0, shrink: 4, points: [[0, -0.1], [8, -0.3]] },
        { level: 1, shrink: 2, points: [] },
        { level: 2, shrink: 1, points: [[0, -0.31], [2, -0.33]] },
      ],
    }));
    expect(screen.getAllByTestId('reg-band')).toHaveLength(3);
    expect(screen.getAllByTestId('reg-line')).toHaveLength(3);
    expect(screen.getAllByTestId('reg-line')[1].getAttribute('d')).toBe('');
    expect(screen.getAllByTestId('reg-band')[1].textContent).toBe('2×');
    expect(screen.getByTestId('reg-level').textContent).toBe('3/3');
  });

  it('shows a neutral placeholder, no band and no 0/1, before the first level event', () => {
    setup(fixture({ levels: 0, level: 0, iteration: 0, lastMetric: null, stage: 'init', curves: [] }));
    expect(screen.getByTestId('reg-pending')).toBeTruthy();
    expect(screen.queryByTestId('reg-chart')).toBeNull();
    expect(screen.queryAllByTestId('reg-band')).toHaveLength(0);
    expect(screen.getByTestId('reg-level').textContent).toBe('--');
  });
});
