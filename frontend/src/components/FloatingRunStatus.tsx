import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import { useRuns } from './RunContext';
import { springPresets } from '../config/motion-variants';
import { Button, Modal } from './ui';
import { Tooltip } from './animations/Tooltip';
import { apiUrl } from '../lib/apiBase';
import { useNotifications } from './Notifications';

interface RunData {
  run_id: string;
  subject_id: string;
  status: string;
  message: string;
  module_progress?: any[];
  elapsed?: number;
  queue_position?: number;
  module_time_averages?: Record<string, number>;
}

interface RunInfo {
  data: RunData;
  logs: string[];
}

function parseLogLine(line: string) {
  const timestampMatch = line.match(/^\[(\d{2}:\d{2}:\d{2})\]\s*/);
  if (!timestampMatch) return { timestamp: null, module: null, message: line };
  const timestamp = timestampMatch[1];
  const rest = line.slice(timestampMatch[0].length);
  const moduleMatch = rest.match(/^([a-zA-Z][^:]+):\s*/);
  if (moduleMatch) return { timestamp, module: moduleMatch[1], message: rest.slice(moduleMatch[0].length) };
  const bracketModuleMatch = rest.match(/^\[([^\]]+)\]\s*/);
  if (bracketModuleMatch) return { timestamp, module: bracketModuleMatch[1], message: rest.slice(bracketModuleMatch[0].length) };
  return { timestamp, module: null, message: rest };
}

