import { useTranslation } from '../../locales/useTranslation';
import { Act, InspectorGroup, ModeAct } from './InspectorParts';
import type { DisplayMode } from './layerDisplayMode';
import { rgbaToCss } from './searchOptions';

export interface NetworkActionsProps {
  /** Compound key of the selected network (null = nothing selected). */
  netKey: string | null;
  color: [number, number, number, number];
  isVisible: boolean;
  streamlinesOn: boolean;
  mode: DisplayMode;
  onCycleMode: () => void;
  onColor: (anchor: HTMLElement) => void;
  toggleStreamlines: () => void;
  remove: () => void;
}

/** The selected network's actions, grouped Display / Manage. */
export function NetworkActions(p: NetworkActionsProps) {
  const { t } = useTranslation();
  if (!p.netKey) return null;
  const ti = (k: string) => t(`subjectRecap.inspector.${k}`);
  return (
    <>
      <InspectorGroup title={ti('display')}>
        <ModeAct mode={p.mode} onCycle={p.onCycleMode} />
        <Act icon="solar:graph-new-bold-duotone" label={ti('streamlines')} title={t('subjectRecap.index.showStreamlines')} pressed={p.streamlinesOn} onClick={p.toggleStreamlines} />
        {p.isVisible && <Act icon="" swatch={rgbaToCss(p.color)} label={ti('color')} title={t('subjectRecap.changeNetworkColor')} onClick={e => p.onColor(e.currentTarget)} />}
      </InspectorGroup>
      <InspectorGroup title={ti('manage')}>
        <Act icon="solar:close-circle-linear" label={t('common.remove', { defaultValue: 'Remove' })} onClick={p.remove} />
      </InspectorGroup>
    </>
  );
}
