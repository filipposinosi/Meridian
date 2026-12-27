import React from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import './MultiSelect.css';

export interface MultiSelectOption {
  value: string;
  label: string;
}

interface MultiSelectProps {
  label: string;
  options: MultiSelectOption[];
  value: string[];
  onChange: (next: string[]) => void;
  /** Show search input above this option count. Default: 8 */
  searchThreshold?: number;
  emptyText?: string;
  selectedText?: string;
}

export const MultiSelect: React.FC<MultiSelectProps> = ({
  label,
  options,
  value,
  onChange,
  searchThreshold = 8,
  emptyText = 'No results',
  selectedText,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = React.useState('');

  const filtered = query
    ? options.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : options;

  const toggle = (val: string) => {
    const next = value.includes(val) ? value.filter(v => v !== val) : [...value, val];
    onChange(next);
  };

  const countLabel = selectedText ?? `${value.length} selected`;

  return (
    <div className="msel">
      <label className="msel__label">{label}</label>

      {options.length > searchThreshold && (
        <div className="msel__search-wrap">
          <Icon icon="solar:magnifer-linear" className="msel__search-icon" width={12} aria-hidden="true" />
          <input
            className="msel__search"
            type="text"
            placeholder={t('common.searchEllipsis')}
            value={query}
            onChange={e => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      )}

      <div className="msel__list" role="listbox" aria-multiselectable="true" aria-label={label}>
        {filtered.length > 0 ? filtered.map(o => {
          const active = value.includes(o.value);
          return (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={active}
              className={`msel__item${active ? ' is-active' : ''}`}
              onClick={() => toggle(o.value)}
            >
              <span className="msel__item-label">{o.label}</span>
              {active && (
                <Icon
                  icon="solar:check-circle-bold"
                  className="msel__check"
                  width={13}
                  aria-hidden="true"
                />
              )}
            </button>
          );
        }) : (
          <div className="msel__empty">{emptyText}</div>
        )}
      </div>

      <div className="msel__count">{countLabel}</div>
    </div>
  );
};
