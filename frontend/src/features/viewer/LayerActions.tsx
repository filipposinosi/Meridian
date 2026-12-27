import { useState, type ReactElement } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { Popover } from '../../components/ui';
import { Act, InspectorGroup, ModeAct, Wide } from './InspectorParts';
import { LayerTissueSection } from './LayerTissueSection';
import type { DisplayMode } from './layerDisplayMode';
import { SKIN_LAYER_PATH } from './colormaps';
import { isLabelOrMaskPath } from './liveRegistration';

export interface LayerActionsProps {
  /** The selected layer (null = nothing selected). */
  path: string | null;
  isVisible: boolean;
  isAddingFile: boolean;
  firstAnatVolume: string | null;
  /** Effective reference volume (the starred layer). */
  referencePath: string | null;
  onSetReference: (path: string) => void;
  /** True while the layer is being live-registered: its star is disabled until the run ends. */
  isRegistering?: (path: string) => boolean;
  /** Live-registration status of a layer (liveRegStates[p]?.status). */
  registrationStatus?: (path: string) => string | undefined;
  isMesh: boolean;
  mode: DisplayMode;
  onCycleMode: () => void;
  removeFileFromRail: (path: string) => void;
  /** Deletes the layer's file from disk (after an inline confirm). Omitted = no button. */
  onDeleteFile?: (path: string) => void;
  renderInlineLayerOpacity: (p: string) => ReactElement;
  renderLayerColormapPicker: (p: string) => ReactElement;
  renderLayerControls: (p: string) => ReactElement | null;
  /** "Find in files": reveals the file in the OS file manager. */
  revealFileInTree: (path: string) => void;
  /** Start live registration of this layer to the reference (hidden for the reference / registered / unregisterable layers). */
  registration?: { canRun: boolean; onRun: () => void };
  /** SynthStrip for this layer: omitted = no button. */
  skullStrip?: { /** loaded volume classifies as continuous (classifyVolume) */ continuous: boolean; available: boolean; reason?: string; running: boolean; onRun: () => void };
  /** Per-layer 3D tissue controls (rendered inside Display when visible & non-mesh/non-skin). */
  tissue?: { nv: any; volume: any; subject: string; path: string; planningSafe: boolean; gateMissing?: boolean; gateBound?: boolean; gateMask?: string | null; onSkullStrip?: () => void; skullStripDisabledReason?: string; onPresetChange?: () => void } | null;
}

