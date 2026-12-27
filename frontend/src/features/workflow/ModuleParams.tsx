import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  effectiveValue,
  isModified,
  isVisible,
  type ParamInput,
  type ParamTier,
  type ParamValues,
} from './paramLogic';
import { Select } from '../../components/ui/Select';
import { Toggle } from '../../components/ui/Toggle';
import './ModuleParams.css';

interface Props {
  module: string;
  inputs: ParamInput[];
  values: ParamValues;
  choice?: string;
  onChange: (name: string, value: unknown) => void;
  onReset: (name: string) => void;
  /** Receives the names of the params visible for the active choice: only those should be reset. */
  onResetAll: (visibleNames: string[]) => void;
  disabled?: boolean;
}

function NumberField({
  inp, value, disabled, onChange, id,
}: { inp: ParamInput; value: unknown; disabled?: boolean; onChange: (v: number | null) => void; id: string }) {
  const { t } = useTranslation();
  const text = value === null || value === undefined ? '' : String(value);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  return (
    <input
      id={id}
      type="number"
      className="mp-input"
      value={draft}
      min={inp.min}
      max={inp.max}
      step={inp.step ?? (inp.type === 'integer' ? 1 : 'any')}
      placeholder={inp.nullable ? t('options.paramsUi.default', { defaultValue: 'default' }) : undefined}
      disabled={disabled}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw === '') {
          if (inp.nullable) onChange(null);
          return;
        }
        const n = Number(raw);
        if (Number.isFinite(n)) onChange(inp.type === 'integer' ? Math.trunc(n) : n);
      }}
      onBlur={() => setDraft(text)}
    />
  );
}

function Field({
  uid, inp, value, disabled, onChange, onReset,
}: {
  uid: string; inp: ParamInput; value: unknown; disabled?: boolean;
  onChange: (v: unknown) => void; onReset: () => void;
}) {
  const { t } = useTranslation();
  const id = `${uid}-${inp.name}`;
  const label = inp.labelKey ? t(inp.labelKey, { defaultValue: inp.label ?? inp.name }) : inp.label ?? inp.name;
  const help = inp.help || inp.helpKey
    ? (inp.helpKey ? t(inp.helpKey, { defaultValue: inp.help ?? '' }) : inp.help)
    : undefined;
  const modified = isModified(inp, { [inp.name]: value });
  const hasRange = inp.type !== 'multiselect' && (inp.min !== undefined || inp.max !== undefined);

  const kind = inp.type === 'boolean' ? 'inline' : inp.type === 'multiselect' ? 'block' : 'side';
  let control: React.ReactNode;
  if (inp.type === 'boolean') {
    control = (
      <Toggle id={id} ariaLabel={label} ariaDescribedBy={help ? `${id}-help` : undefined} checked={!!value}
        disabled={disabled} onChange={onChange} />
    );
  } else if (inp.type === 'select') {
    control = (
      <Select id={id} className="mp-select" value={String(value ?? '')} disabled={disabled}
        onChange={(e) => onChange(e.target.value)}>
        {(inp.options || []).map((o) => (
          <option key={o.value} value={o.value}>{o.label ?? o.value}</option>
        ))}
      </Select>
    );
  } else if (inp.type === 'multiselect') {
    const arr = Array.isArray(value) ? (value as string[]) : [];
    control = (
      <div className="mp-chips" role="group" aria-labelledby={`${id}-label`}>
        {(inp.options || []).map((o) => {
          const on = arr.includes(o.value);
          return (
            <label key={o.value} className={on ? 'mp-chip on' : 'mp-chip'}>
              <input type="checkbox" checked={on} disabled={disabled || (on && inp.min !== undefined && arr.length <= inp.min)}
                onChange={() => onChange(on ? arr.filter((v) => v !== o.value) : [...arr, o.value])} />
              <span>{o.label ?? o.value}</span>
            </label>
          );
        })}
      </div>
    );
  } else {
    control = <NumberField id={id} inp={inp} value={value} disabled={disabled} onChange={onChange} />;
  }

  return (
    <div className={`mp-field mp-field--${kind}${modified ? ' modified' : ''}`} data-param={inp.name}>
      <div className="mp-text">
        <div className="mp-head">
          <label id={`${id}-label`} htmlFor={kind !== 'block' ? id : undefined} className="mp-label" title={help || undefined}>
            {modified && (
              <span className="mp-dot" role="img" aria-label={t('options.paramsUi.modified', { defaultValue: 'Modified' })} />
            )}
            {label}
          </label>
          {inp.unit && <span className="mp-mono mp-meta">{inp.unit}</span>}
          {hasRange && (
            <span className="mp-mono mp-meta">{inp.min ?? ''}&ndash;{inp.max ?? ''}</span>
          )}
          {modified && (
            <button type="button" className="mp-reset" disabled={disabled} onClick={onReset}
              aria-label={t('options.paramsUi.resetField', { defaultValue: 'Reset {{label}}', label })}>
              {t('options.paramsUi.reset', { defaultValue: 'Reset' })}
            </button>
          )}
        </div>
        {help && <p id={`${id}-help`} className="mp-help">{help}</p>}
      </div>
      <div className="mp-control">{control}</div>
    </div>
  );
}

