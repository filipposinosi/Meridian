import { Icon } from '@iconify/react/offline';
import { Button } from '../ui';
import { useTranslation } from '../../locales/useTranslation';
import { formatNumber } from '../../lib/format';
import { type UseResectionApi } from './useResection';
import './ResectionPanel.css';

interface Props {
  api: UseResectionApi;
  className?: string;
}

/**
 * Resection control panel. Visually consistent with the rest of the recap
 * glass-toolbar / UI button kit.
 */
export function ResectionPanel({ api, className }: Props) {
  const { t } = useTranslation();
  const disabled = !api.ready;
  const rootClass = `resection-panel${disabled ? ' is-disabled' : ''}${className ? ' ' + className : ''}`;

  return (
    <div className={rootClass}>
      <div className="resection-panel__header">
        <div className="resection-panel__header-title">
          <Icon icon="solar:scissors-bold-duotone" width={16} />
          <span>{t('resection.title')}</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => api.setEnabled(false)}
          title={t('resection.close')}
          aria-label={t('resection.close')}
        >
          <Icon icon="solar:close-circle-bold" width={14} />
        </Button>
      </div>

      <div className="resection-panel__mode" role="group" aria-label={t('resection.toolAria')}>
        {(['resect', 'displace'] as const).map((tool) => (
          <button
            key={tool}
            type="button"
            className={`resection-panel__mode-btn${api.tool === tool ? ' is-active' : ''}`}
            aria-pressed={api.tool === tool}
            disabled={disabled}
            onClick={() => api.setTool(tool)}
          >
            {(tool === 'resect' ? t('resection.toolResect') : t('resection.toolDisplace'))}
          </button>
        ))}
      </div>

      <div className="resection-panel__row">
        <label className="resection-panel__label" htmlFor="resection-brush-radius">
          <span>{t('resection.brushRadius')}</span>
          <span className="resection-panel__value">{formatNumber(api.brushRadiusMm, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} mm</span>
        </label>
        <input
          id="resection-brush-radius"
          className="resection-panel__slider"
          type="range" min={1} max={30} step={0.5}
          value={api.brushRadiusMm}
          disabled={disabled}
          onChange={(e) => api.setBrushRadius(parseFloat(e.target.value))}
        />
      </div>

      {api.tool === 'displace' ? (
        <>
          <div className="resection-panel__mode" role="group" aria-label={t('resection.pushModeAria')}>
            {(['radial', 'smudge'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`resection-panel__mode-btn${api.pushMode === m ? ' is-active' : ''}`}
                aria-pressed={api.pushMode === m}
                disabled={disabled}
                title={(m === 'radial' ? t('resection.pushRadialTooltip') : t('resection.pushSmudgeTooltip'))}
                onClick={() => api.setPushMode(m)}
              >
                {(m === 'radial' ? t('resection.pushRadial') : t('resection.pushSmudge'))}
              </button>
            ))}
          </div>
          <div className="resection-panel__row">
            <label className="resection-panel__label" htmlFor="resection-displace-force">
              <span>{t('resection.displaceForce')}</span>
              <span className="resection-panel__value">{`${Math.round(api.displaceForcePct)}%`}</span>
            </label>
            <input
              id="resection-displace-force"
              className="resection-panel__slider"
              type="range" min={1} max={100} step={1}
              value={api.displaceForcePct}
              disabled={disabled}
              onChange={(e) => api.setDisplaceForcePct(parseFloat(e.target.value))}
              title={t('resection.displaceForceTooltip')}
            />
          </div>
        </>
      ) : (
        <>
          <div className="resection-panel__row">
            <label className="resection-panel__label" htmlFor="resection-force">
              <span>{t('resection.force')}</span>
              <span className="resection-panel__value">
                {api.forcePct === 0 ? t('resection.forceSurface') : `${Math.round(api.forcePct)}%`}
              </span>
            </label>
            <input
              id="resection-force"
              className="resection-panel__slider"
              type="range" min={0} max={100} step={1}
              value={api.forcePct}
              disabled={disabled}
              onChange={(e) => api.setForcePct(parseFloat(e.target.value))}
              title={t('resection.forceTooltip')}
            />
          </div>

          <div className="resection-panel__mode" role="group" aria-label={t('resection.modeAria')}>
            <button
              type="button"
              className={`resection-panel__mode-btn${api.mode === 'derivedVolume' ? ' is-active' : ''}`}
              aria-pressed={api.mode === 'derivedVolume'}
              disabled={disabled}
              onClick={() => api.setMode('derivedVolume')}
            >
              {t('resection.carve')}
            </button>
            <button
              type="button"
              className={`resection-panel__mode-btn${api.mode === 'displayOnly' ? ' is-active' : ''}`}
              aria-pressed={api.mode === 'displayOnly'}
              disabled={disabled}
              onClick={() => api.setMode('displayOnly')}
            >
              {t('resection.markOnly')}
            </button>
          </div>
        </>
      )}

      <div className="resection-panel__actions">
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
      </div>

      <div className="resection-panel__footer">
        <span>
          <span className={`resection-panel__status-dot${api.enabled ? ' is-active' : ''}`} />
          {disabled ? t('resection.loading') : api.enabled ? (api.tool === 'displace' ? t('resection.dragToDisplace') : t('resection.dragToCarve')) : t('resection.idle')}
        </span>
        <span className="resection-panel__value">{t('resection.voxels', { count: api.maskedVoxels, formattedCount: formatNumber(api.maskedVoxels) })}</span>
      </div>
    </div>
  );
}