/** The selected layer's actions, grouped Display / Analyse / Manage. */
export function LayerActions(p: LayerActionsProps) {
  const { t } = useTranslation();
  const path = p.path;
  const ti = (k: string) => t(`subjectRecap.inspector.${k}`);
  const [confirmAnchor, setConfirmAnchor] = useState<HTMLElement | null>(null);
  // The main volume and the synthetic skin have no deletable file of their own here.
  const canDelete = !!p.onDeleteFile && !!path && path !== SKIN_LAYER_PATH && path !== p.firstAnatVolume && /^(processed|derivatives)\//.test(path);
  const isRef = !!path && path === p.referencePath;
  // Label/mask volumes are never a registration reference (the current one still shows its star).
  const canRef = !!path && path !== SKIN_LAYER_PATH && !p.isMesh && (isRef || !isLabelOrMaskPath(path));
  const busy = !!path && !isRef && !!p.isRegistering?.(path);
  // Offered for a raw (native / stopped / failed) live layer; the star/registered/in-flight states hide or busy it.
  const regStatus = path ? p.registrationStatus?.(path) : undefined;
  const canRegister = !!path && !isRef && !p.isMesh && !!p.registration?.canRun && (regStatus === undefined || regStatus === 'native' || regStatus === 'failed' || regStatus === 'registering');
  const controls = path && p.isVisible ? p.renderLayerControls(path) : null;
  const refLabel = isRef ? t('subjectRecap.liveReg.referenceVolume', { defaultValue: 'Reference volume' })
    : busy ? t('subjectRecap.liveReg.referenceBusy', { defaultValue: 'Available when registration finishes' })
    : t('subjectRecap.liveReg.setReference', { defaultValue: 'Set as reference' });
  return (
    <>
      {p.isAddingFile && (
        <div className="recap-rail-spinner">
          <Icon icon="solar:loader-bold" width={13} className="spin" />
          <span>{t('subjectRecap.registeringLoading', { defaultValue: 'Aligning to common space & loading…' })}</span>
        </div>
      )}
      {path && (
        <>
          <InspectorGroup title={ti('display')}>
            <ModeAct mode={p.mode} onCycle={p.onCycleMode} />
            {p.isVisible && p.renderLayerColormapPicker(path)}
            <Wide>{p.renderInlineLayerOpacity(path)}</Wide>
            {controls && <Wide>{controls}</Wide>}
            {p.tissue && p.isVisible && !p.isMesh && path !== SKIN_LAYER_PATH && (
              <Wide><LayerTissueSection {...p.tissue} /></Wide>
            )}
          </InspectorGroup>
          <InspectorGroup title={ti('analyse')}>
            {canRef && (
              <Act
                icon={isRef ? 'solar:star-bold' : 'solar:star-linear'}
                label={isRef ? ti('reference') : ti('setReference')}
                title={refLabel}
                pressed={isRef}
                disabled={busy}
                onClick={() => { if (!isRef && !busy) p.onSetReference(path); }}
              />
            )}
            {canRegister && (
              <Act
                icon="solar:routing-2-linear"
                label={busy ? ti('registerBusy') : ti('registerToReference')}
                title={busy ? ti('registerBusy') : ti('registerToReferenceHint')}
                busy={busy}
                disabled={busy}
                onClick={() => { if (!busy) p.registration!.onRun(); }}
              />
            )}
            {p.skullStrip?.continuous && !p.isMesh && path !== SKIN_LAYER_PATH && (
              <Act
                icon="solar:magic-stick-3-linear"
                label={p.skullStrip.running ? ti('skullStripRunning') : ti('skullStrip')}
                title={p.skullStrip.available ? ti('skullStrip') : (p.skullStrip.reason || ti('skullStripMissing'))}
                busy={p.skullStrip.running}
                disabled={!p.skullStrip.available || p.skullStrip.running}
                onClick={p.skullStrip.onRun}
              />
            )}
          </InspectorGroup>
          <InspectorGroup title={ti('manage')}>
            <Act icon="solar:folder-open-linear" label={ti('reveal')} title={path.split('/').pop() || path} onClick={() => p.revealFileInTree(path)} />
            <Act icon="solar:close-circle-linear" label={t('common.remove', { defaultValue: 'Remove' })} onClick={() => p.removeFileFromRail(path)} />
            {canDelete && (
              <Act
                danger
                icon="solar:trash-bin-minimalistic-bold"
                label={ti('deleteFile')}
                title={path.split('/').pop() || path}
                onClick={(e) => setConfirmAnchor(confirmAnchor ? null : e.currentTarget)}
              />
            )}
          </InspectorGroup>
          {canDelete && (
            <Popover open={!!confirmAnchor} anchorEl={confirmAnchor} onClose={() => setConfirmAnchor(null)} align="right" width={220}>
              <div className='tract-delete-confirm-pop'>
                <span>{ti('deleteFileConfirm')}</span>
                <div className='tract-delete-actions'>
                  <button className='tract-delete-confirm-btn tract-delete-cancel' onClick={(e) => { e.stopPropagation(); setConfirmAnchor(null); }}>
                    {t('visualization.cancel')}
                  </button>
                  <button className='tract-delete-confirm-btn tract-delete-action' onClick={(e) => { e.stopPropagation(); setConfirmAnchor(null); p.onDeleteFile!(path); }}>
                    {t('visualization.delete')}
                  </button>
                </div>
              </div>
            </Popover>
          )}
        </>
      )}
    </>
  );
}
