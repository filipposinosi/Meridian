import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import { getInitials, getColorClass } from '../utils/subjectHelpers';
import { formatDate } from '../utils/dateHelpers';
import { getSubjectStatus } from '../utils/subjectStatus';
import { springPresets } from '../config/motion-variants';
import type { Subject } from '../types';
import { Button, EmptyState, ErrorState, SubjectSkeleton } from './ui';
import Breadcrumb from './Breadcrumb';
import './SubjectList.css';

type StatusFilter = 'all' | 'processed' | 'pending' | 'error';

interface Props {
  subjects?: Subject[];
  loading?: boolean;
  loadError?: string | null;
  selected: string;
  selectedBatch?: string[];
  sortMode: 'alpha' | 'date';
  sortAsc: boolean;
  onSelect: (id: string) => void;
  onAlphaSort: () => void;
  onDateSort: () => void;
  onRefresh: () => void;
  onAdd: () => void;
  onToggleBatch?: (id: string) => void;
  onSelectAllBatch?: () => void;
  onClearBatch?: () => void;
  onRunPipeline?: () => void;
  onCompare?: () => void;
}

const STATUS_TO_LAT: Record<'green' | 'orange' | 'red', 'completed' | 'queued' | 'error'> = {
  green: 'completed',
  orange: 'queued',
  red: 'error',
};

