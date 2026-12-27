import React from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import type { Subject, ViewType } from '../types';
import './CommandPalette.css';

type CommandPaletteProps = {
  open: boolean;
  subjects: Subject[];
  selectedSubject: string;
  onClose: () => void;
  onNavigate: (view: ViewType, subjectId?: string) => void;
  onOpenSettings: () => void;
};

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  subjects,
  selectedSubject,
  onClose,
  onNavigate,
  onOpenSettings,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = React.useState('');
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement as HTMLElement | null;
    setQuery('');
    window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => { const el = triggerRef.current; if (el && document.contains(el)) el.focus(); };
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const commands = [
    { id: 'home', label: 'Overview', group: 'Navigate', action: () => onNavigate('home') },
    { id: 'subjects', label: 'Subjects', group: 'Navigate', action: () => onNavigate('subjects') },
    { id: 'add-subject', label: 'Add subject', group: 'Navigate', action: () => onNavigate('add-subject') },
    { id: 'workflow', label: 'Workflow', group: 'Navigate', action: () => onNavigate('detail') },
    { id: 'viewer', label: 'Viewer', group: 'Navigate', action: () => onNavigate('viz') },
    { id: 'analysis', label: 'Analysis', group: 'Navigate', action: () => onNavigate('analysis') },
    { id: 'settings', label: 'Settings', group: 'Action', action: onOpenSettings },
    ...subjects.map(subject => ({
      id: `subject-${subject.id}`,
      label: subject.id,
      group: 'Subjects',
      action: () => onNavigate('viz', subject.id),
    })),
  ];

  const filtered = commands
    .filter(command => command.label.toLowerCase().includes(query.trim().toLowerCase()))
    .slice(0, 12);

  return (
    <div className="cmd-overlay" onClick={onClose}>
      <div className="cmd-panel" role="dialog" aria-modal="true" aria-label={t('common.commandPalette')} onClick={event => event.stopPropagation()}>
        <div className="cmd-search">
          <Icon icon="solar:magnifer-linear" width={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t('common.searchOrJump')}
            aria-label={t('common.searchOrJump')}
          />
          <span className="cmd-key">esc</span>
        </div>
        <div className="cmd-list">
          {filtered.map(command => (
            <button
              key={command.id}
              type="button"
              className={command.id === `subject-${selectedSubject}` ? 'cmd-item is-active' : 'cmd-item'}
              onClick={() => {
                command.action();
                onClose();
              }}
            >
              <span className="cmd-item__group">{command.group}</span>
              <span className="cmd-item__label">{command.label}</span>
            </button>
          ))}
          {filtered.length === 0 && <div className="cmd-empty">{t('common.noMatches')}</div>}
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
