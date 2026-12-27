import React, { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useTranslation } from '../locales/useTranslation';
import { getInitials, getColorClass } from '../utils/subjectHelpers';
import { formatDate } from '../utils/dateHelpers';
import { getSubjectStatus } from '../utils/subjectStatus';
import { fadeInUp, listItem, springPresets } from '../config/motion-variants';
import { Button, EmptyState, ErrorState, SubjectSkeleton } from './ui';
import { apiUrl } from '../lib/apiBase';
import { useRuns } from './RunContext';
import type { Subject } from '../types';
import './Dashboard.css';

interface HistoryRun {
  run_id: string;
  subject_id: string;
  modules: string[];
  status: string; // completed | error | cancelled | skipped (| running for live rows)
  started_at: number;
  finished_at: number;
  duration_s: number;
  error?: string;
}

const WEEK_S = 7 * 86400;
const ACTIVITY_LIMIT = 10;

const formatDuration = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};

interface DashboardProps {
  subjects: Subject[];
  onNavigateToSubjects: () => void;
  onSelect?: (id: string) => void;
  loading?: boolean;
  loadError?: string | null;
  onRetry?: () => void;
}

const Dashboard: React.FC<DashboardProps> = ({ subjects, onNavigateToSubjects, onSelect, loading = false, loadError = null, onRetry }) => {
  const { t, currentLanguage } = useTranslation();
  const { runs: liveRuns, backendOnline } = useRuns();
  const [history, setHistory] = useState<HistoryRun[] | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [historyError, setHistoryError] = useState(false);
  const inFlight = React.useRef(false);
  const loadHistory = React.useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const r = await fetch(apiUrl('/runs/history?limit=200'));
      if (!r.ok) throw new Error(String(r.status));
      const j = await r.json();
      setHistory(Array.isArray(j.runs) ? j.runs : []);
      setHistoryError(false);
    } catch {
      setHistoryError(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    loadHistory();
    const id = window.setInterval(() => {
      if (document.hidden || !backendOnline) return;
      loadHistory();
      setNowMs(Date.now());
    }, 15000);
    const onVisible = () => { if (!document.hidden) { loadHistory(); setNowMs(Date.now()); } };
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [loadHistory, backendOnline]);

  useEffect(() => {
    if (backendOnline) {
      loadHistory();
      setNowMs(Date.now());
    }
  }, [backendOnline, loadHistory]);

  // Number of live runs only changes the history when one finishes: refetch then.
  const activeKey = Object.values(liveRuns)
    .filter(r => ['starting', 'queued', 'running', 'cancelling', 'waiting'].includes(r.data?.status))
    .map(r => r.data.run_id).join(',');
  const [lastActiveKey, setLastActiveKey] = useState(activeKey);
  useEffect(() => {
    if (activeKey === lastActiveKey) return;
    setLastActiveKey(activeKey);
    loadHistory();
  }, [activeKey, lastActiveKey, loadHistory]);

  const rtf = useMemo(() => {
    try { return new Intl.RelativeTimeFormat(currentLanguage || 'en', { numeric: 'auto' }); } catch { return null; }
  }, [currentLanguage]);
  const relTime = (tsSec: number) => {
    const diff = Math.round((tsSec * 1000 - nowMs) / 1000); // negative = past
    const a = Math.abs(diff);
    if (!rtf) return '';
    if (a < 60) return t('dashboard.justNow');
    if (a < 3600) return rtf.format(Math.round(diff / 60), 'minute');
    if (a < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
    return rtf.format(Math.round(diff / 86400), 'day');
  };

  const weekAgo = nowMs / 1000 - WEEK_S;
  const weekRuns = (history ?? []).filter(h => h.finished_at >= weekAgo);
  const weekFailed = weekRuns.filter(h => h.status === 'error').length;

  type ActivityRow = { key: string; subject: string; modules: string[]; status: string; when: number; duration: number };
  const activeRows: ActivityRow[] = Object.values(liveRuns)
    .filter(r => ['starting', 'queued', 'running', 'cancelling', 'waiting'].includes(r.data?.status))
    .map(r => ({
      key: r.data.run_id,
      subject: r.data.subject_id,
      modules: (r.data.module_progress || []).map((m: any) => m.name).filter(Boolean),
      status: 'running',
      when: nowMs / 1000,
      duration: r.data.elapsed ?? 0,
    }));
  const activityRows: ActivityRow[] = [
    ...activeRows,
    ...(history ?? [])
      .filter(h => !activeRows.some(a => a.key === h.run_id))
      .map(h => ({ key: h.run_id, subject: h.subject_id, modules: h.modules || [], status: h.status, when: h.finished_at, duration: h.duration_s })),
  ].slice(0, ACTIVITY_LIMIT);
  const dotClass = (st: string) =>
    st === 'running' ? 'running' : st === 'completed' || st === 'skipped' ? 'completed' : st === 'error' ? 'error' : 'cancelled';

  const processedCount = subjects.filter(s => s.has_preprocessed).length;
  const pendingCount = subjects.length - processedCount;
  const recentSubjects = [...subjects]
    .sort((a, b) => ((b.modified_at || b.created_at || 0) - (a.modified_at || a.created_at || 0)))
    .slice(0, 5);

  const stats: { label: string; value: string | number; accent: string; hint?: string }[] = [
    { label: t('dashboard.totalSubjects'), value: subjects.length,  accent: '' },
    { label: t('dashboard.processed'),     value: processedCount,   accent: 'processed' },
    { label: t('dashboard.pending'),       value: pendingCount,     accent: 'pending' },
    { label: t('dashboard.runsLast7d'),    value: history === null ? '...' : weekRuns.length, accent: '' },
    { label: t('dashboard.failedLast7d'),  value: history === null ? '...' : weekFailed, accent: weekFailed > 0 ? 'failed' : '' },
  ];

  return (
    <div className="dashboard-content lat-dashboard">
      {/* Editorial page header */}
      <motion.header
        className="lat-page-header"
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={springPresets.gentle}
      >
        <div className="lat-page-header__copy">
          <h1 className="lat-display lat-display--lg">
            {t('dashboard.welcomeBack')}
          </h1>
          <p className="lat-page-header__subtitle">{t('dashboard.trackProgress')}</p>
        </div>
        <div className="lat-page-header__actions">
          <Button variant="ghost" size="sm" onClick={onNavigateToSubjects}>
            {t('header.subjects')}
          </Button>
        </div>
      </motion.header>

      {/* Editorial stat triptych */}
      <motion.div
        className="lat-stat-triptych"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ ...springPresets.gentle, delay: 0.08 }}
      >
        {stats.map((s, i) => (
          <div key={i} className={`lat-stat-cell${s.accent ? ` lat-stat-cell--${s.accent}` : ''}`}>
            <div className="lat-stat-cell__label lat-eyebrow lat-eyebrow--muted">{s.label}</div>
            <div className="lat-stat-cell__value lat-display lat-display--xl lat-num">{s.value}</div>
            {s.hint && <div className="lat-stat-cell__hint">{s.hint}</div>}
          </div>
        ))}
      </motion.div>

      {/* Two-column: tracts chart + recent subjects */}
      <div className="dashboard-grid">
        <motion.section
          className="lat-panel"
          variants={fadeInUp}
          initial="initial"
          animate="animate"
          transition={{ ...springPresets.gentle, delay: 0.12 }}
        >
          <div className="lat-panel__head">
            <div>
              <h3 className="lat-section-head">{t('dashboard.recentActivity')}</h3>
              <div className="lat-section-caption">{t('dashboard.recentActivityCaption')}</div>
            </div>
          </div>
          {historyError && history !== null && (
            <div className="lat-activity-state lat-activity-state--error" role="status">
              <span>{t('common.staleData')}</span>
              <Button variant="ghost" size="sm" onClick={loadHistory}>{t('dashboard.retry')}</Button>
            </div>
          )}
          {history === null && !historyError ? (
            <div className="lat-activity-state" role="status">{t('dashboard.activityLoading')}</div>
          ) : historyError && history === null ? (
            <div className="lat-activity-state lat-activity-state--error" role="alert">
              <span>{t('dashboard.activityError')}</span>
              <Button variant="ghost" size="sm" onClick={loadHistory}>{t('dashboard.retry')}</Button>
            </div>
          ) : activityRows.length > 0 ? (
            <ul className="lat-activity-list">
              {activityRows.map((a, i) => (
                <motion.li
                  key={a.key}
                  className="lat-activity-row"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.24, ease: [0.215, 0.61, 0.355, 1], delay: 0.16 + i * 0.025 }}
                >
                  <span className={`lat-status lat-status--${dotClass(a.status)} lat-activity-row__dot`} title={t(`dashboard.runStatus.${a.status === 'running' ? 'running' : a.status}`, { defaultValue: a.status })} aria-label={t(`dashboard.runStatus.${a.status === 'running' ? 'running' : a.status}`, { defaultValue: a.status })} />
                  <button
                    type="button"
                    className="lat-activity-row__subject"
                    onClick={() => onSelect ? onSelect(a.subject) : onNavigateToSubjects()}
                  >
                    {a.subject}
                  </button>
                  <span className="lat-activity-row__modules" title={a.modules.join(', ')}>{a.modules.join(' · ')}</span>
                  <span className="lat-activity-row__time">{a.status === 'running' ? t('dashboard.runStatus.running') : relTime(a.when)}</span>
                  <span className="lat-activity-row__dur lat-num">{formatDuration(a.duration)}</span>
                </motion.li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon="solar:history-bold-duotone"
              title={t('dashboard.noActivity')}
              description={t('dashboard.noActivityHint')}
            />
          )}
        </motion.section>

        <motion.section
          className="lat-panel"
          variants={fadeInUp}
          initial="initial"
          animate="animate"
          transition={{ ...springPresets.gentle, delay: 0.16 }}
        >
          <div className="lat-panel__head">
            <h3 className="lat-section-head">{t('dashboard.recentSubjects')}</h3>
            <button type="button" className="lat-link" onClick={onNavigateToSubjects}>{t('dashboard.viewAll')}</button>
          </div>

          {recentSubjects.length > 0 ? (
            <div className="lat-subject-list">
              <div>
                <AnimatePresence mode="popLayout">
                  {recentSubjects.map((s) => {
                  const dateInfo = formatDate(s, t);
                  const status = getSubjectStatus(s, t);
                  return (
                    <motion.div key={s.id} layout variants={listItem} initial="initial" animate="animate" exit="exit" transition={{ duration: 0.2 }}>
                    <button
                      type="button"
                      className="lat-subject-row"
                      onClick={() => onSelect ? onSelect(s.id) : onNavigateToSubjects()}
                    >
                      <div className={`activity-avatar ${getColorClass(s.id)}`}>{getInitials(s.id)}</div>
                      <div className="lat-subject-row__body">
                        <span className="lat-subject-row__id">{s.id}</span>
                        <span className="lat-subject-row__meta">
                          {dateInfo.display ? `${t('subjectList.modified')}${dateInfo.display}` : t('subjectList.newlyAdded')}
                        </span>
                      </div>
                      <span className={`lat-status lat-status--${status.color === 'green' ? 'completed' : status.color === 'orange' ? 'queued' : status.color === 'red' ? 'error' : 'running'}`}>
                        {status.label}
                      </span>
                    </button>
                    </motion.div>
                  );
                  })}
                </AnimatePresence>
              </div>
            </div>
          ) : loadError ? (
            <ErrorState
              title={t('common.loadFailedTitle')}
              message={loadError}
              action={onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>{t('common.retryAction')}</Button>}
            />
          ) : loading ? (
            <SubjectSkeleton variant="list" label={t('common.loadingSubjects')} />
          ) : (
            <EmptyState
              icon="solar:users-group-rounded-bold-duotone"
              title={t('dashboard.noSubjectsFound')}
              description={t('subjects.noSubjectsDetected')}
              action={<Button variant="primary" size="sm" onClick={onNavigateToSubjects}>{t('sidebar.addSubject')}</Button>}
            />
          )}
        </motion.section>
      </div>

    </div>
  );
};

export default Dashboard;
