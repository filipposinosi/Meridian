import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { apiUrl } from '../lib/apiBase';
import { Icon } from '@iconify/react/offline';
import { motion, AnimatePresence } from 'motion/react';
import { Button, EmptyState, SubjectPicker } from './ui';
import { formatNumber } from '../lib/format';
import { useNotifications } from './Notifications';
import { useTranslation } from '../locales/useTranslation';
import { GroupTractometryChart } from './charts/GroupTractometryChart';
import type { Subject } from '../types';
import './Workflow.css';
import './CrossSubjectTractometry.css';

interface Props {
  subjects: Subject[];
}

interface TreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: TreeNode[];
}

interface TractRef {
  subjectId: string;
  baseName: string;
  path: string;
}

type Metric = 'fa' | 'ad' | 'rd' | 'md';

export interface GroupTractometryResult {
  tract_name: string;
  metric: Metric;
  n_points: number;
  n_subjects: number;
  subjects: Array<{
    subject_id: string;
    tract: string;
    tract_basename: string;
    n_streamlines: number;
    mean: number[];
    std: number[];
    lesion_distance?: {
      distances?: {
        tumorcore?: {
          min_distance_mm: number;
          mean_lesion_voxel_distance_mm: number;
          lesion_mask: string;
          intersects: boolean;
        };
        edema?: {
          min_distance_mm: number;
          mean_lesion_voxel_distance_mm: number;
          lesion_mask: string;
          intersects: boolean;
        };
        necrosis?: {
          min_distance_mm: number;
          mean_lesion_voxel_distance_mm: number;
          lesion_mask: string;
          intersects: boolean;
        };
      };
      min_distance_mm?: number;
      mean_lesion_voxel_distance_mm?: number;
      lesion_mask?: string;
      intersects?: boolean;
    } | null;
    lesion_distance_error?: { reason: string; status: number } | null;
  }>;
  skipped: Array<{ subject_id: string; reason: string; status: number }>;
  group_mean: number[];
  group_std: number[];
  group_sem: number[];
  average_lesion_distance_mm: number | null;
  lesion_distance_subjects: number;
  x: number[];
}



const METRIC_LABELS: Record<Metric, string> = {
  fa: 'Fractional Anisotropy (FA)',
  ad: 'Axial Diffusivity (AD)',
  rd: 'Radial Diffusivity (RD)',
  md: 'Mean Diffusivity (MD)',
};

const formatDistance = (value: number | null | undefined): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  if (value < 0.1) return '<0.1 mm';
  return `${value.toFixed(value < 10 ? 1 : 0)} mm`;
};

const collectTracts = (subjectId: string, node: TreeNode): TractRef[] => {
  const tracts: TractRef[] = [];
  if (node.type === 'file') {
    const lower = node.name.toLowerCase();
    if (lower.endsWith('.tck') && node.path.includes('processed/tracts/')) {
      tracts.push({
        subjectId,
        baseName: node.name.replace(/\.(tck|trk)$/i, ''),
        path: node.path,
      });
    }
  } else if (node.children) {
    for (const c of node.children) {
      tracts.push(...collectTracts(subjectId, c));
    }
  }
  return tracts;
};