const SubjectList: React.FC<Props> = ({
  subjects,
  loading = false,
  loadError = null,
  selected,
  selectedBatch = [],
  sortMode,
  sortAsc,
  onSelect,
  onAlphaSort,
  onDateSort,
  onRefresh,
  onAdd,
  onToggleBatch,
  onSelectAllBatch,
  onClearBatch,
  onRunPipeline,
  onCompare,
}) => {
  const { t } = useTranslation();
  const [search, setSearch] = React.useState('');
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all');

  const list: Subject[] = React.useMemo(() => {
    // Hide the app checkout itself when the library is its parent folder.
    return (Array.isArray(subjects) ? subjects : []).filter(s => !/^\.?meridian$/i.test(s.id));
  }, [subjects]);

  const filtered = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter(s => {
      if (q && !s.id.toLowerCase().includes(q)) return false;
      if (statusFilter === 'all') return true;
      const status = getSubjectStatus(s, t);
      if (statusFilter === 'processed') return status.color === 'green';
      if (statusFilter === 'pending')   return status.color === 'orange';
      if (statusFilter === 'error')     return status.color === 'red';
      return true;
    });
  }, [list, search, statusFilter, t]);

  const allSelected = filtered.length > 0 && filtered.every(s => selectedBatch.includes(s.id));
  const sortIndicator = (key: 'alpha' | 'date') =>
    sortMode === key ? (sortAsc ? '↑' : '↓') : '';

  const STATUS_OPTIONS: { value: StatusFilter; label: string }[] = [
    { value: 'all',       label: t('subjects.filterAll',       { defaultValue: 'All' }) },
    { value: 'processed', label: t('subjectList.processed') },
    { value: 'pending',   label: t('dashboard.pending') },
    { value: 'error',     label: t('subjects.filterError',     { defaultValue: 'Error' }) },
  ];

  return (
    <div className="lat-subjects">
      {/* Editorial header */}
      <motion.header
        className="lat-page-header"
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={springPresets.gentle}
      >
        <div className="lat-page-header__copy">
          <h1 className="lat-display lat-display--lg">{t('subjects.title')}</h1>
          <p className="lat-page-header__subtitle">
            {selectedBatch.length > 0
              ? t('subjects.selectedCount', { count: selectedBatch.length, defaultValue: `${selectedBatch.length} selected` })
              : t('subjects.subtitle', { count: list.length })}
          </p>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {selectedBatch.length > 0 ? (
            <motion.div
              key="batch"
              className="lat-page-header__actions lat-batch-actions"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.25, 1, 0.5, 1] }}
            >
              {onClearBatch && (
                <Button variant="ghost" size="sm" onClick={onClearBatch}>
                  <Icon icon="solar:close-circle-linear" width={14} />
                  {t('common.clear', { defaultValue: 'Clear' })}
                </Button>
              )}
              {onCompare && (
                <Button variant="secondary" size="sm" onClick={onCompare}>
                  <Icon icon="solar:chart-square-linear" width={14} />
                  {t('subjects.compare', { defaultValue: 'Compare' })}
                </Button>
              )}
              {onRunPipeline && (
                <button type="button" className="lat-run-btn" onClick={onRunPipeline}>
                  <Icon icon="solar:play-bold" width={13} />
                  <span>{t('subjects.runPipeline', { defaultValue: 'Run pipeline' })}</span>
                  <span
                    className="lat-run-btn__count"
                    aria-label={t('subjects.selectedCount', { count: selectedBatch.length, defaultValue: `${selectedBatch.length} selected` })}
                  >
                    {selectedBatch.length}
                  </span>
                </button>
              )}
            </motion.div>
          ) : (
            <motion.div
              key="default"
              className="lat-page-header__actions"
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.25, 1, 0.5, 1] }}
            >
              <Button variant="ghost" size="sm" onClick={onRefresh}>
                <Icon icon="solar:refresh-linear" width={14} />
                {t('common.refresh')}
              </Button>
              <Button variant="primary" size="sm" onClick={onAdd}>
                <Icon icon="solar:add-circle-linear" width={14} />
                {t('sidebar.addSubject')}
              </Button>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.header>

      {/* Filter bar */}
      <div className="lat-filter-bar">
        <div className="lat-search">
          <Icon icon="solar:magnifer-linear" width={14} className="lat-search__icon" />
          <input
            className="lat-search__input"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('subjects.searchPlaceholder', { defaultValue: 'Search by subject ID…' })}
            aria-label={t('subjects.searchLabel', { defaultValue: 'Search by subject ID' })}
          />
        </div>

        <div className="lat-pill-group" role="tablist">
          {STATUS_OPTIONS.map(opt => (
            <button
              key={opt.value}
              role="tab"
              aria-selected={statusFilter === opt.value}
              className={`lat-pill ${statusFilter === opt.value ? 'is-active' : ''}`}
              onClick={() => setStatusFilter(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="lat-sort-group">
          <Button
            variant={sortMode === 'date' ? 'secondary' : 'ghost'}
            size="sm"
            onClick={onDateSort}
            title={t('subjects.sortByDateTooltip')}
          >
            {t('subjects.sortByDate')} {sortIndicator('date')}
          </Button>
          <Button
            variant={sortMode === 'alpha' ? 'secondary' : 'ghost'}
            size="sm"
            onClick={onAlphaSort}
            title={t('subjects.sortAlphabeticalTooltip')}
          >
            {t('subjects.sortAlphabetical')} {sortIndicator('alpha')}
          </Button>
        </div>
      </div>

      {/* Table */}
      <div className="lat-table">
        <div className="lat-table__head">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={() => allSelected ? onClearBatch?.() : onSelectAllBatch?.()}
            disabled={!onSelectAllBatch || filtered.length === 0}
            aria-label="Select all"
          />
          <span />
          <span>{t('subjects.colSubject', { defaultValue: 'Subject' })}</span>
          <span>{t('subjects.colStatus', { defaultValue: 'Status' })}</span>
          <span>{t('subjects.colPipeline', { defaultValue: 'Pipeline' })}</span>
          <span>{t('subjects.colModified', { defaultValue: 'Modified' })}</span>
          <span />
        </div>

        {filtered.map(s => {
          const isSel = selectedBatch.includes(s.id);
          const isCurrent = selected === s.id;
          const dateInfo = formatDate(s, t);
          const status = getSubjectStatus(s, t);
          const latStatus = STATUS_TO_LAT[status.color];
          const pipelineSummary = s.has_preprocessed
            ? t('subjects.pipelinePreprocessed', { defaultValue: 'Preprocessed' })
            : t('subjects.pipelineNotPreprocessed', { defaultValue: 'Not preprocessed' });
          const pendingNote = s.pending_tractograms > 0
            ? ` · ${t('subjects.pendingTractograms', { count: s.pending_tractograms })}`
            : '';

          return (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              className={`lat-table__row ${isSel ? 'is-batch-selected' : ''} ${isCurrent ? 'is-current' : ''}`}
              onClick={() => onSelect(s.id)}
              onKeyDown={e => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onSelect(s.id);
                }
              }}
            >
              <input
                type="checkbox"
                checked={isSel}
                onChange={() => onToggleBatch?.(s.id)}
                onClick={e => e.stopPropagation()}
                aria-label={s.id}
                disabled={!onToggleBatch}
              />
              <div className={`activity-avatar ${getColorClass(s.id)}`}>{getInitials(s.id)}</div>
              <div className="lat-table__id">
                <div className="lat-table__id-main" title={s.id}>{s.id}</div>
              </div>
              <span className={`lat-status lat-status--${latStatus}`}>{status.label}</span>
              <span className="lat-table__pipeline" title={`${pipelineSummary}${pendingNote}`}>
                {pipelineSummary}{pendingNote}
              </span>
              <span className="lat-table__modified lat-mono">
                {dateInfo.display || t('subjectList.newlyAdded')}
              </span>
              <Icon icon="solar:alt-arrow-right-linear" width={14} className="lat-table__chev" />
            </div>
          );
        })}

        {list.length === 0 && loading && !loadError ? (
          <SubjectSkeleton variant="table" label={t('common.loadingSubjects')} />
        ) : filtered.length === 0 && (
          <div className="lat-table__empty">
            {list.length === 0 && loadError ? (
              <ErrorState
                title={t('common.loadFailedTitle')}
                message={loadError}
                action={<Button variant="secondary" size="sm" onClick={onRefresh}>{t('common.retryAction')}</Button>}
              />
            ) : list.length === 0 ? (
              <EmptyState
                icon="solar:users-group-rounded-bold-duotone"
                title={t('subjects.noSubjectsDetected')}
                action={<Button variant="primary" size="sm" onClick={onAdd}>{t('sidebar.addSubject')}</Button>}
              />
            ) : (
              t('subjects.noMatch', { defaultValue: 'No subjects match the current filters.' })
            )}
          </div>
        )}
      </div>

      {filtered.length > 0 && (
        <div className="lat-table__footer lat-mono">
          <span>{t('subjects.shownCount', { count: filtered.length })}</span>
        </div>
      )}
    </div>
  );
};

export default SubjectList;
