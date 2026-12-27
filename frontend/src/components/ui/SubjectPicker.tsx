import React from 'react';
import { Icon } from '@iconify/react/offline';
import { Button } from './Button';
import { Popover } from './Popover';
import './Combobox.css';

export interface SubjectPickerSubject {
  id: string;
}

interface SubjectPickerProps {
  subjects: SubjectPickerSubject[];
  selected: string[];
  onChange: (next: string[]) => void;
  /** Short noun used as popover title and trigger text, e.g. "Subjects". */
  label: string;
  allLabel: string;
  clearLabel: string;
  searchPlaceholder: string;
  emptyText: string;
  /** Trigger text when nothing is selected, e.g. "Select subjects". */
  idleLabel: string;
  /** Show the search field once the list is at least this long. Default 6. */
  searchThreshold?: number;
}

/**
 * Compact multi-select popover for choosing a subject cohort: a trigger
 * button showing the current selection count, opening a searchable,
 * toggle-checked list. Shared by the cross-subject tractometry and
 * connectivity views so both offer the identical control.
 */
export const SubjectPicker: React.FC<SubjectPickerProps> = ({
  subjects,
  selected,
  onChange,
  label,
  allLabel,
  clearLabel,
  searchPlaceholder,
  emptyText,
  idleLabel,
  searchThreshold = 6,
}) => {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return subjects;
    return subjects.filter(s => s.id.toLowerCase().includes(q));
  }, [subjects, query]);

  const toggle = (id: string) => {
    onChange(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
  };

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(e) => { setAnchor(e.currentTarget); setOpen(o => !o); setQuery(''); }}
        style={open ? { borderColor: 'var(--primary-text)', boxShadow: 'var(--ring-primary)' } : undefined}
      >
        <Icon icon="solar:users-group-rounded-bold-duotone" width={14} />
        <span>{selected.length > 0 ? `${selected.length} ${label}` : idleLabel}</span>
        <Icon icon={open ? 'solar:alt-arrow-up-bold' : 'solar:alt-arrow-down-bold'} width={12} />
      </Button>

      <Popover open={open} anchorEl={anchor} onClose={() => setOpen(false)} width={300}>
        <div className="lat-popover__header">
          <span className="lat-popover__header-title">{label}</span>
          <div className="lat-popover__header-actions">
            <button type="button" className="lat-popover__link" onClick={(e) => { e.stopPropagation(); onChange(subjects.map(s => s.id)); }}>
              {allLabel}
            </button>
            {selected.length > 0 && (
              <button type="button" className="lat-popover__link" onClick={(e) => { e.stopPropagation(); onChange([]); }}>
                {clearLabel}
              </button>
            )}
          </div>
        </div>

        {subjects.length > searchThreshold && (
          <div className="lat-popover__search">
            <div className="lat-combobox__field">
              <Icon icon="solar:magnifer-linear" width={13} className="lat-combobox__icon" aria-hidden="true" />
              <input
                className="lat-combobox__input"
                value={query}
                placeholder={searchPlaceholder}
                autoFocus
                onChange={(e) => setQuery(e.target.value)}
                onClick={(e) => e.stopPropagation()}
              />
            </div>
          </div>
        )}

        <div className="lat-popover__body" role="listbox" aria-multiselectable="true">
          {filtered.length === 0 ? (
            <div className="lat-popover__empty">{emptyText}</div>
          ) : (
            filtered.map((s) => {
              const isSel = selected.includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  className={`lat-popover__item ${isSel ? 'selected' : ''}`}
                  onClick={(e) => { e.stopPropagation(); toggle(s.id); }}
                >
                  <Icon icon="solar:brain-bold-duotone" width={14} />
                  <span className="lat-popover__item__label" style={{ fontFamily: 'var(--font-mono)' }}>{s.id}</span>
                  {isSel && <Icon icon="solar:check-circle-bold" width={14} style={{ color: 'var(--primary-text)', flexShrink: 0 }} />}
                </button>
              );
            })
          )}
        </div>
      </Popover>
    </>
  );
};

export default SubjectPicker;
