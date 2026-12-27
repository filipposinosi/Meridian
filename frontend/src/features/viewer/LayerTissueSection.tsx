import React, { useMemo, useState } from 'react';
import { useTranslation } from '../../locales/useTranslation';
import { canLayerHaveTissue, getLayerTissue, setLayerTissuePreset } from './renderPresets';
import { listTissuePresets, requestTissueLook, type TissueStop } from './tissue';
import { saveTissue } from './tissuePersist';
import { refreshCineLayers } from '../../lib/cineProgram';
import { detectModality, type Modality } from './modality';
import { isDecLayerPath } from './colormaps';
import { TransferFunctionEditor } from './TransferFunctionEditor';

export interface LayerTissueSectionProps {
  nv: any;
  volume: any;
  subject: string;
  path: string;
  planningSafe: boolean;
  /** The layer's preset is gated but the subject has no brain mask. */
  gateMissing?: boolean;
  /** The layer's preset is gated and the subject's brain mask is bound. */
  gateBound?: boolean;
  /** Subject-relative path of the mask that gates this layer. */
  gateMask?: string | null;
  onSkullStrip?: () => void;
  /** Set (to the reason, possibly empty) when SynthStrip is unavailable: disables the button. */
  skullStripDisabledReason?: string;
  /** Fired after the preset changes (the viewer re-evaluates which gate mask to load). */
  onPresetChange?: () => void;
}

const presetSwatch = (stops: TissueStop[]): string => {
  const css = stops.map((s, i) => {
    const m = /^#?([0-9a-f]{6})/i.exec(s.color);
    const v = m ? parseInt(m[1], 16) : 0x888888;
    const a = Math.max(0.25, Math.min(1, s.alpha * 4));
    return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a.toFixed(2)}) ${Math.round((i / Math.max(1, stops.length - 1)) * 100)}%`;
  });
  return `linear-gradient(90deg, ${css.join(', ')})`;
};

/** Per-layer 3D tissue preset picker and expandable transfer-function editor inside LayerActions. */
export const LayerTissueSection: React.FC<LayerTissueSectionProps> = ({
  nv,
  volume,
  subject,
  path,
  planningSafe,
  gateMissing,
  gateBound,
  gateMask,
  onSkullStrip,
  skullStripDisabledReason,
  onPresetChange,
}) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [, setTick] = useState(0);
  const bump = () => setTick(n => n + 1);

  const canTissue = canLayerHaveTissue(nv, volume);
  const tissue = canTissue && volume?.id ? getLayerTissue(nv, volume.id) : null;

  const modality: Modality = useMemo(() => {
    if (tissue?.modality) return tissue.modality;
    if (tissue?.detected?.modality) return tissue.detected.modality;
    try {
      return volume ? detectModality(volume).modality : 'mri';
    } catch {
      return 'mri';
    }
  }, [tissue?.modality, tissue?.detected?.modality, volume]);

  const presets = useMemo(
    () => (canTissue ? listTissuePresets(modality) : []),
    [canTissue, modality],
  );

  const isRgb = volume?.colormap === 'rgb' || isDecLayerPath(path);
  if (!canTissue) {
    return (
      <div className="layer-tissue layer-tissue--glass">
        <div className="layer-tissue__head">
          <span className="layer-tissue__title">{t('viewer.tissue.group')}</span>
        </div>
        <p className="layer-tissue__note">{t(isRgb ? 'viewer.tissue.rgbLayerNote' : 'viewer.tissue.glassLayerNote')}</p>
      </div>
    );
  }

  const selectPreset = (presetId: string | null) => {
    if (planningSafe || !volume?.id) return;
    setLayerTissuePreset(nv, volume.id, presetId);
    refreshCineLayers(nv);
    saveTissue(nv, volume.id, subject, path);
    if (presetId !== null) {
      requestTissueLook(nv, presetId, volume.id);
    }
    bump();
    onPresetChange?.();
  };

  const curveOpen = expanded && !planningSafe;

  return (
    <div
      className={`layer-tissue${planningSafe ? ' is-disabled' : ''}`}
      onClick={e => e.stopPropagation()}
    >
      <div className="layer-tissue__head">
        <span className="layer-tissue__title">{t('viewer.tissue.group')}</span>
        <button
          type="button"
          className="layer-tissue__toggle"
          aria-expanded={curveOpen}
          disabled={planningSafe}
          onClick={() => setExpanded(prev => !prev)}
        >
          {t(curveOpen ? 'viewer.tissue.hideCurve' : 'viewer.tissue.editCurve')}
        </button>
      </div>

      {planningSafe && (
        <p className="layer-tissue__note">{t('viewer.tissue.planningSafeDisabled')}</p>
      )}

      <div className="layer-tissue__chips" role="group" aria-label={t('viewer.tissue.group')}>
        <button
          type="button"
          className={`layer-tissue__chip${!tissue?.preset ? ' is-active' : ''}`}
          aria-pressed={!tissue?.preset}
          disabled={planningSafe}
          onClick={() => selectPreset(null)}
        >
          {t('viewer.tissue.none')}
        </button>
        {presets.map(p => (
          <button
            key={p.id}
            type="button"
            className={`layer-tissue__chip${tissue?.preset === p.id ? ' is-active' : ''}`}
            aria-pressed={tissue?.preset === p.id}
            disabled={planningSafe}
            onClick={() => selectPreset(p.id)}
          >
            <span
              className="layer-tissue__swatch"
              style={{ background: presetSwatch(p.stops) }}
              aria-hidden="true"
            />
            <span>{t(p.labelKey)}</span>
          </button>
        ))}
      </div>

      {gateBound && !gateMissing && !planningSafe && (
        <p className="layer-tissue__note" title={gateMask ?? undefined}>
          {t('viewer.tissue.gateBound')}{gateMask ? <> · <code>{gateMask.split(/[\\/]/).pop()}</code></> : null}
        </p>
      )}

      {gateMissing && !planningSafe && (
        <div className="layer-tissue__gate">
          <p className="layer-tissue__note">{t('viewer.tissue.gateNoMask')}</p>
          {onSkullStrip && (
            <button type="button" className="layer-tissue__toggle" disabled={skullStripDisabledReason !== undefined} title={skullStripDisabledReason || undefined} onClick={onSkullStrip}>
              {t('viewer.tissue.gateSkullStrip')}
            </button>
          )}
        </div>
      )}

      {curveOpen && (
        <div className="layer-tissue__curve-wrap">
          <TransferFunctionEditor
            key={volume?.id ?? path}
            nv={nv}
            volume={volume}
            subject={subject}
            path={path}
            onChanged={bump}
          />
        </div>
      )}
    </div>
  );
};

export default LayerTissueSection;
