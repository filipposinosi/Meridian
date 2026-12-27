import { memo } from 'react';
import { useTranslation } from 'react-i18next';

export const FocusChip = memo(function FocusChip({ name, onClear }: { name: string; onClear: () => void }) {
  const { t } = useTranslation();
  const label = t('subjectRecap.focusClear', { defaultValue: 'Clear focus' });
  return (
    <div className="recap-focus-chip" role="status">
      <span className="recap-focus-chip-name">{name}</span>
      <button type="button" className="recap-focus-chip-clear" aria-label={label} title={label} onClick={onClear}>
        ×
      </button>
    </div>
  );
});
