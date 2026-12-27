import { useTranslation } from '../../locales/useTranslation';
import { Act, InspectorGroup } from './InspectorParts';

export interface StructureActionsProps {
  focused: boolean;
  shown: boolean;
  onFocus: () => void;
  onClearFocus: () => void;
  onToggleShown: () => void;
}

/** Actions for a selected parcellation label (name, id and parcellation are in the card header). */
export function StructureActions(p: StructureActionsProps) {
  const { t } = useTranslation();
  return (
    <InspectorGroup title={t('subjectRecap.inspector.display')}>
      {p.focused
        ? <Act icon="solar:close-circle-linear" label={t('subjectRecap.inspector.clearFocus')} onClick={p.onClearFocus} />
        : <Act icon="solar:target-linear" label={t('subjectRecap.inspector.focus')} onClick={p.onFocus} />}
      <Act
        icon={p.shown ? 'solar:eye-closed-bold' : 'solar:eye-bold'}
        label={p.shown ? t('subjectRecap.inspector.hide') : t('subjectRecap.inspector.show')}
        onClick={p.onToggleShown}
      />
    </InspectorGroup>
  );
}