const FloatingRunStatus: React.FC = () => {
  const { t } = useTranslation();
  const { runs, autoAddedModules, backendOnline } = useRuns();
  const { addNotification } = useNotifications();
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [collapsedSubjects, setCollapsedSubjects] = useState<Set<string>>(new Set());
  const [initializedCollapse, setInitializedCollapse] = useState(false);
  const modalLogRef = useRef<HTMLDivElement | null>(null);

  const getModuleColor = useMemo(() => {
    const colorCache = new Map<string, string>();
    return (moduleName: string) => {
      if (colorCache.has(moduleName)) return colorCache.get(moduleName)!;
      let hash = 0;
      for (let i = 0; i < moduleName.length; i++) {
        hash = moduleName.charCodeAt(i) + ((hash << 5) - hash);
      }
      const hue = Math.abs(hash) % 360;
      const color = `oklch(0.55 0.14 ${hue})`;
      colorCache.set(moduleName, color);
      return color;
    };
  }, []);

  const runEntries = useMemo(() => Object.entries(runs), [runs]);
  const hasRuns = runEntries.length > 0;

  const runsBySubject = useMemo(() => runEntries.reduce((acc, [runId, runInfo]) => {
    const subjectId = runInfo.data.subject_id || t('common.unknownSubject');
    if (!acc[subjectId]) acc[subjectId] = [];
    acc[subjectId].push({ runId, ...runInfo });
    return acc;
  }, {} as Record<string, Array<{ runId: string; data: RunData; logs: string[] }>>), [runEntries, t]);

  useEffect(() => {
    if (!initializedCollapse && Object.keys(runsBySubject).length > 1) {
      const subjectIds = Object.keys(runsBySubject);
      setCollapsedSubjects(new Set(subjectIds.slice(1)));
      setInitializedCollapse(true);
    }
  }, [runsBySubject, initializedCollapse]);

  useEffect(() => {
    const subjectIds = Object.keys(runsBySubject);
    if (subjectIds.length <= 1) return;
    const expandedSubject = subjectIds.find(id => !collapsedSubjects.has(id));
    if (!expandedSubject) return;
    const subjectRuns = runsBySubject[expandedSubject] || [];
    const allFinished = subjectRuns.every(({ data }) =>
      data.status === 'completed' || data.status === 'error' || data.status === 'cancelled'
    );
    if (allFinished) {
      const currentIndex = subjectIds.indexOf(expandedSubject);
      const nextSubject = subjectIds[currentIndex + 1];
      if (nextSubject && collapsedSubjects.has(nextSubject)) {
        setCollapsedSubjects(prev => { const next = new Set(prev); next.delete(nextSubject); return next; });
      }
    }
  }, [runsBySubject, collapsedSubjects]);

  const { activeRuns, queuedRuns, waitingRuns } = useMemo(() => ({
    activeRuns: runEntries.filter(([_, ri]) => ri.data.status === 'running' || ri.data.status === 'cancelling').length,
    queuedRuns: runEntries.filter(([_, ri]) => ri.data.status === 'queued' || ri.data.status === 'starting').length,
    waitingRuns: runEntries.filter(([_, ri]) => ri.data.status === 'waiting').length,
  }), [runEntries]);
  const selectedRun = selectedRunId ? runs[selectedRunId] : null;

  const formatElapsed = (sec?: number | null) => {
    if (sec == null) return '';
    if (sec < 60) return `${Math.round(sec)}s`;
    if (sec < 3600) { const m = Math.floor(sec / 60); const s = Math.floor(sec % 60); return `${m}m ${s}s`; }
    const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60); return `${h}h ${m}m`;
  };

  // Guarded POST: one in-flight request per key, notify on any failure.
  const guardedPost = useCallback(async (key: string, urls: string[], failMsg: string) => {
    if (pending.has(key)) return;
    setPending(prev => new Set(prev).add(key));
    try {
      const results = await Promise.allSettled(urls.map(u => fetch(apiUrl(u), { method: 'POST' }).then(r => { if (!r.ok) throw new Error(String(r.status)); })));
      if (results.some(r => r.status === 'rejected')) addNotification(failMsg, 'error');
    } finally {
      setPending(prev => { const next = new Set(prev); next.delete(key); return next; });
    }
  }, [pending, addNotification]);

  const handleSkipModule = (runId: string, moduleName: string) =>
    guardedPost(`skip:${runId}:${moduleName}`, [`/run/${runId}/module/${encodeURIComponent(moduleName)}/skip`], t('common.skipFailed'));

  const handleCancelAllForSubject = (subjectId: string) => {
    const ids = (runsBySubject[subjectId] || []).filter(({ data }) => data.status === 'running' || data.status === 'queued').map(({ runId }) => runId);
    return guardedPost(`cancel-subject:${subjectId}`, ids.map(id => `/run/${id}/cancel`), t('common.cancelFailed'));
  };

  const handleCancelAllRuns = () => {
    const ids = runEntries.filter(([_, ri]) => ri.data.status === 'running' || ri.data.status === 'queued').map(([runId]) => runId);
    return guardedPost('cancel-all', ids.map(id => `/run/${id}/cancel`), t('common.cancelFailed'));
  };

  const canCancelRun = (status: string) => status === 'running' || status === 'queued';
  const canSkipModule = (status: string) => status === 'pending' || status === 'running';

  const handleResetRun = (runId: string) => {
    window.dispatchEvent(new CustomEvent('meridian:resetRun', { detail: { runId } }));
  };

  const toggleSubjectCollapse = (subjectId: string) => {
    setCollapsedSubjects(prev => {
      const next = new Set(prev);
      if (next.has(subjectId)) next.delete(subjectId); else next.add(subjectId);
      return next;
    });
  };

  const openLogsModal = (runId: string) => {
    if (showModal && selectedRunId === runId) return;
    setSelectedRunId(runId);
    setShowModal(true);
  };

  const closeLogsModal = () => {
    setShowModal(false);
  };

  useEffect(() => {
    const el = modalLogRef.current;
    if (!showModal || !selectedRunId || !el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      el.scrollTop = el.scrollHeight;
    }
  }, [showModal, selectedRunId, selectedRun?.logs.length]);

  if (!hasRuns) return null;

  return (
    <>
      <div className={`floating-run-status ${isCollapsed ? 'collapsed' : ''}`}>
        <div
          className="floating-run-header"
          role="button"
          tabIndex={0}
          aria-expanded={!isCollapsed}
          onClick={() => setIsCollapsed(!isCollapsed)}
          onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setIsCollapsed(c => !c); } }}
        >
          <div className="floating-run-title">
            <span className={`status-icon ${activeRuns > 0 ? 'spinning' : ''}`}><Icon icon="solar:settings-bold-duotone" width={16} /></span>
            <span className="title-text">{t('common.processes')}</span>
            <div className="run-count-chips" aria-live="polite" aria-atomic="true">
              {activeRuns > 0 && <span className="run-count-chip running">{t('common.runningCount', { count: activeRuns })}</span>}
              {queuedRuns > 0 && <span className="run-count-chip queued">{t('common.queuedCount', { count: queuedRuns })}</span>}
              {waitingRuns > 0 && <span className="run-count-chip waiting">{t('common.waitingCount', { count: waitingRuns })}</span>}
            </div>
          </div>
          <div className="header-actions">
            {(activeRuns > 0 || queuedRuns > 0 || waitingRuns > 0) && (
              <Button variant="icon" size="sm" className="danger" disabled={pending.has('cancel-all') || !backendOnline} aria-label={t('common.cancelAll')} onClick={(e) => { e.stopPropagation(); handleCancelAllRuns(); }} title={t('common.cancelAll')}>
                <Icon icon="solar:close-circle-bold" width={14} />
              </Button>
            )}
            <span className={`collapse-indicator ${isCollapsed ? 'collapsed' : ''}`}>
              <Icon icon={isCollapsed ? 'solar:alt-arrow-up-bold' : 'solar:alt-arrow-down-bold'} width={14} />
            </span>
          </div>
        </div>

        <AnimatePresence>
          {!isCollapsed && (
            <motion.div
              className="floating-run-body"
              initial={{ opacity: 0, clipPath: 'inset(0 0 100% 0)' }}
              animate={{ opacity: 1, clipPath: 'inset(0 0 0% 0)' }}
              exit={{ opacity: 0, clipPath: 'inset(0 0 100% 0)' }}
              transition={springPresets.gentle}
            >
              {Object.entries(runsBySubject).map(([subjectId, subjectRuns]) => {
                const isSubjectCollapsed = collapsedSubjects.has(subjectId);
                const autoAdded = autoAddedModules[subjectId] || [];
                return (
                  <div key={subjectId} className="subject-run-group">
                    <div
                      className="subject-group-header clickable"
                      role="button"
                      tabIndex={0}
                      aria-expanded={!isSubjectCollapsed}
                      onClick={() => toggleSubjectCollapse(subjectId)}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleSubjectCollapse(subjectId); } }}
                    >
                      <div className="subject-header-left">
                        <motion.span
                          className="subject-collapse-indicator"
                          animate={{ rotate: isSubjectCollapsed ? -90 : 0 }}
                          transition={{ duration: 0.15 }}
                        >
                          <Icon icon="solar:alt-arrow-down-bold" width={12} />
                        </motion.span>
                        <span title={subjectId} className={`subject-name ${subjectId === 'Unknown Subject' ? 'unknown-subject' : ''}`}>
                          {subjectId}
                        </span>
                        {autoAdded.length > 0 && (
                          <Tooltip content={`Required by pipeline: ${autoAdded.join(', ')}`} position="top">
                            <span className="auto-added-badge">
                              <Icon icon="solar:magic-stick-bold-duotone" width={12} />
                              +{autoAdded.length}
                            </span>
                          </Tooltip>
                        )}
                      </div>
                      <div className="subject-header-right">
                        {subjectRuns.some(({ data }) => data.status === 'running' || data.status === 'queued') && (
                          <Button variant="icon" size="sm" className="danger" disabled={pending.has(`cancel-subject:${subjectId}`) || !backendOnline} aria-label={t('common.cancelSubject')} onClick={(e) => { e.stopPropagation(); handleCancelAllForSubject(subjectId); }} title={t('common.cancelSubject')}>
                            <Icon icon="solar:close-circle-bold" width={14} />
                          </Button>
                        )}
                      </div>
                    </div>

                    <AnimatePresence>
                      {!isSubjectCollapsed && (
                        <motion.div
                          className="subject-runs"
                          initial={{ opacity: 0, clipPath: 'inset(0 0 100% 0)' }}
                          animate={{ opacity: 1, clipPath: 'inset(0 0 0% 0)' }}
                          exit={{ opacity: 0, clipPath: 'inset(0 0 100% 0)' }}
                          transition={{ duration: 0.18, ease: [0, 0, 0.2, 1] }}
                        >
                          {subjectRuns.map(({ runId, data, logs }) => {
                            const isRunning = data.status === 'running';
                            const isCancelling = data.status === 'cancelling';
                            const isQueued = data.status === 'queued';
                            const isWaiting = data.status === 'waiting';
                            const isDisconnected = data.status === 'disconnected';
                            const now = Date.now() / 1000;
                            const modules = Array.isArray(data.module_progress) ? data.module_progress : [];

                            const isFinished = !isRunning && !isCancelling && !isWaiting && !isQueued && !isDisconnected;

                            return (
                              <div key={runId} className={`run-entry status-${data.status} ${isWaiting ? 'waiting-entry' : ''} ${isDisconnected ? 'disconnected-entry' : ''}`}>
                                {isDisconnected && (
                                  <div className="run-entry-footer">
                                    <span className="run-entry-message">{t('execution.status.disconnected')}</span>
                                  </div>
                                )}
                                {isFinished && (
                                  <div className="run-entry-footer">
                                    <span className={`run-entry-message ${data.status === 'error' ? 'err' : ''}`}>{data.message}</span>
                                    <Button variant="icon" size="sm" aria-label={t('visualization.removeFromList')} onClick={() => handleResetRun(runId)} title={t('visualization.removeFromList')}>
                                      <Icon icon="solar:close-circle-bold" width={14} />
                                    </Button>
                                  </div>
                                )}
                                {modules.length > 0 && (
                                  <div className={`module-progress-compact ${isWaiting ? 'waiting-modules' : ''} ${isDisconnected ? 'disconnected-modules' : ''}`}>
                                    {modules.map((mp: any) => {
                                      const st = mp.status;
                                      let icon: React.ReactNode = <Icon icon="solar:record-circle-bold-duotone" width={14} />;
                                      if (st === 'completed') icon = <Icon icon="solar:check-circle-bold-duotone" width={14} />;
                                      else if (st === 'running') icon = <span className="minimal-spinner" aria-label="Running" />;
                                      else if (st === 'error') icon = <Icon icon="solar:close-circle-bold-duotone" width={14} />;
                                      else if (st === 'cancelled') icon = <Icon icon="solar:close-circle-bold" width={14} />;
                                      else if (st === 'skipped') icon = <Icon icon="solar:skip-next-bold-duotone" width={14} />;

                                      const started = typeof mp.started === 'number' ? mp.started : null;
                                      let elapsed = mp.elapsed;
                                      if (st === 'running' && started) elapsed = now - started;
                                      const elapsedFmt = formatElapsed(elapsed);
                                      const progressPct = st === 'running' ? (mp.progress ?? null) : null;

                                      return (
                                        <div
                                          key={mp.name}
                                          className={`module-compact status-${st} ${isWaiting ? 'waiting-module' : ''} ${logs.length > 0 ? 'clickable' : ''}`}
                                          role={logs.length > 0 ? 'button' : undefined}
                                          tabIndex={logs.length > 0 ? 0 : undefined}
                                          onClick={() => logs.length > 0 && openLogsModal(runId)}
                                          onKeyDown={(e) => { if (e.target === e.currentTarget && logs.length > 0 && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openLogsModal(runId); } }}
                                        >
                                          <div className="module-compact-row">
                                            <span className="module-icon-compact">{icon}</span>
                                            <span className="module-name-compact">{mp.name}</span>
                                            {elapsedFmt && <span className="module-elapsed-compact">{elapsedFmt}</span>}
                                            <div className="module-actions">
                                              {(st === 'pending' || st === 'running') && !isCancelling && !isDisconnected && backendOnline && (
                                                <Button variant="icon" size="sm" className="danger" disabled={pending.has(`skip:${runId}:${mp.name}`)} aria-label={t('common.skipModule')} onClick={(e) => { e.stopPropagation(); handleSkipModule(runId, mp.name); }} title={t('common.skipModule')}>
                                                  <Icon icon="solar:close-circle-bold" width={14} />
                                                </Button>
                                              )}
                                              {isCancelling && st === 'running' && (
                                                <Button variant="icon" size="sm" disabled title={t('common.cancellingEllipsis')}>
                                                  <Icon icon="solar:pause-bold-duotone" width={14} />
                                                </Button>
                                              )}
                                            </div>
                                          </div>
                                          {st === 'running' && (
                                            <div className={`module-eta-bar-wrapper ${progressPct != null ? '' : 'indeterminate'}`}>
                                              <div className="module-eta-bar" style={{ transform: progressPct != null ? `scaleX(${progressPct / 100})` : undefined }} />
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <Modal isOpen={showModal && !!selectedRun} onClose={closeLogsModal} title={`${selectedRun?.data.subject_id ?? selectedRunId} · ${t('common.runLogs')}`} size="lg">
        <div className="terminal-body modal-terminal" ref={modalLogRef}>
          {(selectedRun?.logs || []).slice(-300).map((l: string, i: number) => {
            const err = l.includes('[ERROR]');
            const warn = l.includes('[WARN]');
            const { timestamp, module, message } = parseLogLine(l);
            return (
              <div key={i} className={`log-line ${err ? 'error' : warn ? 'warn' : ''}`}>
                <span className="line-number">{i + 1}</span>
                {timestamp && <span className="log-timestamp">{timestamp}</span>}
                {module && <span className="log-module" style={{ color: getModuleColor(module) }}>{module}:</span>}
                <span className="line-content">{message}</span>
              </div>
            );
          })}
        </div>
      </Modal>
    </>
  );
};

export default FloatingRunStatus;
