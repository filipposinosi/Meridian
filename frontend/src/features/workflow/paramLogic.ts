export type ParamTier = 'basic' | 'advanced' | 'expert';
export type ParamCondition =
  | { field: string; equals: unknown }
  | { field: string; in: unknown[] }
  | { all: ParamCondition[] };

export interface ParamInput {
  kind?: string;
  name: string;
  type: 'number' | 'integer' | 'boolean' | 'select' | 'multiselect';
  default?: unknown;
  tier?: ParamTier;
  label?: string;
  labelKey?: string;
  help?: string;
  helpKey?: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: { value: string; label?: string }[];
  visibleWhen?: ParamCondition | null;
  group?: string;
  nullable?: boolean;
}

export type ParamValues = Record<string, unknown>;

export const isParamInput = (inp: { kind?: string } | null | undefined): boolean => inp?.kind === 'param';

export function effectiveValue(inp: ParamInput, values: ParamValues): unknown {
  const v = values[inp.name];
  return v === undefined ? inp.default ?? null : v;
}

function fieldValue(field: string, choice: string | undefined, values: ParamValues, inputs: ParamInput[]): unknown {
  if (field === 'choice') return choice;
  const target = inputs.find((i) => i.name === field);
  if (values[field] !== undefined) return values[field];
  return target ? target.default ?? null : undefined;
}

export function isVisible(
  cond: ParamCondition | null | undefined,
  choice: string | undefined,
  values: ParamValues,
  inputs: ParamInput[],
): boolean {
  if (!cond) return true;
  if ('all' in cond) return cond.all.every((c) => isVisible(c, choice, values, inputs));
  const v = fieldValue(cond.field, choice, values, inputs);
  if ('in' in cond) return cond.in.includes(v);
  return v === cond.equals;
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const sa = [...a].map(String).sort();
    const sb = [...b].map(String).sort();
    return sa.every((x, i) => x === sb[i]);
  }
  return (a ?? null) === (b ?? null);
};

export function isModified(inp: ParamInput, values: ParamValues): boolean {
  if (values[inp.name] === undefined) return false;
  return !sameValue(values[inp.name], inp.default);
}

export function defaultParams(inputs: ParamInput[]): ParamValues {
  const out: ParamValues = {};
  inputs.forEach((i) => {
    if (i.default !== undefined) out[i.name] = i.default;
  });
  return out;
}

/**
 * Param inputs with their default replaced by a user-stored global default
 * (settings.modules[module]). Unknown names are ignored. Everything downstream
 * (initial values, "modified" dot, reset, summary) then compares against the
 * effective default.
 */
export function withStoredDefaults(inputs: ParamInput[], stored: ParamValues | null | undefined): ParamInput[] {
  if (!stored) return inputs;
  return inputs.map((i) => (isParamInput(i) && stored[i.name] !== undefined ? { ...i, default: stored[i.name] } : i));
}

/** The framework saved in Settings for a module (reserved key `choice`), or `fallback` when none is saved or it is gone. */
export function storedChoice(stored: ParamValues | null | undefined, fallback: string | undefined, valid?: string[]): string | undefined {
  const c = stored?.choice;
  return typeof c === 'string' && (!valid || valid.includes(c)) ? c : fallback;
}

/** Stored-defaults map minus entries equal to the factory default (minimal store). */
export function minimalStoredDefaults(inputs: ParamInput[], values: ParamValues): ParamValues {
  const out: ParamValues = {};
  inputs.forEach((i) => {
    if (values[i.name] !== undefined && isModified(i, values)) out[i.name] = values[i.name];
  });
  return out;
}

/** Visible params whose current value differs from the default. */
export function nonDefaultParams(inputs: ParamInput[], values: ParamValues, choice?: string): ParamInput[] {
  return inputs.filter((i) => isVisible(i.visibleWhen, choice, values, inputs) && isModified(i, values));
}

type Translate = (key: string, opts?: Record<string, unknown>) => string;

export function formatParamValue(inp: ParamInput, value: unknown, t?: Translate): string {
  const tr: Translate = t ?? ((_k, o) => String(o?.defaultValue ?? ''));
  if (value === null || value === undefined || value === '') return tr('options.paramsUi.default', { defaultValue: 'default' });
  if (typeof value === 'boolean') return value ? tr('common.yes', { defaultValue: 'Yes' }) : tr('common.no', { defaultValue: 'No' });
  if (Array.isArray(value)) {
    return value.length > 2 ? tr('options.paramsUi.nSelected', { count: value.length, defaultValue: `${value.length} selected` }) : value.join(', ');
  }
  const text = String(value);
  return inp.unit ? `${text} ${inp.unit}` : text;
}

interface ModuleSelection {
  choice?: string;
  choices?: string[];
  inputs?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

/** Per-module entry of the run payload `module_options`, or null when nothing was selected. */
export function buildModulePayload(
  sel: ModuleSelection | undefined,
  opts: { multiSelect?: boolean } | undefined,
): Record<string, unknown> | null {
  if (!sel) return null;
  const hasParams = Object.keys(sel.params || {}).length > 0;
  if (!(sel.choice || sel.choices || Object.keys(sel.inputs || {}).length || hasParams)) return null;
  const payload: Record<string, unknown> = { inputs: sel.inputs };
  if (opts?.multiSelect && sel.choices) payload.choices = sel.choices;
  else if (sel.choice) payload.choice = sel.choice;
  if (hasParams) payload.params = sel.params;
  return payload;
}
