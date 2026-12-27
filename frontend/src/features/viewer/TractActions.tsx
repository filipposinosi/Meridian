import React from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { Popover } from '../../components/ui';
import { Tooltip } from '../../components/animations/Tooltip';
import { Act, InspectorGroup, ModeAct, Wide } from './InspectorParts';
import type { DisplayMode } from './layerDisplayMode';
import { isVirtualTractPath, sanitizeEntityName, sanitizeInputSpaces } from './tractNames';
import { rgbaToCss } from './searchOptions';

export interface LabelDef { id: number; name: string; value: number; editing?: boolean; tractPath: string }

export interface TractActionsProps {
  /** The selected tract. */
  tract: { name: string; path: string };
  mode: DisplayMode;
  onCycleMode: () => void;
  /** Scrolls to the lesion-distance panel; omitted when the subject has no lesion mask. */
  onLesionDistance?: () => void;
  addLabel: (tractPath: string) => void;
  commitTractRename: (oldPath: string, rawNewName: string) => Promise<void>;
  deleteConfirmTract: string | null;
  deleteLabel: (labelId: number) => Promise<void>;
  expandedTractROI: string | null;
  filteringTracts: Set<string>;
  getTractColor: (tractPath: string) => [number, number, number, number];
  handleDeleteTract: (tractPath: string, tractName: string) => Promise<void>;
  handleFilterTract: (tractPath: string) => Promise<void>;
  hiddenLabels: Set<number>;
  isTractDirectional: (tractPath: string) => boolean;
  labels: LabelDef[];
  launchBundleTracking: (tractPath: string, tractName: string) => Promise<void>;
  loadTractROIs: (tractPath: string) => Promise<void>;
  menuAnchor: HTMLElement | null;
  removeRoiGroup: (path: string) => void;
  renameCancelledRef: MutableRefObject<boolean>;
  renameROIFile: (labelId: number, oldName: string, newName: string) => Promise<void>;
  renamingTract: { path: string; value: string } | null;
  selectRoiLabel: (val: number) => void;
  selectedLabel: number;
  setColorPickerAnchor: Dispatch<SetStateAction<HTMLElement | null>>;
  setColorPickerTarget: Dispatch<SetStateAction<{ kind: 'tract' | 'network'; id: string } | null>>;
  setDeleteConfirmTract: Dispatch<SetStateAction<string | null>>;
  setExpandedTractROI: Dispatch<SetStateAction<string | null>>;
  setHoveredTractPath: Dispatch<SetStateAction<string | null>>;
  setLabels: Dispatch<SetStateAction<LabelDef[]>>;
  setMenuAnchor: Dispatch<SetStateAction<HTMLElement | null>>;
  setRenamingTract: Dispatch<SetStateAction<{ path: string; value: string } | null>>;
  setShowTractometryModal: Dispatch<SetStateAction<boolean>>;
  toggleLabelVisibility: (labelValue: number) => void;
}

