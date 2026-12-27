import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ModuleParams from './ModuleParams';
import { defaultParams, type ParamInput } from './paramLogic';

const inputs: ParamInput[] = [
  { kind: 'param', name: 'count', type: 'integer', default: 100, tier: 'basic', label: 'Streamlines', unit: 'k', min: 1, max: 500 },
  { kind: 'param', name: 'angle', type: 'number', default: null, nullable: true, tier: 'advanced', label: 'Angle', help: 'Max angle' },
  { kind: 'param', name: 'mode', type: 'select', default: 'a', tier: 'advanced', label: 'Mode', options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] },
  { kind: 'param', name: 'onlyB', type: 'boolean', default: false, tier: 'advanced', label: 'Only when B', visibleWhen: { field: 'mode', in: ['b'] } },
  { kind: 'param', name: 'combo', type: 'boolean', default: false, tier: 'expert', label: 'Combo', visibleWhen: { all: [{ field: 'choice', equals: 'x' }, { field: 'mode', equals: 'b' }] } },
  { kind: 'param', name: 'seed', type: 'integer', default: 0, tier: 'expert', label: 'Seed', group: 'Random' },
  { kind: 'param', name: 'atlas', type: 'multiselect', default: ['p'], tier: 'basic', label: 'Atlas', options: [{ value: 'p' }, { value: 'q' }] },
];

function Harness({ choice = 'x', spy }: { choice?: string; spy?: (v: Record<string, unknown>) => void }) {
  const [values, setValues] = useState<Record<string, unknown>>(defaultParams(inputs));
  const set = (v: Record<string, unknown>) => { setValues(v); spy?.(v); };
  return (
    <ModuleParams module="rec" inputs={inputs} values={values} choice={choice}
      onChange={(n, v) => set({ ...values, [n]: v })}
      onReset={(n) => set({ ...values, [n]: inputs.find((i) => i.name === n)!.default })}
      onResetAll={() => set(defaultParams(inputs))} />
  );
}

describe('ModuleParams', () => {
  it('shows basic fields with unit and range, collapses advanced/expert', () => {
    render(<Harness />);
    expect(screen.getByLabelText('Streamlines')).toHaveValue(100);
    expect(screen.getByText('1–500')).toBeInTheDocument();
    expect(screen.queryByLabelText('Angle')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Seed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset all' })).not.toBeInTheDocument();
  });

  it('expands tiers and shows the expert note and group heading', async () => {
    render(<Harness />);
    const adv = screen.getByRole('button', { name: /Advanced/ });
    expect(adv).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(adv);
    expect(adv).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Angle')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Expert/ }));
    expect(screen.getByText(/may change results/)).toBeInTheDocument();
    expect(screen.getByText('Random')).toBeInTheDocument();
    await userEvent.click(adv);
    expect(screen.queryByLabelText('Angle')).not.toBeInTheDocument();
  });

  it('marks modified fields and resets per field and all', async () => {
    const spy = vi.fn();
    render(<Harness spy={spy} />);
    const count = screen.getByLabelText('Streamlines');
    await userEvent.clear(count);
    await userEvent.type(count, '7');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ count: 7 }));
    expect(screen.getByRole('img', { name: 'Modified' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reset Streamlines' }));
    expect(screen.queryByRole('img', { name: 'Modified' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Streamlines')).toHaveValue(100);

    await userEvent.click(screen.getByLabelText('q'));
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reset all' }));
    expect(screen.getByLabelText('q')).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Reset all' })).not.toBeInTheDocument();
  });

  it('nullable number renders empty with default placeholder and emits null when cleared', async () => {
    const spy = vi.fn();
    render(<Harness spy={spy} />);
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    const angle = screen.getByLabelText('Angle');
    expect(angle).toHaveValue(null);
    expect(angle).toHaveAttribute('placeholder', 'default');
    await userEvent.type(angle, '45');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ angle: 45 }));
    await userEvent.clear(angle);
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ angle: null }));
  });

  it('honours visibleWhen in / all on choice and param fields', async () => {
    const { unmount } = render(<Harness choice="x" />);
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    expect(screen.queryByLabelText('Only when B')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Mode'), 'b');
    expect(screen.getByLabelText('Only when B')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Expert/ }));
    expect(screen.getByLabelText('Combo')).toBeInTheDocument();
    unmount();

    render(<Harness choice="y" />);
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    await userEvent.selectOptions(screen.getByLabelText('Mode'), 'b');
    await userEvent.click(screen.getByRole('button', { name: /Expert/ }));
    expect(screen.queryByLabelText('Combo')).not.toBeInTheDocument();
  });
});

