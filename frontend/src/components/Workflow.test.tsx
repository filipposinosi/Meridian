import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Workflow from './Workflow';

const addNotification = vi.fn();
vi.mock('./Notifications', () => ({ useNotifications: () => ({ addNotification }) }));
const reloadSettings = vi.fn(async () => {});
vi.mock('../contexts/SettingsContext', () => ({ useSettings: () => ({ reloadSettings }) }));

const post = vi.spyOn(axios, 'post') as any;

const menu = [{ index: 0, label: 'All', modules: ['preprocessing', 'reconstruction', 'autotracking', 'lesionSegmentation'] }];

type P = React.ComponentProps<typeof Workflow>;
function setup(over: Partial<P> = {}) {
  const props: P = {
    menu,
    selection: [],
    onChange: vi.fn(),
    onModuleClick: vi.fn(),
    moduleStatuses: {},
    executionOrder: [],
    onReorder: vi.fn(),
    ...over,
  };
  render(<Workflow {...props} />);
  return props;
}

describe('Workflow', () => {
  beforeEach(() => {
    addNotification.mockClear();
    post.mockReset();
  });

  it('renders palette cards only for modules present in the menu', () => {
    setup({ menu: [{ index: 0, label: 'x', modules: ['preprocessing', 'autotracking'] }] });
    expect(screen.getByRole('button', { name: /Preprocessing/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Automatic Tracking/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reconstruction/ })).not.toBeInTheDocument();
  });

  it('clicking a card selects the module, appends to order and notifies click handler', async () => {
    const p = setup({ selection: ['preprocessing'], executionOrder: ['preprocessing'] });
    await userEvent.click(screen.getByRole('button', { name: /Reconstruction/ }));
    expect(p.onChange).toHaveBeenCalledWith(['preprocessing', 'reconstruction']);
    expect(p.onReorder).toHaveBeenCalledWith(['preprocessing', 'reconstruction']);
    expect(p.onModuleClick).toHaveBeenCalledWith('reconstruction');
  });

  it('clicking a selected card removes it from selection and order', async () => {
    const p = setup({ selection: ['preprocessing', 'reconstruction'], executionOrder: ['preprocessing', 'reconstruction'] });
    const card = screen.getByRole('button', { name: /Reconstruction/, pressed: true });
    await userEvent.click(card);
    expect(p.onChange).toHaveBeenCalledWith(['preprocessing']);
    expect(p.onReorder).toHaveBeenCalledWith(['preprocessing']);
  });

  it('locked modules cannot be toggled', async () => {
    const p = setup({ systemLocks: { reconstruction: { locked: true, reason: 'needs prep' } } });
    await userEvent.click(screen.getByRole('button', { name: /Reconstruction/ }));
    expect(p.onChange).not.toHaveBeenCalled();
    expect(p.onModuleClick).not.toHaveBeenCalled();
  });

  it('shows module options from renderModuleOptions behind the Settings toggle for selected modules only', async () => {
    const renderModuleOptions = vi.fn((id: string) => <div>{`options for ${id}`}</div>);
    setup({ selection: ['preprocessing'], executionOrder: ['preprocessing'], renderModuleOptions });
    expect(screen.queryByText(/options for/)).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /Settings/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(await screen.findByText(/options for preprocessing/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Settings/ })).toHaveLength(1);
  });

  it('shows empty state with no execution order', () => {
    setup();
    expect(screen.getByText(/0 modules/)).toBeInTheDocument();
    expect(screen.getByText(/Click the \+ button/)).toBeInTheDocument();
  });

  it('shows execution rows with status badges, algo summary and move controls', async () => {
    const p = setup({
      selection: ['preprocessing', 'reconstruction', 'autotracking'],
      executionOrder: ['preprocessing', 'reconstruction', 'autotracking'],
      moduleStatuses: {
        preprocessing: { status: 'completed' } as any,
        reconstruction: { status: 'missing_inputs' } as any,
        autotracking: { status: 'error' } as any,
      },
      getModuleSummary: (id) => (id === 'reconstruction' ? [{ label: 'Algorithm', value: 'GQI', name: '__choice__' }] : []),
    });
    expect(screen.getByText(/3 modules/)).toBeInTheDocument();
    expect(screen.getByText(/Completed/)).toBeInTheDocument();
    expect(screen.getByText(/Missing inputs/)).toBeInTheDocument();
    expect(screen.getByText(/Failed/)).toBeInTheDocument();
    expect(screen.getByText(/^GQI$/)).toBeInTheDocument();

    const ups = screen.getAllByRole('button', { name: 'Move up' });
    const downs = screen.getAllByRole('button', { name: 'Move down' });
    expect(ups[0]).toBeDisabled();
    expect(downs[2]).toBeDisabled();
    await userEvent.click(downs[0]);
    expect(p.onReorder).toHaveBeenLastCalledWith(['reconstruction', 'preprocessing', 'autotracking']);
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove module' })[2]);
    expect(p.onReorder).toHaveBeenLastCalledWith(['preprocessing', 'reconstruction']);
  });

  it('Up/Down refuse a move that breaks a dependency order', async () => {
    const p = setup({
      selection: ['preprocessing', 'reconstruction'],
      executionOrder: ['preprocessing', 'reconstruction'],
    });
    await userEvent.click(screen.getAllByRole('button', { name: 'Move up' })[1]);
    expect(p.onReorder).not.toHaveBeenCalled();
    expect(addNotification).toHaveBeenCalledWith(expect.any(String), 'error');
  });

  it('shows an error state with retry when the module menu failed to load', async () => {
    const onRetryMenu = vi.fn();
    setup({ menu: [], menuError: 'Library offline', onRetryMenu });
    expect(screen.getByText('Library offline')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryMenu).toHaveBeenCalled();
  });

  it('run button: enabled calls onRun, disabled when canRun is false', async () => {
    const onRun = vi.fn();
    const { unmount } = render(
      <Workflow menu={menu} selection={[]} onChange={() => {}} onModuleClick={() => {}} moduleStatuses={{}} executionOrder={[]} onReorder={() => {}} onRun={onRun} canRun />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Run Pipeline/ }));
    expect(onRun).toHaveBeenCalledOnce();
    unmount();
    setup({ onRun, canRun: false });
    expect(screen.getByRole('button', { name: /Run Pipeline/ })).toBeDisabled();
  });

  it('rejects dragging a module before its dependency with a notification', () => {
    const p = setup({
      selection: ['preprocessing', 'reconstruction'],
      executionOrder: ['preprocessing', 'reconstruction'],
    });
    const rows = document.querySelectorAll('.wf-order__row');
    fireEvent.dragStart(rows[1]);
    fireEvent.drop(rows[0]);
    expect(p.onReorder).not.toHaveBeenCalled();
    expect(addNotification).toHaveBeenCalledWith('Reconstruction must run after Preprocessing', 'error');
  });

  // BUG: isValidDrop only re-checks modules AFTER the target index, so dragging a
  // dependency (preprocessing) below its dependent (reconstruction) is accepted and
  // leaves reconstruction ahead of its prerequisite.
  it.fails('rejects dragging a dependency below its dependent', () => {
    const p = setup({
      selection: ['preprocessing', 'reconstruction'],
      executionOrder: ['preprocessing', 'reconstruction'],
    });
    const rows = document.querySelectorAll('.wf-order__row');
    fireEvent.dragStart(rows[0]);
    fireEvent.drop(rows[1]);
    expect(p.onReorder).not.toHaveBeenCalled();
  });

  it('applies a valid drop reorder', () => {
    const p = setup({
      selection: ['preprocessing', 'lesionSegmentation', 'autotracking'],
      executionOrder: ['preprocessing', 'lesionSegmentation', 'autotracking'],
      moduleStatuses: { reconstruction: { status: 'completed' } as any },
    });
    const rows = document.querySelectorAll('.wf-order__row');
    fireEvent.dragStart(rows[2]);
    fireEvent.drop(rows[1]);
    expect(p.onReorder).toHaveBeenCalledWith(['preprocessing', 'autotracking', 'lesionSegmentation']);
  });

  describe('subject picker', () => {
    const subjects = [
      { id: 'sub-001', has_preprocessed: true, pending_tractograms: 0 },
      { id: 'sub-002', has_preprocessed: false, pending_tractograms: 0 },
    ];
    it('lists subjects, toggles one and shows selected count', async () => {
      const onSubjectToggle = vi.fn();
      const onSelectAllSubjects = vi.fn();
      const onClearAllSubjects = vi.fn();
      setup({ subjects, selectedSubjects: ['sub-002'], onSubjectToggle, onSelectAllSubjects, onClearAllSubjects });
      await userEvent.click(screen.getByRole('button', { name: /1 selected/ }));
      await userEvent.click(screen.getByRole('button', { name: /sub-001/ }));
      expect(onSubjectToggle).toHaveBeenCalledWith('sub-001');
      await userEvent.click(screen.getByRole('button', { name: /^All$/ }));
      expect(onSelectAllSubjects).toHaveBeenCalledOnce();
      await userEvent.click(screen.getByRole('button', { name: /^Clear$/ }));
      expect(onClearAllSubjects).toHaveBeenCalledOnce();
    });
  });

  describe('save as template', () => {
    const open = async () => {
      await userEvent.click(screen.getByRole('button', { name: /Save as template/ }));
      return screen.getByPlaceholderText(/Pipeline name/);
    };

    it('posts name, order and module settings to /pipelines and notifies success', async () => {
      post.mockResolvedValue({ data: {} });
      setup({
        selection: ['reconstruction'],
        executionOrder: ['preprocessing', 'reconstruction'],
        moduleSelections: {
          reconstruction: { choice: 'gqi', inputs: { a: 1 } },
          autotracking: { choice: 'x', inputs: {} },
        },
      });
      const input = await open();
      const dialog = input.closest('.wf-dialog') as HTMLElement;
      const save = within(dialog).getByRole('button', { name: 'Save' });
      expect(save).toBeDisabled();
      await userEvent.type(input, 'My pipe');
      await userEvent.click(save);
      await waitFor(() => expect(post).toHaveBeenCalledOnce());
      await waitFor(() => expect(reloadSettings).toHaveBeenCalled());
      expect(post.mock.calls[0][0]).toBe('/api/pipelines');
      expect(post.mock.calls[0][1]).toEqual({
        name: 'My pipe',
        modules: ['preprocessing', 'reconstruction'],
        module_settings: { reconstruction: { choice: 'gqi', choices: undefined, inputs: { a: 1 } } },
      });
      await waitFor(() => expect(addNotification).toHaveBeenCalledWith('Pipeline saved successfully', 'success'));
    });

    it('notifies on failure and keeps the dialog open', async () => {
      post.mockRejectedValue(new Error('nope'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      setup({ executionOrder: ['preprocessing'] });
      const input = await open();
      await userEvent.type(input, 'x{Enter}');
      await waitFor(() => expect(addNotification).toHaveBeenCalledWith(expect.stringMatching(/Failed to save pipeline/), 'error'));
      expect(screen.getByPlaceholderText(/Pipeline name/)).toBeInTheDocument();
    });
  });
});