const TIERS: ParamTier[] = ['basic', 'advanced', 'expert'];

export default function ModuleParams({
  module, inputs, values, choice, onChange, onReset, onResetAll, disabled,
}: Props) {
  const { t } = useTranslation();
  const uid = `mp-${module}-${useId().replace(/:/g, '')}`;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const visible = inputs.filter((i) => isVisible(i.visibleWhen, choice, values, inputs));
  if (visible.length === 0) return null;
  const anyModified = visible.some((i) => isModified(i, values));

  const renderFields = (list: ParamInput[]) => {
    const groups: { group: string; items: ParamInput[] }[] = [];
    list.forEach((i) => {
      const g = i.group || '';
      const last = groups.find((x) => x.group === g);
      if (last) last.items.push(i); else groups.push({ group: g, items: [i] });
    });
    return groups.map((g) => (
      <div key={g.group || '_'} className="mp-group">
        {g.group && <div className="mp-group-title">{t(`options.paramsGroups.${g.group}`, { defaultValue: g.group })}</div>}
        {g.items.map((inp) => (
          <Field key={inp.name} uid={uid} inp={inp} value={effectiveValue(inp, values)} disabled={disabled}
            onChange={(v) => onChange(inp.name, v)} onReset={() => onReset(inp.name)} />
        ))}
      </div>
    ));
  };

  return (
    <div className="mp-root" data-module={module}>
      {anyModified && (
        <div className="mp-toolbar">
          <button type="button" className="mp-reset" disabled={disabled} onClick={() => onResetAll(visible.map((i) => i.name))}>
            {t('options.paramsUi.resetAll', { defaultValue: 'Reset all' })}
          </button>
        </div>
      )}
      {TIERS.map((tier) => {
        const list = visible.filter((i) => (i.tier || 'basic') === tier);
        if (list.length === 0) return null;
        if (tier === 'basic') return <div key={tier} className="mp-tier">{renderFields(list)}</div>;
        const modCount = list.filter((i) => isModified(i, values)).length;
        const isOpen = open[tier] ?? modCount > 0;
        const bodyId = `${uid}-${tier}`;
        return (
          <div key={tier} className="mp-tier">
            <button type="button" className="mp-disclosure" aria-expanded={isOpen} aria-controls={bodyId}
              onClick={() => setOpen((o) => ({ ...o, [tier]: !isOpen }))}>
              <span className="mp-caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
              <span>{t(`options.paramsUi.${tier}`, { defaultValue: tier === 'advanced' ? 'Advanced' : 'Expert' })}</span>
              <span className="mp-mono mp-count">{modCount > 0 ? `${modCount}/${list.length}` : list.length}</span>
            </button>
            {isOpen && (
              <div id={bodyId} className="mp-body">
                {tier === 'expert' && (
                  <p className="mp-note">
                    {t('options.paramsUi.expertNote', { defaultValue: 'Expert settings may change results. Change only if you know the effect.' })}
                  </p>
                )}
                {renderFields(list)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
