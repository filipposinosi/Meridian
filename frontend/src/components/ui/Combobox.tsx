import React from 'react';
import { Icon } from '@iconify/react/offline';
import { Popover } from './Popover';
import './Combobox.css';

export interface ComboOption {
  value: string;
  label: string;
  meta?: string;
  color?: string;
  /** When true this option is a version/variant of the preceding main tract. */
  isVariant?: boolean;
}

interface ComboboxProps {
  options: ComboOption[];
  onSelect: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  icon?: string;
  emptyText?: string;
  /** Keep the query after selecting (default false: clears + closes). */
  keepQueryOnSelect?: boolean;
}

/**
 * Lattice-styled searchable inline dropdown. Typing filters the option list,
 * which renders in a popover below the input. Selecting an option fires
 * onSelect and (by default) clears + closes.
 */
export const Combobox: React.FC<ComboboxProps> = ({
  options,
  onSelect,
  placeholder = 'Search…',
  disabled,
  icon = 'solar:magnifer-linear',
  emptyText = 'No matches',
  keepQueryOnSelect,
}) => {
  const [query, setQuery] = React.useState('');
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const [anchor, setAnchor] = React.useState<HTMLDivElement | null>(null);
  const uid = React.useId();
  const listboxId = `${uid}-listbox`;

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(o => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
  }, [options, query]);

  React.useEffect(() => { setActive(0); }, [query, open]);

  const activeOptionId = open && filtered.length > 0 ? `${uid}-opt-${active}` : undefined;

  const choose = (opt: ComboOption) => {
    onSelect(opt.value);
    if (keepQueryOnSelect) {
      setOpen(true);
    } else {
      setQuery('');
      setOpen(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive(a => Math.min(a + 1, filtered.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { if (open && filtered[active]) { e.preventDefault(); choose(filtered[active]); } }
    else if (e.key === 'Escape') { setOpen(false); }
  };

  return (
    <div className="lat-combobox">
      <div className={`lat-combobox__field ${disabled ? 'is-disabled' : ''}`} ref={setAnchor}>
        <Icon icon={icon} width={14} className="lat-combobox__icon" aria-hidden="true" />
        <input
          className="lat-combobox__input"
          role="combobox"
          aria-expanded={open && !disabled}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          value={query}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
      </div>
      <Popover open={open && !disabled} anchorEl={anchor} onClose={() => setOpen(false)}>
        <div
          className="lat-combobox__menu lat-popover__body"
          role="listbox"
          id={listboxId}
        >
          {filtered.length === 0 ? (
            <div className="lat-combobox__empty" role="option" aria-disabled="true">{emptyText}</div>
          ) : (
            filtered.map((opt, i) => (
              <button
                key={opt.value}
                id={`${uid}-opt-${i}`}
                type="button"
                role="option"
                aria-selected={i === active}
                className={`lat-combobox__item ${i === active ? 'is-active' : ''}${opt.isVariant ? ' is-variant' : ''}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(opt)}
              >
                {opt.isVariant && <Icon icon="solar:arrow-right-down-bold-duotone" width={12} className="lat-combobox__variant-icon" aria-hidden="true" />}
                {opt.color && <span className="lat-combobox__dot" style={{ background: opt.color }} aria-hidden="true" />}
                <span className="lat-combobox__label" title={opt.label}>{opt.label}</span>
                {opt.meta && <span className="lat-combobox__meta">{opt.meta}</span>}
              </button>
            ))
          )}
        </div>
      </Popover>
    </div>
  );
};

export default Combobox;