export const CrossSubjectTractometry: React.FC<Props> = ({ subjects }) => {
  const { t } = useTranslation();
  const [allTracts, setAllTracts] = useState<TractRef[] | null>(null);
  const [search, setSearch] = useState('');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingTract, setLoadingTract] = useState(false);
  const [loadedResult, setLoadedResult] = useState<GroupTractometryResult | null>(null);
  const [metric, setMetric] = useState<Metric>('fa');
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>([]);
  const { addNotification } = useNotifications();

  const subjectIds = useMemo(() => subjects.map(s => s.id), [subjects]);
  useEffect(() => {
    setSelectedSubjects(prev => {
      const valid = prev.filter(id => subjectIds.includes(id));
      return valid.length > 0 ? valid : subjectIds;
    });
  }, [subjectIds.join(',')]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all(
      subjects.map(async (s) => {
        try {
          const resp = await axios.get(apiUrl(`/subjects/${s.id}/nifti-tree`));
          return collectTracts(s.id, resp.data);
        } catch (e) {
          return [];
        }
      })
    ).then((groups) => {
      if (cancelled) return;
      setAllTracts(groups.flat());
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [subjects.map(s => s.id).join(',')]);

  const grouped = useMemo(() => {
    const map = new Map<string, TractRef[]>();
    (allTracts ?? []).forEach(t => {
      const arr = map.get(t.baseName) ?? [];
      arr.push(t);
      map.set(t.baseName, arr);
    });
    return Array.from(map.entries())
      .map(([name, refs]) => ({ name, refs }))
      .sort((a, b) => b.refs.length - a.refs.length || a.name.localeCompare(b.name));
  }, [allTracts]);

  const filtered = useMemo(
    () => grouped.filter(g =>
      !search.trim() || g.name.toLowerCase().includes(search.toLowerCase())
    ),
    [grouped, search]
  );

  const selected = grouped.find(g => g.name === selectedName);

  const runGroupTractometry = async (m: Metric) => {
    if (!selected) return;
    const refs = selected.refs.filter(r => selectedSubjects.includes(r.subjectId));
    if (refs.length === 0) {
      addNotification(t('crossSubjectTractometry.notInAnySubject'), 'warning');
      return;
    }
    setLoadingTract(true);
    try {
      const resp = await axios.post<GroupTractometryResult>(apiUrl('/tractometry/cross-subject'), {
        tract_name: selected.name,
        paths: refs.map(r => r.path),
        subjects: refs.map(r => r.subjectId),
        metric: m,
        n_points: 100,
        compute_lesion_distance: true,
      });
      setLoadedResult(resp.data);
      if (resp.data.n_subjects === 0) {
        addNotification(
          t('crossSubjectTractometry.noneProcessed', { skipped: resp.data.skipped.length }),
          'warning'
        );
      } else {
        addNotification(
          t('crossSubjectTractometry.groupDone', { count: resp.data.n_subjects, metric: m.toUpperCase() }) +
          (resp.data.skipped.length > 0 ? t('crossSubjectTractometry.skippedSuffix', { count: resp.data.skipped.length }) : ''),
          'success'
        );
      }
    } catch (e: any) {
      const detail = e?.response?.data?.detail || e?.message || t('crossSubjectTractometry.computeFailed');
      addNotification(detail, 'error');
    } finally {
      setLoadingTract(false);
    }
  };

  const handleLoad = () => {
    void runGroupTractometry(metric);
  };

  const handleMetricSwitch = (m: Metric) => {
    setMetric(m);
    if (loadedResult) void runGroupTractometry(m);
  };

  const selectTract = (name: string) => {
    setSelectedName(prev => (prev === name ? null : name));
    setLoadedResult(null);
  };

  if (loading && !allTracts) {
    return (
      <div className="xtract-loading">
        <Icon icon="solar:loader-bold" className="spin" width={20} />
        <span>Scanning tracts across subjects…</span>
      </div>
    );
  }

  if (!grouped.length) {
    return (
      <div className="xtract-empty">
        <Icon icon="solar:branching-paths-down-bold-duotone" width={28} />
        <span>No processed tracts found yet. Run a tracking pipeline to populate.</span>
      </div>
    );
  }

  return (
    <div className="xtract">
      <div className="xtract__layout">
        {/* Rail: filter + browse */}
        <div className="xtract__rail">
          <div className="xtract__search">
            <Icon icon="solar:magnifer-bold-duotone" width={16} />
            <input
              type="text"
              placeholder={t('crossSubjectTractometry.searchTractName')}
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>

          <SubjectPicker
            subjects={subjects}
            selected={selectedSubjects}
            onChange={setSelectedSubjects}
            label={t('crossSubjectTractometry.subjects')}
            allLabel={t('crossSubjectTractometry.all', { defaultValue: 'All' })}
            clearLabel={t('crossSubjectTractometry.clear', { defaultValue: 'Clear' })}
            searchPlaceholder={t('crossSubjectTractometry.searchSubjects', { defaultValue: 'Search subjects…' })}
            emptyText={t('crossSubjectTractometry.noSubjectsFound', { defaultValue: 'No subjects found' })}
            idleLabel={t('crossSubjectTractometry.selectSubjects', { defaultValue: 'Select subjects' })}
          />

          <div className="xtract__rail-head">
            <span className="xtract__rail-title">{t('crossSubjectTractometry.tractGroups')}</span>
            <span className="xtract__count">{filtered.length}</span>
          </div>

          <div className="xtract__list">
            {filtered.map((g) => (
              <button
                key={g.name}
                className={`xtract__row ${selectedName === g.name ? 'active' : ''}`}
                onClick={() => selectTract(g.name)}
              >
                <span className="xtract__row-name">{g.name}</span>
                <span className="xtract__row-badge">{g.refs.length}</span>
              </button>
            ))}
            {filtered.length === 0 && (
              <div className="xtract__row-empty">{t('crossSubjectTractometry.noMatchingTracts', { defaultValue: 'No matching tract groups.' })}</div>
            )}
          </div>
        </div>

        {/* Main: detail + results, one continuous flow */}
        <div className="xtract__main">
          <AnimatePresence mode="wait">
            {!selected ? (
              <motion.div
                key="empty"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.15 }}
              >
                <EmptyState
                  icon="solar:branching-paths-down-bold-duotone"
                  title={t('crossSubjectTractometry.selectPrompt', { defaultValue: 'Select a tract group' })}
                  description={t('crossSubjectTractometry.selectPromptDesc', { defaultValue: 'Choose a tract from the list to compute group tractometry.' })}
                />
              </motion.div>
            ) : (
              <motion.div
                key={selected.name}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="xtract__main-inner"
              >
                <div className="xtract__panel-head">
                  <div>
                    <h2 className="xtract__tract-title">{selected.name}</h2>
                    <p className="xtract__tract-caption">{t('crossSubjectTractometry.presentInSubjects', { count: selected.refs.length, total: subjects.length })}</p>
                  </div>
                  <div className="xtract__presence">
                    {subjects.map(s => {
                      const has = selected.refs.find(r => r.subjectId === s.id);
                      return (
                        <span key={s.id} className={`xtract__presence-tag ${has ? 'present' : 'absent'}`}>
                          <Icon icon={has ? 'solar:check-circle-bold' : 'solar:close-circle-bold-duotone'} width={11} />
                          {s.id}
                        </span>
                      );
                    })}
                  </div>
                </div>

                <div className="xtract__actions-row">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleLoad}
                    loading={loadingTract}
                    disabled={loadingTract}
                  >
                    <Icon icon="solar:download-bold-duotone" width={14} />
                    {t('tractometry.computeTractometry')}
                  </Button>
                </div>

                {/* Tractometry results — inline, hairline-divided, no boxed panel */}
                <AnimatePresence>
                  {loadedResult && (
                    <motion.div
                      className="xtract__section"
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.22 }}
                    >
                      <div className="xtract__section-head">
                        <div className="xtract__section-headline">
                          <span className="xtract__section-label">{t('tractometry.computeTractometry')}</span>
                          <span className="xtract__section-meta">
                            {loadedResult.n_subjects} {t('crossSubjectTractometry.subjects')}
                            {loadedResult.average_lesion_distance_mm != null && (
                              <> · {t('crossSubjectTractometry.lesionDistance', { defaultValue: 'Lesion dist.' })} {formatDistance(loadedResult.average_lesion_distance_mm)}</>
                            )}
                          </span>
                        </div>
                        <div className="xtract__metric-switch" role="group" aria-label={t('crossSubjectTractometry.metric', { defaultValue: 'Metric' })}>
                          {(['fa', 'ad', 'rd', 'md'] as Metric[]).map((m) => (
                            <button
                              key={m}
                              className={`xtract__pill ${metric === m ? 'active' : ''}`}
                              aria-pressed={metric === m}
                              onClick={() => handleMetricSwitch(m)}
                              disabled={loadingTract}
                              title={METRIC_LABELS[m]}
                            >
                              {m.toUpperCase()}
                            </button>
                          ))}
                        </div>
                        <button
                          className="xtract__close-btn"
                          onClick={() => setLoadedResult(null)}
                          title={t('crossSubjectTractometry.clearResults')}
                        >
                          <Icon icon="solar:close-circle-bold-duotone" width={16} />
                        </button>
                      </div>

                      <div className="xtract__result-grid">
                        <div className="xtract__chart-col">
                          {loadedResult.n_subjects > 0 ? (
                            <GroupTractometryChart result={loadedResult} />
                          ) : (
                            <div className="xtract__no-data">
                              <Icon icon="solar:danger-circle-bold-duotone" width={28} />
                              <p>{t('crossSubjectTractometry.noData', { metric: loadedResult.metric.toUpperCase() })}</p>
                              <small>{t('crossSubjectTractometry.missingScalarMaps')}</small>
                            </div>
                          )}
                        </div>

                        <div className="xtract__table">
                          <div className="xtract__head">
                            <span>{t('crossSubjectTractometry.subject')}</span>
                            <span>{t('crossSubjectTractometry.streamlines')}</span>
                            <span>{t('crossSubjectTractometry.lesionDistance', { defaultValue: 'Lesion dist.' })}</span>
                          </div>
                          {loadedResult.subjects.map((r) => {
                            const d = r.lesion_distance;
                            const cands = [d?.distances?.tumorcore, d?.distances?.edema, d?.distances?.necrosis].filter(Boolean) as Array<{ min_distance_mm: number; intersects: boolean }>;
                            const nearest = cands.length
                              ? cands.reduce((a, b) => (b.min_distance_mm < a.min_distance_mm ? b : a))
                              : (typeof d?.min_distance_mm === 'number' ? { min_distance_mm: d.min_distance_mm, intersects: !!d.intersects } : null);
                            return (
                              <div key={r.subject_id} className="xtract__row-result">
                                <span className="xtract__cell-subject" title={r.subject_id}>{r.subject_id}</span>
                                <span className="xtract__cell-status">{formatNumber(r.n_streamlines)}</span>
                                <span className={`xtract__cell-distance ${nearest?.intersects ? 'intersects' : ''}`}>
                                  {nearest
                                    ? `${formatDistance(nearest.min_distance_mm)}${nearest.intersects ? ` · ${t('crossSubjectTractometry.hit')}` : ''}`
                                    : r.lesion_distance_error ? t('crossSubjectTractometry.notAvailable') : '–'}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {loadedResult.skipped.length > 0 && (
                        <details className="xtract__skipped">
                          <summary>
                            {loadedResult.skipped.length} {loadedResult.skipped.length === 1 ? t('crossSubjectConnectivity.subjectsSkipped') : t('crossSubjectConnectivity.subjectsSkippedPlural')}
                          </summary>
                          <ul>
                            {loadedResult.skipped.map((s) => (
                              <li key={s.subject_id}>
                                <strong>{s.subject_id}</strong>: {s.reason}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
};

export default CrossSubjectTractometry;