describe('ModuleParams layout', () => {
  it('renders booleans as a toggle on the label row and tags row kinds for the narrow container query', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /Advanced/ }));
    const row = document.querySelector('[data-param="onlyB"]');
    expect(row).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Mode'), 'b');
    const bool = document.querySelector('[data-param="onlyB"]')!;
    expect(bool).toHaveClass('mp-field--inline');
    expect(bool.querySelector('.toggle')).not.toBeNull();
    expect(bool.querySelector('input[type="checkbox"]')).toHaveAccessibleName('Only when B');
    await userEvent.click(screen.getByText('Only when B'));
    expect(bool.querySelector('input[type="checkbox"]')).toBeChecked();
    expect(document.querySelector('[data-param="count"]')).toHaveClass('mp-field--side');
    expect(document.querySelector('[data-param="atlas"]')).toHaveClass('mp-field--block');
  });
});

describe('ModuleParams ids', () => {
  it('keeps ids unique across two mounted instances', async () => {
    const a = vi.fn(); const b = vi.fn();
    const mk = (spy: typeof a) => (
      <ModuleParams module="rec" inputs={inputs} values={{ ...defaultParams(inputs), mode: 'b' }} choice="x"
        onChange={spy} onReset={() => {}} onResetAll={() => {}} />
    );
    render(<>{mk(a)}{mk(b)}</>);
    await userEvent.click(screen.getAllByText('Only when B')[1]);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledWith('onlyB', true);
  });
});

describe('ModuleParams disclosure defaults', () => {
  it('starts open when a field in the tier is modified and lets the user close it', async () => {
    render(
      <ModuleParams module="rec" inputs={inputs} values={{ ...defaultParams(inputs), angle: 30 }} choice="x"
        onChange={() => {}} onReset={() => {}} onResetAll={() => {}} />,
    );
    const adv = screen.getByRole('button', { name: /Advanced/ });
    expect(adv).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Angle')).toBeInTheDocument();
    await userEvent.click(adv);
    expect(adv).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /Expert/ })).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ModuleParams reset scope and multiselect min', () => {
  const scoped: ParamInput[] = [
    { kind: 'param', name: 'a', type: 'integer', default: 1, tier: 'basic', label: 'A', visibleWhen: { field: 'choice', equals: 'x' } },
    { kind: 'param', name: 'b', type: 'integer', default: 1, tier: 'basic', label: 'B', visibleWhen: { field: 'choice', equals: 'y' } },
    { kind: 'param', name: 'tracts', type: 'multiselect', default: ['p', 'q'], tier: 'basic', label: 'Tracts', min: 1, options: [{ value: 'p' }, { value: 'q' }] },
  ];

  it('Reset all passes only the names visible for the active choice', async () => {
    const resetAll = vi.fn();
    render(<ModuleParams module="m" inputs={scoped} values={{ a: 5, b: 7 }} choice="x"
      onChange={() => {}} onReset={() => {}} onResetAll={resetAll} />);
    await userEvent.click(screen.getByRole('button', { name: 'Reset all' }));
    expect(resetAll).toHaveBeenCalledWith(['a', 'tracts']);
  });

  it('the last chip of a multiselect with min=1 cannot be unchecked', () => {
    render(<ModuleParams module="m" inputs={scoped} values={{ tracts: ['p'] }} choice="x"
      onChange={() => {}} onReset={() => {}} onResetAll={() => {}} />);
    expect(screen.getByRole('checkbox', { name: 'p' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'q' })).toBeEnabled();
  });
});
