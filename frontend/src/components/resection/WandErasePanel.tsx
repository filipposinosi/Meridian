import { Icon } from '@iconify/react/offline';
import { Button } from '../ui';
import { useTranslation } from '../../locales/useTranslation';
import { formatNumber } from '../../lib/format';
import type { UseResectionApi } from './useResection';

interface Props {
  /** Resection API — erase commits flow through the same masks/history. */
  api: UseResectionApi;
  /** Exits wand-erase mode. */
  onClose: () => void;
}

/**
 * Slim wand-erase panel: undo/redo/reset + hidden-voxel count only.
 * Deliberately separate from ResectionPanel — no brush radius/force or
 * carve/mark controls in erase mode.
 */
export function WandErasePanel({ api, onClose }: Props) {
  const { t } = useTranslation();
  const disabled = !api.ready;
  return (
    <div className="glass-toolbox-inner">
      <div className="glass-toolbox-row" style={{ justifyContent: 'space-between' }}>
        <span className="glass-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Icon icon="solar:magic-stick-3-bold-duotone" width={14} />
          {t('resection.wandErase')}
        </span>
        <Button variant="ghost" size="sm" onClick={onClose} title={t('resection.exitErase')} aria-label={t('resection.exitErase')}>
          <Icon icon="solar:close-circle-bold" width={14} />
        </Button>
      </div>
      <div className="glass-toolbox-row">
        <Button variant="ghost" size="sm" disabled={disabled || !api.hasUndo} onClick={api.undo}>
          <Icon icon="solar:undo-left-bold" width={12} />
          <span>{t('resection.undo')}</span>
        </Button>
        <Button variant="ghost" size="sm" disabled={disabled || !api.hasRedo} onClick={api.redo}>
          <Icon icon="solar:undo-right-bold" width={12} />
          <span>{t('resection.redo')}</span>
        </Button>
        <Button variant="danger" size="sm" disabled={disabled} onClick={api.reset}>
          <Icon icon="solar:restart-bold" width={12} />
          <span>{t('resection.reset')}</span>
        </Button>
        <span className="glass-value" style={{ marginLeft: 'auto' }}>
          {t('resection.voxels', { count: api.maskedVoxels, formattedCount: formatNumber(api.maskedVoxels) })}
        </span>
      </div>
    </div>
  );
}
