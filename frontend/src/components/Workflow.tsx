import React, { useState, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { apiUrl, getApiErrorMessage } from '../lib/apiBase';
import { useTranslation } from '../locales/useTranslation';
import { springPresets, listItem } from '../config/motion-variants';
import { MODULE_DEPENDENCIES } from '../config/moduleDependencies';

const moduleIconNames: Record<string, string> = {
  preprocessing: 'solar:refresh-bold-duotone',
  reconstruction: 'solar:pulse-bold-duotone',
  autotracking: 'solar:magnifer-bold-duotone',
  trackBundles: 'solar:target-bold-duotone',
  segmentBrainStructures: 'solar:widget-bold-duotone',
  convertTractograms: 'solar:transfer-horizontal-bold-duotone',
  filterTractograms: 'solar:filter-bold-duotone',
  lesionInpainting: 'solar:palette-bold-duotone',
  lesionSegmentation: 'solar:scanner-bold-duotone',
  resampleAnatomicals: 'solar:ruler-angular-bold-duotone',
  buildMasks: 'solar:layers-bold-duotone',
  registration: 'solar:map-point-bold-duotone',
  uploadData: 'solar:upload-bold-duotone',
};
import type { MenuItem, ModuleStatus, Subject } from '../types';
import { Tooltip } from './animations/Tooltip';
import { useNotifications } from './Notifications';
import { useSettings } from '../contexts/SettingsContext';
import { Button, Input, EmptyState, ErrorState, LoadingState, Popover } from './ui';
import './Workflow.css';

interface Props {
  menu: MenuItem[];
  menuLoading?: boolean;
  menuError?: string | null;
  onRetryMenu?: () => void;
  selection: string[];
  onChange: (modules: string[]) => void;
  onModuleClick: (module: string) => void;
  moduleStatuses: Record<string, ModuleStatus>;
  executionOrder: string[];
  onReorder: (modules: string[]) => void;
  systemLocks?: Record<string, { locked: boolean; reason?: string; optionLocks?: Record<string, string | null> }>;
  onRun?: () => void;
  canRun?: boolean;
  renderModuleOptions?: (moduleId: string, fieldName?: string) => React.ReactNode;
  getModuleSummary?: (moduleId: string) => { label: string, value: string, name: string }[];
  subjects?: Subject[];
  selectedSubjects?: string[];
  onSubjectToggle?: (subjectId: string) => void;
  onSelectAllSubjects?: () => void;
  onClearAllSubjects?: () => void;
  moduleOptions?: Record<string, any>;
  moduleSelections?: Record<string, { choice?: string; choices?: string[]; inputs: Record<string, any>; params?: Record<string, any> }>;
}

const COLUMNS = [
  { key: 'col1', titleKey: 'workflow.column1', modules: ['preprocessing', 'reconstruction', 'segmentBrainStructures'] },
  { key: 'col2', titleKey: 'workflow.column2', modules: ['autotracking'] },
  { key: 'col3', titleKey: 'workflow.column3', modules: ['lesionInpainting', 'lesionSegmentation', 'uploadData'] },
];

const Workflow: React.FC<Props> = ({
  menu,
  menuLoading = false,
  menuError = null,
  onRetryMenu,
  selection,
  onChange,
  onModuleClick,
  moduleStatuses,
  executionOrder,
  onReorder,
  systemLocks = {},
  onRun,
  canRun,
  renderModuleOptions,
  getModuleSummary,
  subjects = [],
  selectedSubjects = [],
  onSubjectToggle,
  onSelectAllSubjects,
  onClearAllSubjects,
  moduleSelections = {},
}) => {
  const { t } = useTranslation();
  const { addNotification } = useNotifications();
  const { reloadSettings } = useSettings();

  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [showSubjectMenu, setShowSubjectMenu] = useState(false);
  const [subjectAnchor, setSubjectAnchor] = useState<HTMLElement | null>(null);
  const [subjectSearch, setSubjectSearch] = useState('');
  const [showSavePipelineDialog, setShowSavePipelineDialog] = useState(false);
  const [pipelineName, setPipelineName] = useState('');
  const [savingPipeline, setSavingPipeline] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const saveLockRef = useRef(false);

  const moduleInfo = useCallback((module: string) => ({
    icon: <Icon icon={moduleIconNames[module] || 'solar:question-circle-bold-duotone'} width={18} />,
    label: t(`modules.${module}`) || module,
    description: t(`moduleDescriptions.${module}`) || '',
  }), [t]);

  const allAvailableModules = useMemo(() => menu.flatMap(item => item.modules), [menu]);

  const isLocked = useCallback((module: string) => {
    const lock = systemLocks[module];
    return !!(lock && lock.locked);
  }, [systemLocks]);

  const filteredSubjects = useMemo(() => {
    if (!subjectSearch) return subjects;
    const q = subjectSearch.toLowerCase();
    return subjects.filter(s => s.id.toLowerCase().includes(q));
  }, [subjects, subjectSearch]);

  const toggleModule = (moduleValue: string) => {
    if (isLocked(moduleValue)) return;
    const isRemoving = selection.includes(moduleValue);
    const newSelection = isRemoving ? selection.filter(m => m !== moduleValue) : [...selection, moduleValue];
    const newOrder = isRemoving
      ? executionOrder.filter(m => m !== moduleValue)
      : (executionOrder.includes(moduleValue) ? executionOrder : [...executionOrder, moduleValue]);
    onChange(newSelection);
    onReorder(newOrder);
  };

  const getModuleStatus = (module: string): 'completed' | 'pending' | 'error' | 'missing' | 'available' => {
    const status = moduleStatuses[module];
    if (!status) return 'available';
    switch (status.status) {
      case 'completed': return 'completed';
      case 'pending': return 'pending';
      case 'missing_inputs': return 'missing';
      case 'error': return 'error';
      default: return 'available';
    }
  };

  const handleSavePipeline = async () => {
    if (saveLockRef.current) return;
    if (!pipelineName.trim()) {
      addNotification(t('workflow.enterPipelineName'), 'error');
      return;
    }
    saveLockRef.current = true;
    setSavingPipeline(true);
    try {
      const module_settings: Record<string, any> = {};
      executionOrder.forEach(moduleId => {
        const sel = moduleSelections[moduleId];
        if (sel) module_settings[moduleId] = { choice: sel.choice, choices: sel.choices, inputs: sel.inputs, params: sel.params };
      });
      await axios.post(apiUrl('/pipelines'), { name: pipelineName, modules: executionOrder, module_settings });
      void reloadSettings();
      setPipelineName('');
      setShowSavePipelineDialog(false);
      addNotification(t('workflow.pipelineSaved'), 'success');
    } catch (e) {
      console.error('Failed to save pipeline:', e);
      addNotification(t('workflow.pipelineSaveFailed', { error: getApiErrorMessage(e) }), 'error');
    } finally {
      saveLockRef.current = false;
      setSavingPipeline(false);
    }
  };

  // ── Drag-to-reorder the execution list ──
  const canModuleBePlacedAt = useCallback((module: string, targetIndex: number, list: string[]): boolean => {
    return (MODULE_DEPENDENCIES[module] || []).every(dep => {
      const depStatus = moduleStatuses[dep];
      if (depStatus && depStatus.status === 'completed') return true;
      const depIndex = list.indexOf(dep);
      return depIndex !== -1 && depIndex < targetIndex;
    });
  }, [moduleStatuses]);

  const isValidDrop = useCallback((draggedModule: string, targetIndex: number): boolean => {
    const next = [...executionOrder];
    next.splice(executionOrder.indexOf(draggedModule), 1);
    next.splice(targetIndex, 0, draggedModule);
    if (!canModuleBePlacedAt(draggedModule, targetIndex, next)) return false;
    for (let i = targetIndex + 1; i < next.length; i++) {
      if (!canModuleBePlacedAt(next[i], i, next)) return false;
    }
    return true;
  }, [executionOrder, canModuleBePlacedAt]);

  const firstUnmetDependency = useCallback((module: string, targetIndex: number): string | null => {
    const next = [...executionOrder];
    next.splice(executionOrder.indexOf(module), 1);
    next.splice(targetIndex, 0, module);
    const movedIndex = next.indexOf(module);
    for (const dep of MODULE_DEPENDENCIES[module] || []) {
      const depStatus = moduleStatuses[dep];
      if (depStatus && depStatus.status === 'completed') continue;
      const depIndex = next.indexOf(dep);
      if (depIndex > movedIndex) return dep;
    }
    // A later module may also have been broken by the move
    for (let i = movedIndex + 1; i < next.length; i++) {
      if (!canModuleBePlacedAt(next[i], i, next)) {
        const deps = MODULE_DEPENDENCIES[next[i]] || [];
        for (const dep of deps) {
          if (next.indexOf(dep) >= i && !(moduleStatuses[dep]?.status === 'completed')) return dep;
        }
        return deps[0] || null;
      }
    }
    return null;
  }, [executionOrder, moduleStatuses, canModuleBePlacedAt]);

  const onDragStart = (i: number) => setDragIndex(i);
  const onDragOver = (e: React.DragEvent, i: number) => {
    e.preventDefault();
    if (dragIndex !== null && dragIndex !== i && !isValidDrop(executionOrder[dragIndex], i)) {
      e.dataTransfer.dropEffect = 'none';
      setOverIndex(null);
      return;
    }
    e.dataTransfer.dropEffect = 'move';
    setOverIndex(i);
  };
  const onDrop = (i: number) => {
    if (dragIndex === null || dragIndex === i) { setDragIndex(null); setOverIndex(null); return; }
    const moved = executionOrder[dragIndex];
    if (!isValidDrop(moved, i)) {
      const unmet = firstUnmetDependency(moved, i);
      addNotification(unmet
        ? t('workflow.dependencyOrder', { module: moduleInfo(moved).label, dependency: moduleInfo(unmet).label })
        : t('workflow.invalidDrop'), 'error');
      setDragIndex(null);
      setOverIndex(null);
      return;
    }
    const next = [...executionOrder];
    const [movedItem] = next.splice(dragIndex, 1);
    next.splice(i, 0, movedItem);
    onReorder(next);
    setDragIndex(null);
    setOverIndex(null);
  };

  const move = (i: number, delta: number) => {
    const ni = i + delta;
    if (ni < 0 || ni >= executionOrder.length) return;
    if (!isValidDrop(executionOrder[i], ni)) {
      const unmet = firstUnmetDependency(executionOrder[i], ni);
      addNotification(unmet
        ? t('workflow.dependencyOrder', { module: moduleInfo(executionOrder[i]).label, dependency: moduleInfo(unmet).label })
        : t('workflow.invalidDrop'), 'error');
      return;
    }
    const next = [...executionOrder];
    [next[i], next[ni]] = [next[ni], next[i]];
    onReorder(next);
  };

  return (
    <div>
      {/* Editorial header */}
      <div className="wf-header">
        <div className="wf-header__copy">
          <h1 className="wf-title">{t('workflow.workflowDesigner', { defaultValue: 'Workflow' })}</h1>
        </div>
        <div className="wf-header__actions">
          {executionOrder.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => setShowSavePipelineDialog(true)}>
              <Icon icon="solar:diskette-bold-duotone" width={16} />
              {t('workflow.saveTemplate')}
            </Button>
          )}
          {onRun && (
            canRun ? (
              <Button variant="primary" size="sm" onClick={onRun}>
                <Icon icon="solar:play-bold" width={14} />
                {t('workflow.runPipeline')}
              </Button>
            ) : (
              <Tooltip content={t('workflow.runBlockedReason')} position="top">
                <span aria-disabled="true">
                  <Button variant="primary" size="sm" onClick={onRun} disabled>
                    <Icon icon="solar:play-bold" width={14} />
                    {t('workflow.runPipeline')}
                  </Button>
                </span>
              </Tooltip>
            )
          )}
        </div>
      </div>

      {/* Target subject bar */}
      {subjects.length > 0 && onSubjectToggle && (
        <div className="wf-subject-bar">
          <span className="lat-eyebrow lat-eyebrow--muted">{t('workflow.subjects')}</span>
          <div className="wf-subject-trigger-wrap">
            <button className={`wf-subject-trigger ${showSubjectMenu ? 'active' : ''}`} onClick={(e) => { setSubjectAnchor(e.currentTarget); setShowSubjectMenu(!showSubjectMenu); setSubjectSearch(''); }}>
              <Icon icon="solar:users-group-rounded-bold-duotone" width={16} />
              {selectedSubjects.length > 0 ? t('common.selected', { count: selectedSubjects.length }) : t('workflow.selectSubjects')}
              <Icon icon="solar:alt-arrow-down-bold-duotone" width={14} />
            </button>
            <Popover open={showSubjectMenu} anchorEl={subjectAnchor} onClose={() => setShowSubjectMenu(false)} width={300}>
              <div className="lat-popover__header">
                <span className="lat-popover__header-title">{t('workflow.selectSubjects')}</span>
                <div className="lat-popover__header-actions">
                  {onSelectAllSubjects && <button className="lat-popover__link" onClick={(e) => { e.stopPropagation(); onSelectAllSubjects(); }}>{t('common.all')}</button>}
                  {onClearAllSubjects && selectedSubjects.length > 0 && <button className="lat-popover__link" onClick={(e) => { e.stopPropagation(); onClearAllSubjects(); }}>{t('common.clear')}</button>}
                </div>
              </div>
              {subjects.length > 8 && (
                <div className="lat-popover__search">
                  <Input placeholder={t('workflow.searchSubjects')} value={subjectSearch} onChange={e => setSubjectSearch(e.target.value)} onClick={e => e.stopPropagation()} />
                </div>
              )}
              <div className="lat-popover__body">
                {filteredSubjects.map(subject => {
                  const isSelected = selectedSubjects.includes(subject.id);
                  const pos = isSelected ? selectedSubjects.indexOf(subject.id) + 1 : null;
                  return (
                    <button key={subject.id} className={`lat-popover__item ${isSelected ? 'selected' : ''}`} onClick={(e) => { e.stopPropagation(); onSubjectToggle(subject.id); }}>
                      <Icon icon="solar:brain-bold-duotone" width={16} />
                      <span className="lat-popover__item__label">{subject.id}</span>
                      {pos && <span className="lat-popover__item__badge">{pos}</span>}
                      {isSelected && <Icon icon="solar:check-circle-bold" width={14} style={{ color: 'var(--primary-text)', flexShrink: 0 }} />}
                    </button>
                  );
                })}
              </div>
            </Popover>
          </div>
        </div>
      )}

      <div className="wf-body">
        {/* Module palette */}
        <div className="wf-palette">
          {menuError && (
            <ErrorState
              title={t('common.loadFailedTitle')}
              message={menuError}
              action={onRetryMenu && <Button variant="secondary" size="sm" onClick={onRetryMenu}>{t('common.retryAction')}</Button>}
            />
          )}
          {!menuError && menuLoading && menu.length === 0 && <LoadingState message={t('common.loading')} />}
          {COLUMNS.map(col => {
            const mods = col.modules.filter(m => allAvailableModules.includes(m));
            if (mods.length === 0) return null;
            return (
              <div key={col.key} className="wf-column">
                <div className="wf-column__head">{t(col.titleKey)}</div>
                <div className="wf-column__cards">
                  {mods.map(module => {
                    const info = moduleInfo(module);
                    const on = selection.includes(module);
                    const locked = isLocked(module);
                    const lockReason = systemLocks[module]?.reason || '';
                    const isOpen = openCardId === module;
                    const optionsContent = on && renderModuleOptions ? renderModuleOptions(module) : null;
                    return (
                      <div key={module} className={`wf-card ${on ? 'on' : ''} ${locked ? 'locked' : ''}`}>
                        <button type="button" className="wf-card__head" aria-pressed={on} aria-disabled={locked} onClick={() => { if (locked) return; toggleModule(module); onModuleClick(module); }}>
                          <span className="wf-card__icon">{info.icon}</span>
                          <div className="wf-card__text">
                            <span className="wf-card__title">{info.label}</span>
                            <span className="wf-card__desc">{info.description}</span>
                          </div>
                          {locked ? (
                            <Tooltip content={lockReason || t('workflow.missingDependencies')} position="top">
                              <span className="wf-card__lock"><Icon icon="solar:lock-bold-duotone" width={14} /></span>
                            </Tooltip>
                          ) : (
                            <span className={`wf-card__check ${on ? 'on' : ''}`}>{on && <Icon icon="solar:check-bold" width={11} />}</span>
                          )}
                        </button>
                        {optionsContent && (
                          <div className="wf-card__options">
                            <button type="button" className="wf-card__options-toggle" aria-expanded={isOpen} aria-controls={`wf-options-${module}`} onClick={() => setOpenCardId(isOpen ? null : module)}>
                              <Icon icon={isOpen ? 'solar:alt-arrow-up-bold-duotone' : 'solar:settings-bold-duotone'} width={13} />
                              {t('workflow.settings')}
                            </button>
                            <AnimatePresence>
                              {isOpen && (
                                <motion.div
                                  id={`wf-options-${module}`}
                                  variants={listItem}
                                  initial="initial"
                                  animate="animate"
                                  exit="exit"
                                >
                                  {optionsContent}
                                </motion.div>
                              )}
                            </AnimatePresence>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* Execution order */}
        <aside className="wf-order">
          <div className="wf-order__head">
            <div className="wf-order__title">{t('workflow.executionOrder')}</div>
            <div className="wf-order__caption">{t('workflow.moduleCount', { count: executionOrder.length })}</div>
          </div>

          {executionOrder.length === 0 ? (
            <div className="wf-order__empty">
              <EmptyState icon="solar:routing-bold-duotone" title={t('workflow.workflowDesigner')} description={t('workflow.clickToAddModule', { defaultValue: 'Add modules from the palette to begin.' })} />
            </div>
          ) : (
            <div className="wf-order__list">
              {executionOrder.map((id, i) => {
                const info = moduleInfo(id);
                const status = getModuleStatus(id);
                const summary = getModuleSummary ? getModuleSummary(id) : [];
                const algo = summary.find(s => s.name === '__choice__');
                const invalidTarget = dragIndex !== null && dragIndex !== i && !isValidDrop(executionOrder[dragIndex], i);
                return (
                  <div
                    key={id}
                    className={`wf-order__row ${dragIndex === i ? 'dragging' : ''} ${overIndex === i ? 'over' : ''} ${invalidTarget ? 'invalid' : ''}`}
                    draggable
                    onDragStart={() => onDragStart(i)}
                    onDragOver={(e) => onDragOver(e, i)}
                    onDrop={() => onDrop(i)}
                    onDragEnd={() => { setDragIndex(null); setOverIndex(null); }}
                  >
                    <span className="wf-order__grip"><Icon icon="solar:menu-dots-bold" width={14} /></span>
                    <span className="wf-order__num">{i + 1}</span>
                    <span className="wf-order__icon">{info.icon}</span>
                    <div className="wf-order__text">
                      <span className="wf-order__label">{info.label}</span>
                      {algo && algo.value && algo.value !== 'None' && <span className="wf-order__algo">{algo.value}</span>}
                      {summary.filter(s => s.name.startsWith('param:')).map(s => (
                        <span key={s.name} className="wf-order__algo wf-order__param">{s.label}: {s.value}</span>
                      ))}
                      {status === 'completed' && <span className="wf-order__status done">✓ {t('workflow.completed')}</span>}
                      {status === 'error' && <span className="wf-order__status err">! {t('workflow.failed')}</span>}
                      {status === 'pending' && <span className="wf-order__status wf-order__status--pending">{t('workflow.pending')}</span>}
                      {status === 'missing' && <span className="wf-order__status wf-order__status--missing">! {t('workflow.missingInputs')}</span>}
                    </div>
                    <div className="wf-order__actions">
                      <button onClick={() => move(i, -1)} title={t('workflow.moveUp')} aria-label={t('workflow.moveUp')} disabled={i === 0}><Icon icon="solar:alt-arrow-up-bold" width={12} aria-hidden="true" /></button>
                      <button onClick={() => move(i, 1)} title={t('workflow.moveDown')} aria-label={t('workflow.moveDown')} disabled={i === executionOrder.length - 1}><Icon icon="solar:alt-arrow-down-bold" width={12} aria-hidden="true" /></button>
                      <button onClick={() => toggleModule(id)} title={t('workflow.removeModule')} aria-label={t('workflow.removeModule')}><Icon icon="solar:close-circle-bold" width={14} aria-hidden="true" /></button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>
      </div>

      {/* Save Pipeline Dialog */}
      <AnimatePresence>
        {showSavePipelineDialog && (
          <motion.div className="wf-dialog-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setShowSavePipelineDialog(false)}>
            <motion.div
              className="wf-dialog"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={springPresets.snappy}
              onClick={e => e.stopPropagation()}
            >
              <div className="wf-dialog__head">
                <h3>{t('workflow.saveTemplate')}</h3>
                <button type="button" aria-label={t('common.close')} title={t('common.close')} onClick={() => setShowSavePipelineDialog(false)}><Icon icon="solar:close-circle-bold" width={16} aria-hidden="true" /></button>
              </div>
              <Input
                type="text"
                value={pipelineName}
                onChange={e => setPipelineName(e.target.value)}
                placeholder={t('workflow.pipelineNamePlaceholder')}
                onKeyDown={e => { if (e.key === 'Enter' && !savingPipeline) handleSavePipeline(); }}
              />
              <div className="wf-dialog__actions">
                <Button variant="ghost" size="sm" onClick={() => setShowSavePipelineDialog(false)} disabled={savingPipeline}>{t('common.cancel', { defaultValue: 'Cancel' })}</Button>
                <Button variant="primary" size="sm" onClick={handleSavePipeline} disabled={savingPipeline || !pipelineName.trim()} loading={savingPipeline}>{t('common.save', { defaultValue: 'Save' })}</Button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default Workflow;