/** The selected tract's actions, grouped Display / Analyse / Manage. */
export function TractActions(props: TractActionsProps) {
  const { t } = useTranslation();
  const {
    tract, mode, onCycleMode, onLesionDistance, addLabel, deleteConfirmTract, deleteLabel, expandedTractROI,
    filteringTracts, getTractColor, handleDeleteTract, handleFilterTract, hiddenLabels, isTractDirectional,
    labels, launchBundleTracking, loadTractROIs, menuAnchor, removeRoiGroup, renameCancelledRef,
    renameROIFile, renamingTract, selectRoiLabel, selectedLabel, setColorPickerAnchor, setColorPickerTarget,
    setDeleteConfirmTract, setExpandedTractROI, setHoveredTractPath, setLabels, setMenuAnchor, setRenamingTract,
    setShowTractometryModal, toggleLabelVisibility, commitTractRename,
  } = props;
  const ti = (k: string) => t(`subjectRecap.inspector.${k}`);
  const showConfirm = deleteConfirmTract === tract.path;
  const tractLabels = labels.filter(l => l.tractPath === tract.path);
  const isROIExpanded = expandedTractROI === tract.path;
  const isFiltering = filteringTracts.has(tract.path);
  const isFiltered = tract.name.includes('_filtered');
  const isVirtualGroup = isVirtualTractPath(tract.path);
  const tractBaseName = tract.name.replace(/\.(tck|trk)$/i, '');
  return (
    <>
      <InspectorGroup title={ti('display')}>
        <ModeAct mode={mode} onCycle={onCycleMode} />
        {!isVirtualGroup && (
          <Act
            icon=""
            swatch={isTractDirectional(tract.path) ? 'linear-gradient(90deg, #ff0000 0%, #00ff00 50%, #0000ff 100%)' : rgbaToCss(getTractColor(tract.path))}
            label={ti('color')}
            title={t('subjectRecap.changeTractColor')}
            onClick={(e) => { setColorPickerAnchor(e.currentTarget); setColorPickerTarget({ kind: 'tract', id: tract.path }); }}
          />
        )}
      </InspectorGroup>
      <InspectorGroup title={ti('analyse')}>
        {!isVirtualGroup && !isFiltered && (
          <Act
            icon="solar:filter-bold-duotone"
            label={ti('filter')}
            title={t('subjectRecap.filterTract', { defaultValue: 'Filter outlier streamlines' })}
            busy={isFiltering}
            disabled={isFiltering}
            onClick={() => { void handleFilterTract(tract.path); }}
          />
        )}
        {!isVirtualGroup && (
          <Act
            icon="solar:chart-bold-duotone"
            label={ti('profile')}
            title={t('subjectRecap.tractometryTooltip', { defaultValue: 'Along-tract profile (tractometry)' })}
            onClick={() => {
              setHoveredTractPath(tract.path);
              setShowTractometryModal(true);
            }}
          />
        )}
        {!isVirtualGroup && onLesionDistance && (
          <Act icon="solar:ruler-angular-bold" label={ti('lesionDistance')} onClick={onLesionDistance} />
        )}
        {(!isVirtualGroup || tractLabels.length > 0) && (
          <Act icon="solar:rocket-bold-duotone" label={ti('tracking')} title={t('subjectRecap.launchBundleTracking')} onClick={() => { void launchBundleTracking(tract.path, tract.name); }} />
        )}
        <Act
          icon={isROIExpanded ? 'solar:folder-open-bold-duotone' : 'solar:folder-bold-duotone'}
          label={ti('rois')}
          title={t('subjectRecap.manageROIs', { defaultValue: 'Manage ROIs' })}
          pressed={isROIExpanded}
          onClick={async () => {
            const willExpand = !isROIExpanded;
            setExpandedTractROI(willExpand ? tract.path : null);
            if (willExpand) await loadTractROIs(tract.path);
          }}
        />
      {isROIExpanded && (<Wide>
              <div className="tract-roi-box">
                <div className="roi-box-head">
                  <span>{t('subjectRecap.inspector.rois')}</span>
                  <Tooltip content={t('subjectRecap.addROI')} position="top">
                    <button
                      className="roi-plus-btn"
                      aria-label={t('subjectRecap.addROI')}
                      onClick={(e) => {
                        e.stopPropagation();
                        addLabel(tract.path);
                      }}
                    >
                      <Icon icon="solar:add-circle-bold" width={15} />
                    </button>
                  </Tooltip>
                </div>
                {tractLabels.length === 0 ? (
                  <div className="roi-empty">{t('subjectRecap.noROIs')}</div>
                ) : (
                  <div className="roi-list">
                    {tractLabels.map(l => {
                      const ln = l.name.toLowerCase();
                      const roiType = ln.includes('include') ? 'roi-include' : ln.includes('exclude') ? 'roi-exclude' : ln.includes('seeding') ? 'roi-seeding' : '';
                      return (
                        <div key={l.id} className={`label-row ${selectedLabel === l.value ? 'active' : ''} ${roiType}`}>
                          <span
                            className="label-name"
                            role="button"
                            tabIndex={0}
                            onClick={() => selectRoiLabel(l.value)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectRoiLabel(l.value); }
                            }}
                          >
                            {l.editing ? (
                              <input autoFocus defaultValue={l.name} className="label-edit-input"
                                onClick={e => e.stopPropagation()}
                                onChange={e => {
                                  const sanitized = sanitizeInputSpaces(e.currentTarget.value);
                                  if (sanitized !== e.currentTarget.value) e.currentTarget.value = sanitized;
                                }}
                                onBlur={e => {
                                  if (e.currentTarget.dataset.cancelled === '1') return;
                                  const n = sanitizeEntityName(e.target.value);
                                  const o = l.name;
                                  if (!n) {
                                    setLabels(ls => ls.map(x => x.id === l.id ? { ...x, editing: false } : x));
                                    return;
                                  }
                                  setLabels(ls => ls.map(x => x.id === l.id ? { ...x, name: n, editing: false } : x));
                                  if (n !== o) renameROIFile(l.id, o, n);
                                }}
                                onKeyDown={e => {
                                  e.stopPropagation();
                                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                                  else if (e.key === 'Escape') {
                                    e.currentTarget.dataset.cancelled = '1';
                                    setLabels(ls => ls.map(x => x.id === l.id ? { ...x, editing: false } : x));
                                  }
                                }}
                              />
                            ) : (
                              <span
                                tabIndex={0}
                                onDoubleClick={() => setLabels(ls => ls.map(x => x.id === l.id ? { ...x, editing: true } : x))}
                                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setLabels(ls => ls.map(x => x.id === l.id ? { ...x, editing: true } : x)); } }}
                              >{l.name}</span>
                            )}
                          </span>
                          <span className="label-value">#{l.value}</span>
                          {(() => {
                            const roiHidden = hiddenLabels.has(l.value) || mode === 'hidden';
                            return (
                              <Tooltip content={roiHidden ? t('subjectRecap.showROI') : t('subjectRecap.hideROI')} position="top">
                                <button
                                  aria-label={roiHidden ? t('subjectRecap.showROI') : t('subjectRecap.hideROI')}
                                  disabled={mode === 'hidden'}
                                  onClick={() => toggleLabelVisibility(l.value)}
                                >
                                  {roiHidden ? <Icon icon="solar:eye-closed-bold-duotone" width={11} /> : <Icon icon="solar:eye-bold-duotone" width={11} />}
                                </button>
                              </Tooltip>
                            );
                          })()}
                          <Tooltip content={t('subjectRecap.deleteROI')} position="top">
                            <button aria-label={t('subjectRecap.deleteROI')} onClick={() => deleteLabel(l.id)}><Icon icon="solar:close-circle-bold-duotone" width={11} /></button>
                          </Tooltip>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
      </Wide>)}
      </InspectorGroup>
      <InspectorGroup title={ti('manage')}>
        {renamingTract?.path === tract.path ? (
          <Wide>
            <input
              autoFocus
              className="tract-rename-input"
              aria-label={ti('rename')}
              value={renamingTract.value}
              onChange={e => setRenamingTract({ path: tract.path, value: sanitizeInputSpaces(e.target.value) })}
              onKeyDown={e => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                else if (e.key === 'Escape') { renameCancelledRef.current = true; setRenamingTract(null); }
              }}
              onBlur={() => {
                const rt = renamingTract;
                setRenamingTract(null);
                if (renameCancelledRef.current) { renameCancelledRef.current = false; return; }
                if (rt && rt.path === tract.path) void commitTractRename(rt.path, rt.value);
              }}
            />
          </Wide>
        ) : (
          <Act icon="solar:pen-linear" label={ti('rename')} title={t('subjectRecap.doubleClickRename', { name: tractBaseName })} onClick={() => setRenamingTract({ path: tract.path, value: tractBaseName })} />
        )}
        <Act
          danger={!isVirtualGroup}
          icon={isVirtualGroup ? 'solar:close-circle-linear' : 'solar:trash-bin-minimalistic-bold'}
          label={isVirtualGroup ? ti('removeGroup') : ti('delete')}
          title={isVirtualGroup ? t('subjectRecap.inspector.removeRoiGroup') : t('visualization.deleteTract')}
          onClick={(e) => {
            if (isVirtualGroup) { removeRoiGroup(tract.path); return; }
            setMenuAnchor(e.currentTarget);
            setDeleteConfirmTract(showConfirm ? null : tract.path);
          }}
        />
      </InspectorGroup>
      {!isVirtualGroup && (
        <Popover open={showConfirm} anchorEl={menuAnchor} onClose={() => setDeleteConfirmTract(null)} align="right" width={200}>
          <div className='tract-delete-confirm-pop'>
            <span>{t('visualization.confirmDelete')}</span>
            <div className='tract-delete-actions'>
              <button
                className='tract-delete-confirm-btn tract-delete-cancel'
                onClick={(e) => { e.stopPropagation(); setDeleteConfirmTract(null); }}
              >
                {t('visualization.cancel')}
              </button>
              <button
                className='tract-delete-confirm-btn tract-delete-action'
                onClick={(e) => { e.stopPropagation(); handleDeleteTract(tract.path, tract.name); }}
              >
                {t('visualization.delete')}
              </button>
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}
