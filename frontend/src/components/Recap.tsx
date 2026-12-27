import React from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useTranslation } from '../locales/useTranslation';
import { useSettings } from '../contexts/SettingsContext';
import { useRuns } from './RunContext';
import { useNotifications } from './Notifications';
import { springPresets, fadeInUp } from '../config/motion-variants';
import { getSubjectStatus } from '../utils/subjectStatus';
import { Button, EmptyState, Input } from './ui';
import ConnectivityBox from './ConnectivityBox';
import type { Subject } from '../types';
import { API_BASE as API, getApiErrorMessage } from '../lib/apiBase';
import { formatNumber } from '../lib/format';
import './Recap.css';

// Concurrency limiter — run at most `limit` async tasks at a time.
async function withConcurrency<T, I>(
  items: I[],
  limit: number,
  fn: (item: I) => Promise<T | null>,
): Promise<(T | null)[]> {
  const results: (T | null)[] = new Array(items.length).fill(null);
  let idx = 0;
  const runNext = async (): Promise<void> => {
    if (idx >= items.length) return;
    const i = idx++;
    results[i] = await fn(items[i]);
    return runNext();
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
  return results;
}

// Motion transition constants — extracted to avoid new object refs on every render.
const T_HEADER   = springPresets.gentle;
const T_RECAP = { ...springPresets.gentle, delay: 0.08 };
const T_CONNECT  = { ...springPresets.gentle, delay: 0.12 };

interface ClinicalData {
  indication?: string;
  age?: string;
  sex?: string;
  eloquent?: string;
  surgeon?: string;
  surgery_date?: string;
  notes?: string;
}

const CLINICAL_FIELDS: { key: keyof ClinicalData; label: string }[] = [
  { key: 'indication', label: 'Indication' },
  { key: 'age', label: 'Age' },
  { key: 'sex', label: 'Sex' },
  { key: 'eloquent', label: 'Eloquent area' },
  { key: 'surgeon', label: 'Surgeon' },
  { key: 'surgery_date', label: 'Surgery date' },
  { key: 'notes', label: 'Notes' },
];

interface RecapProps {
  subjectId: string;
  subjects: Subject[];
  onBack: () => void;
  onOpenViewer: () => void;
}

interface TractRisk { name: string; distance: number; intersects: boolean }

type RiskSeverity = 'danger' | 'warn' | 'neutral';

const severityOf = (risk: TractRisk, threshold: number): RiskSeverity => {
  if (risk.intersects) return 'danger';
  if (risk.distance <= threshold * 0.5) return 'warn';
  return 'neutral';
};

const Recap: React.FC<RecapProps> = ({ subjectId, subjects, onBack, onOpenViewer }) => {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const { addNotification } = useNotifications();
  const threshold = settings.modules?.lesionDistanceThresholdMm ?? 10;
  const subject = subjects.find(s => s.id === subjectId);

  const [clinical, setClinical] = React.useState<ClinicalData>({});
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState<ClinicalData>({});
  const [savingClinical, setSavingClinical] = React.useState(false);
  const [lesionVol, setLesionVol] = React.useState<{
    found: boolean;
    volume_cm3: number | null;
    voxel_count?: number;
    path?: string | null;
  } | null>(null);

  const [risks, setRisks] = React.useState<TractRisk[] | null>(null);
  const [risksLoading, setRisksLoading] = React.useState(false);
  const [risksFailed, setRisksFailed] = React.useState(0);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [risksError, setRisksError] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  const saveLockRef = React.useRef(false);

  // Clinical + lesion volume — cancellable on subject change.
  React.useEffect(() => {
    if (!subjectId) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;

    setLoadError(null);

    axios.get(`${API}/subjects/${subjectId}/clinical`, { signal })
      .then(r => { if (!signal.aborted) setClinical(r.data.clinical || {}); })
      .catch((e) => {
        if (signal.aborted || axios.isCancel(e)) return;
        console.error('Failed to load clinical data:', e);
        setClinical({});
        setLoadError(getApiErrorMessage(e));
      });

    axios.get(`${API}/subjects/${subjectId}/lesion-volume`, { signal })
      .then(r => { if (!signal.aborted) setLesionVol(r.data); })
      .catch((e) => {
        if (signal.aborted || axios.isCancel(e)) return;
        console.error('Failed to load lesion volume:', e);
        setLesionVol({ found: false, volume_cm3: null });
        setLoadError(getApiErrorMessage(e));
      });

    return () => ctrl.abort();
  }, [subjectId, reloadKey]);

  // Per-tract lesion distances — uses /tract-files (targeted scan) instead of
  // /nifti-tree (full folder traversal), capped at 8 concurrent requests.
  React.useEffect(() => {
    if (!subjectId) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    setRisksLoading(true);
    setRisksError(null);
    setRisksFailed(0);

    const run = async () => {
      try {
        const r = await axios.get(`${API}/subjects/${subjectId}/tract-files`, { signal });
        const tracts: { name: string; path: string }[] = r.data.tracts ?? [];

        const results = await withConcurrency(tracts, 8, async ({ name, path }) => {
          try {
            const resp = await axios.get(`${API}/subjects/${subjectId}/tract-lesion-distance`, {
              params: { tract: path },
              signal,
            });
            const d = resp.data;
            const cands = [d?.distances?.tumorcore, d?.distances?.edema, d?.distances?.necrosis]
              .filter(Boolean) as Array<{ min_distance_mm: number; intersects: boolean }>;
            const nearest = cands.length
              ? cands.reduce((a, b) => (b.min_distance_mm < a.min_distance_mm ? b : a))
              : (typeof d?.min_distance_mm === 'number' ? { min_distance_mm: d.min_distance_mm, intersects: !!d.intersects } : null);
            const displayName = name.replace(/\.(tck|trk)$/i, '');
            return nearest ? { name: displayName, distance: nearest.min_distance_mm, intersects: nearest.intersects } : null;
          } catch (e) {
            // One tract failing must not hide the others; it is counted and surfaced below.
            if (!signal.aborted && !axios.isCancel(e)) {
              console.debug('tract-lesion-distance failed for', path, e);
              setRisksFailed(n => n + 1);
            }
            return null;
          }
        });

        if (!signal.aborted) {
          setRisks((results.filter(Boolean) as TractRisk[]).sort((a, b) => a.distance - b.distance));
        }
      } catch (e) {
        if (!signal.aborted && !axios.isCancel(e)) {
          console.error('Failed to load tract files:', e);
          setRisksError(getApiErrorMessage(e));
          setRisks([]);
        }
      } finally {
        if (!signal.aborted) setRisksLoading(false);
      }
    };

    run();
    return () => ctrl.abort();
  }, [subjectId, reloadKey]);

  const startEdit = () => { setDraft(clinical); setEditing(true); };
  const saveClinical = async () => {
    if (saveLockRef.current) return;
    saveLockRef.current = true;
    setSavingClinical(true);
    try {
      const r = await axios.put(`${API}/subjects/${subjectId}/clinical`, { clinical: draft });
      setClinical(r.data.clinical || {});
      setEditing(false);
    } catch (e) {
      // Keep the form open so the user does not lose their input.
      console.error('Failed to save clinical data:', e);
      addNotification(t('recap.saveClinicalFailed', { error: getApiErrorMessage(e) }), 'error');
    } finally {
      saveLockRef.current = false;
      setSavingClinical(false);
    }
  };

  const hasClinical = React.useMemo(
    () => Object.values(clinical).some(v => v && String(v).trim()),
    [clinical],
  );

  const atRisk = React.useMemo(
    () => (risks ?? []).filter(r => r.intersects || r.distance <= threshold),
    [risks, threshold],
  );

  const tractColumns = React.useMemo<[TractRisk[], TractRisk[]]>(() => {
    if (!risks || risks.length === 0) return [[], []];
    const mid = Math.ceil(risks.length / 2);
    return [risks.slice(0, mid), risks.slice(mid)];
  }, [risks]);

  if (!subject) {
    return (
      <div className="lat-recap">
        <EmptyState
          icon="solar:user-cross-rounded-bold-duotone"
          title={t('common.unknownSubject', { defaultValue: 'Unknown subject' })}
          action={<Button variant="ghost" size="sm" onClick={onBack}>{t('header.back')}</Button>}
        />
      </div>
    );
  }

  const overallStatus = getSubjectStatus(subject, t);

  return (
    <div className="lat-recap">
      <motion.header
        className="lat-page-header"
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={T_HEADER}
      >
        <div className="lat-page-header__copy">
          <h1 className="lat-display lat-display--lg">
            <span className="lat-recap__title-id">{subject.id}</span>
            <span className="lat-recap__title-status"> · {overallStatus.label}</span>
          </h1>
          <div className="lat-recap__meta-strip">
            {lesionVol?.found && lesionVol.volume_cm3 != null && (
              <span className="lat-recap__meta-pill">
                {t('recap.lesionCm3Value', {
                  volume: formatNumber(lesionVol.volume_cm3, { maximumFractionDigits: 2 }),
                })}
              </span>
            )}
            {lesionVol?.found && (
              <span className={`lat-recap__meta-pill ${atRisk.length > 0 ? 'lat-recap__meta-pill--danger' : ''}`}>
              {risksLoading ? t('common.loading') : t('recap.tractRiskShort', {
                count: atRisk.length,
                total: risks?.length ?? 0,
              })}
              </span>
            )}
          </div>
        </div>
        <div className="lat-page-header__actions">
          <Button variant="primary" size="sm" onClick={onOpenViewer}>
            <Icon icon="solar:arrow-left-linear" width={14} />
            {t('recap.backToViewer')}
          </Button>
        </div>
      </motion.header>

      {loadError && (
        <div className="lat-recap__empty-inline lat-recap__empty-inline--danger" role="alert">
          {t('recap.loadError', { error: loadError })}{' '}
          <Button variant="ghost" size="sm" onClick={() => setReloadKey(k => k + 1)}>{t('common.retry')}</Button>
        </div>
      )}

      <div className="lat-recap__body">
        <div className="lat-recap__main">
          <motion.section
            variants={fadeInUp}
            initial="initial"
            animate="animate"
            transition={T_RECAP}
          >
            {lesionVol?.found ? (
              <section className="lat-recap__panel">
                <div className="lat-recap__section-head">
                  <h2 className="lat-section-head">
                    {t('recap.tractsAtRisk', { defaultValue: 'Tracts' })}
                    <span className="lat-recap__section-hint">
                      {risks ? t('recap.bundles', { count: risks.length }) : ''}{risks ? ' · ' : ''}{t('recap.thresholdHint', { threshold: formatNumber(threshold) })}
                    </span>
                  </h2>
                  {risks && risks.length > 0 && (
                    <span className="lat-recap__tract-count">
                      {atRisk.length > 0
                        ? t('recap.tractRiskCount', { count: atRisk.length, total: risks.length })
                        : t('recap.noTractsAtRisk')}
                    </span>
                  )}
                </div>

                {risksLoading ? (
                  <div className="lat-recap__empty-inline lat-recap__empty-inline--with-icon">
                    <Icon icon="solar:loader-bold" className="spin" width={14} />
                    {t('recap.loadingTractRisk', { defaultValue: 'Measuring tract distances…' })}
                  </div>
                ) : risks && risks.length > 0 ? (
                  <>
                    <div className="lat-recap__tract-legend" aria-hidden>
                      <span className="lat-recap__legend-item lat-recap__legend-item--danger"><i className="lat-recap__legend-dot" /> {t('recap.intersects', { defaultValue: 'Intersects' })}</span>
                      <span className="lat-recap__legend-item lat-recap__legend-item--warn"><i className="lat-recap__legend-dot" /> ≤ {formatNumber(threshold * 0.5, { maximumFractionDigits: 0 })} mm</span>
                      <span className="lat-recap__legend-item"><i className="lat-recap__legend-dot" /> {t('recap.safe')}</span>
                    </div>

                    <div className="lat-recap__tract-table" role="table" aria-label={t('recap.tractsAtRisk', { defaultValue: 'Tracts' })}>
                      {tractColumns.map((col, ci) => (
                        <div key={ci} className="lat-recap__tract-col" role="rowgroup">
                          <div className="lat-recap__tract-col-head" role="row">
                            <span role="columnheader">{t('recap.tractColTract', { defaultValue: 'Tract' })}</span>
                            <span role="columnheader" className="lat-recap__tract-col-head__dist">{t('recap.tractColDistance', { defaultValue: 'Distance' })}</span>
                          </div>
                          {col.map(risk => {
                            const sev = severityOf(risk, threshold);
                            return (
                              <div key={risk.name} className={`lat-recap__tract-row lat-recap__tract-row--${sev}`} role="row">
                                <span className="lat-recap__tract-dot" aria-hidden />
                                <span className="lat-recap__tract-name" title={risk.name} role="cell">{risk.name}</span>
                                <span className="lat-recap__tract-dist" role="cell">
                                  {risk.intersects
                                    ? t('recap.intersects', { defaultValue: 'Intersects' })
                                    : `${formatNumber(risk.distance, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} mm`}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  </>
                ) : risksError ? (
                  <div className="lat-recap__empty-inline lat-recap__empty-inline--danger" role="alert">
                    {t('recap.risksError', { error: risksError })}{' '}
                    <Button variant="ghost" size="sm" onClick={() => setReloadKey(k => k + 1)}>{t('common.retry')}</Button>
                  </div>
                ) : (
                  <div className="lat-recap__empty-inline">
                    {t('recap.noTractFiles', { defaultValue: 'No tract files found for this subject.' })}
                  </div>
                )}
                {!risksLoading && risksFailed > 0 && (
                  <div className="lat-recap__empty-inline lat-recap__empty-inline--danger" role="status">
                    {t('recap.partialTracts', { count: risksFailed })}
                  </div>
                )}
              </section>
            ) : (
              <section className="lat-recap__panel">
                <h2 className="lat-section-head">
                  {t('recap.lesionAnalysis', { defaultValue: 'Lesion analysis' })}
                </h2>
                <div className="lat-recap__empty-inline">
                  {t('recap.noLesionMask', { defaultValue: 'No segmented lesion mask found for this subject.' })}
                </div>
              </section>
            )}
          </motion.section>
        </div>

        <aside className="lat-recap__rail">
          <div className="lat-recap__data-list">
            <div className="lat-recap__clinical-head">
              <div className="lat-section-head lat-section-head--sm lat-recap__rail-head">
                {t('recap.clinical', { defaultValue: 'Clinical' })}
              </div>
              {!editing && (
                <button className="lat-link" onClick={startEdit}>
                  {hasClinical ? t('common.edit', { defaultValue: 'Edit' }) : t('recap.addClinical', { defaultValue: 'Add' })}
                </button>
              )}
            </div>

            {editing ? (
              <div className="lat-recap__clinical-form">
                {CLINICAL_FIELDS.map(({ key, label }) => (
                  <div key={key} className="lat-recap__clinical-field">
                    <label className="lat-eyebrow lat-eyebrow--muted lat-recap__data-key">
                      {t(`recap.clinicalField.${key}`, { defaultValue: label })}
                    </label>
                    {key === 'notes' ? (
                      <textarea
                        className="lat-recap__clinical-textarea"
                        rows={2}
                        value={draft[key] || ''}
                        onChange={(e) => setDraft(d => ({ ...d, [key]: e.target.value }))}
                      />
                    ) : (
                      <Input
                        value={draft[key] || ''}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDraft(d => ({ ...d, [key]: e.target.value }))}
                      />
                    )}
                  </div>
                ))}
                <div className="lat-recap__clinical-actions">
                  <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={savingClinical}>
                    {t('common.cancel', { defaultValue: 'Cancel' })}
                  </Button>
                  <Button variant="primary" size="sm" onClick={saveClinical} disabled={savingClinical}>
                    {savingClinical ? t('common.saving', { defaultValue: 'Saving…' }) : t('common.save', { defaultValue: 'Save' })}
                  </Button>
                </div>
              </div>
            ) : hasClinical ? (
              CLINICAL_FIELDS.filter(({ key }) => clinical[key] && String(clinical[key]).trim()).map(({ key, label }) => (
                <div key={key} className="lat-recap__data-item">
                  <span className="lat-eyebrow lat-eyebrow--muted lat-recap__data-key">
                    {t(`recap.clinicalField.${key}`, { defaultValue: label })}
                  </span>
                  <span className="lat-recap__data-value">{clinical[key]}</span>
                </div>
              ))
            ) : (
              <div className="lat-recap__clinical-empty">
                {t('recap.noClinical', { defaultValue: 'No clinical data recorded yet.' })}
              </div>
            )}
          </div>
        </aside>
      </div>

      <motion.section
        className="lat-recap__connectome"
        variants={fadeInUp}
        initial="initial"
        animate="animate"
        transition={T_CONNECT}
      >
        <div className="lat-recap__section-head">
          <h2 className="lat-section-head">
            {t('recap.connectome', { defaultValue: 'Connectome statistics' })}
          </h2>
        </div>
        <ConnectivityBox subject={subject.id} />
      </motion.section>
    </div>
  );
};

export default Recap;
