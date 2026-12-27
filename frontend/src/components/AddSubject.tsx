import React, { useState, useMemo, useRef, useCallback } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import { fadeInUp, springPresets } from '../config/motion-variants';
import { Button, Input } from './ui';
import './AddSubject.css';

// Mirrors the backend rule (400 otherwise): ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$
export const SUBJECT_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export interface ScanInfo {
  src_path: string;
  filename: string;
  series_description: string;
  inferred_modality: string;
  dimensions: string;
  resolution: string;
  slice_count: number;
  snapshot: string | null;
}

type Modality = 'T1w' | 'T1c' | 'T2w' | 'FLAIR' | 'dwi' | 'skip';
const MODALITIES: { value: Modality; label: string }[] = [
  { value: 'T1w',  label: 'T1'    },
  { value: 'T1c',  label: 'T1c'   },
  { value: 'T2w',  label: 'T2'    },
  { value: 'FLAIR', label: 'FLAIR' },
  { value: 'dwi',  label: 'DWI'   },
  { value: 'skip', label: '' }, // label resolved via t('addSubject.skip')
];

interface AddSubjectProps {
  newSubjectId: string;
  setNewSubjectId: (val: string) => void;
  dicomPath: string;
  setDicomPath: (val: string) => void;
  onConvert: () => void;
  conversionStep: 'idle' | 'converting' | 'review' | 'done' | 'error';
  conversionScans: ScanInfo[] | null;
  onFinalize: (assignments: Record<string, string>) => void | Promise<void>;
  existingPatientIds?: string[];
  onPatientLink?: (patientId: string, subjectId: string, date: string) => void;
}

const ScanCard: React.FC<{
  scan: ScanInfo;
  selected: Modality;
  onSelect: (m: Modality) => void;
}> = React.memo(({ scan, selected, onSelect }) => {
  const { t } = useTranslation();
  return (
    <div className="scan-card">
      <div className="scan-card__image">
        {scan.snapshot ? (
          <img src={`data:image/jpeg;base64,${scan.snapshot}`} alt={scan.series_description || t('addSubject.seriesPreview')} />
        ) : (
          <div className="scan-card__no-preview">
            <Icon icon="solar:camera-off-bold-duotone" width={24} />
          </div>
        )}
      </div>
      <div className="scan-card__body">
        <div className="scan-card__title" title={scan.series_description}>{scan.series_description}</div>
        <div className="scan-card__meta">
          <span className="scan-card__dim">{scan.dimensions}</span>
          <span className="scan-card__sep">·</span>
          <span className="scan-card__res">{scan.resolution}</span>
        </div>
        <div className="scan-card__chips">
          {MODALITIES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className={`scan-chip${selected === value ? ` scan-chip--active${value === 'skip' ? ' scan-chip--skip' : ''}` : ''}`}
              onClick={() => onSelect(value)}
            >
              {value === 'skip' ? t('addSubject.skip') : label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
});

const AddSubject: React.FC<AddSubjectProps> = ({
  newSubjectId,
  setNewSubjectId,
  dicomPath,
  setDicomPath,
  onConvert,
  conversionStep,
  conversionScans,
  onFinalize,
  existingPatientIds,
  onPatientLink,
}) => {
  const { t } = useTranslation();
  const [assignments, setAssignments] = useState<Record<string, Modality>>({});
  const [patientId, setPatientId] = useState('');
  const [finalizing, setFinalizing] = useState(false);
  // Ref guard closes the gap before React re-renders with disabled buttons.
  const submitLockRef = useRef(false);
  const stepLabels = [t('addSubject.stepDetails'), t('addSubject.stepReview')];

  const trimmedSubjectId = newSubjectId.trim();
  const subjectIdInvalid = trimmedSubjectId.length > 0 && !SUBJECT_ID_PATTERN.test(trimmedSubjectId);

  const handleConvert = useCallback(() => {
    if (submitLockRef.current || subjectIdInvalid) return;
    submitLockRef.current = true;
    try {
      onConvert();
    } finally {
      // Released once the parent flips conversionStep (see effect below) or after a short grace period.
      window.setTimeout(() => { submitLockRef.current = false; }, 800);
    }
  }, [onConvert, subjectIdInvalid]);

  const handleFinalize = useCallback(async (assignmentsToSend: Record<string, string>) => {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setFinalizing(true);
    try {
      await onFinalize(assignmentsToSend);
      if (onPatientLink) {
        const pid = patientId.trim() || newSubjectId.trim();
        const date = new Date().toISOString().split('T')[0];
        onPatientLink(pid, newSubjectId.trim(), date);
      }
    } catch (e) {
      console.error('Finalize import failed:', e);
    } finally {
      submitLockRef.current = false;
      setFinalizing(false);
    }
  }, [onFinalize, onPatientLink, patientId, newSubjectId]);

  // Check if typed patientId matches an existing patient
  const matchingPatient = useMemo(() => {
    if (!patientId.trim() || !existingPatientIds) return null;
    return existingPatientIds.find(pid => pid === patientId.trim()) || null;
  }, [patientId, existingPatientIds]);

  // Auto-populate assignments from inferred modalities when scans arrive
  const initializedScans = useMemo(() => {
    if (!conversionScans) return null;
    const next: Record<string, Modality> = {};
    for (const scan of conversionScans) {
      next[scan.src_path] = (scan.inferred_modality as Modality) || 'skip';
    }
    return next;
  }, [conversionScans]);

  const effectiveAssignments = useMemo(() => ({
    ...initializedScans,
    ...assignments,
  }), [initializedScans, assignments]);

  const canFinalize = useMemo(() => {
    if (!conversionScans?.length) return false;
    return conversionScans.some(s => (effectiveAssignments[s.src_path] || 'skip') !== 'skip');
  }, [conversionScans, effectiveAssignments]);

  const isConverting = conversionStep === 'converting';
  const isReview = conversionStep === 'review';
  const isError = conversionStep === 'error';

  const stepIndex = conversionStep === 'review' ? 1 : 0;

  return (
    <div>
      {/* Header */}
      <header className="addsub-header">
        <h1 className="addsub-title">{t('conversion.title')}</h1>
        <p className="addsub-subtitle">{t('addSubject.importConvertDicom')}</p>
      </header>

      {/* Step indicator */}
      <div className="addsub-steps">
        {stepLabels.map((label, i) => (
          <React.Fragment key={label}>
            <div className={`addsub-step ${i < stepIndex ? 'addsub-step--done' : i === stepIndex ? 'addsub-step--active' : ''}`}>
              <span className="addsub-step__num">
                {i < stepIndex ? <Icon icon="solar:check-circle-bold" width={14} /> : i + 1}
              </span>
              <span className="addsub-step__label">{label}</span>
            </div>
            {i < stepLabels.length - 1 && <div className={`addsub-step__line ${i < stepIndex ? 'addsub-step__line--done' : ''}`} />}
          </React.Fragment>
        ))}
      </div>

      <AnimatePresence mode="wait">
        {/* ── Step 1: Form ── */}
        {(conversionStep === 'idle' || isConverting || isError) && (
          <motion.div key="form" variants={fadeInUp} initial="initial" animate="animate" exit="exit" transition={springPresets.gentle}>
            <div className="addsub-body">
              <div className="addsub-main">
                <div className="addsub-form">
                  <div className="addsub-form-grid">
                    <div className="addsub-field">
                      <label className="addsub-label" htmlFor="addsub-subject-id">{t('conversion.subjectIdPlaceholder')}</label>
                      <Input
                        id="addsub-subject-id"
                        type="text"
                        placeholder={t('addSubject.exampleSubjectId')}
                        value={newSubjectId}
                        onChange={e => setNewSubjectId(e.target.value)}
                        disabled={isConverting}
                        maxLength={128}
                        error={subjectIdInvalid}
                        aria-invalid={subjectIdInvalid}
                        aria-describedby="addsub-subject-id-help"
                      />
                      {subjectIdInvalid ? (
                        <div className="addsub-help addsub-help--error" id="addsub-subject-id-help" role="alert">{t('addSubject.subjectIdInvalid')}</div>
                      ) : (
                        <div className="addsub-help" id="addsub-subject-id-help">{t('addSubject.subjectIdHelp', { defaultValue: 'Unique identifier, used as folder name.' })}</div>
                      )}
                    </div>

                    <div className="addsub-field">
                      <label className="addsub-label" htmlFor="addsub-patient-id">{t('addSubject.patientId', { defaultValue: 'Patient ID' })}</label>
                      <Input
                        id="addsub-patient-id"
                        type="text"
                        placeholder={t('addSubject.patientIdPlaceholder', { defaultValue: 'e.g. PAT-001 (defaults to Subject ID)' })}
                        value={patientId}
                        onChange={e => setPatientId(e.target.value)}
                        disabled={isConverting}
                      />
                      <div className="addsub-help">{t('addSubject.patientIdHelp', { defaultValue: 'Group sessions for the same patient. Leave empty to use subject ID.' })}</div>
                      {matchingPatient && (
                        <div className="addsub-info-banner">
                          <Icon icon="solar:info-circle-linear" width={14} />
                          {t('addSubject.existingPatient', { defaultValue: 'Patient {{id}} exists. This subject will be added as a new session.', id: matchingPatient })}
                        </div>
                      )}
                    </div>

                    <div className="addsub-field addsub-field--full">
                      <label className="addsub-label" htmlFor="addsub-dicom-path">{t('conversion.dicomPathPlaceholder')}</label>
                      <div className="addsub-folder-row">
                        <Input
                          id="addsub-dicom-path"
                          type="text"
                          placeholder={t('addSubject.pathToDicomFolder')}
                          value={dicomPath}
                          onChange={e => setDicomPath(e.target.value)}
                          disabled={isConverting}
                          readOnly
                          title={dicomPath}
                          className="addsub-path-input"
                        />
                        <Button
                          variant="secondary"
                          size="md"
                          onClick={async () => {
                            if ((window as any).electron?.selectFolder) {
                              const p = await (window as any).electron.selectFolder();
                              if (p) setDicomPath(p);
                            }
                          }}
                          disabled={isConverting}
                        >
                          <Icon icon="solar:folder-open-bold-duotone" width={16} />
                          {t('addSubject.browse', { defaultValue: 'Browse' })}
                        </Button>
                      </div>
                      <div className="addsub-help">{t('addSubject.dicomHelp', { defaultValue: 'Folder containing all series. Conversion is non-destructive.' })}</div>
                    </div>
                  </div>

                  <div className="addsub-form-footer">
                    <Button
                      variant="primary"
                      size="lg"
                      loading={isConverting}
                      onClick={handleConvert}
                      disabled={!trimmedSubjectId || !dicomPath.trim() || isConverting || subjectIdInvalid}
                    >
                      <Icon icon="solar:import-bold-duotone" width={18} />
                      <span>{isConverting ? t('addSubject.scanningDicom', { defaultValue: 'Scanning series…' }) : t('conversion.loadButton')}</span>
                    </Button>
                    {isConverting && (
                      <span className="addsub-footer-note">{t('addSubject.logsInPanel', { defaultValue: 'Logs streaming in the status panel.' })}</span>
                    )}
                  </div>
                </div>

                {isError && (
                  <div className="addsub-error">
                    <Icon icon="solar:danger-triangle-bold-duotone" width={16} />
                    <span className="addsub-error__text">{t('addSubject.conversionFailed')}</span>
                    <Button variant="secondary" size="sm" onClick={handleConvert} disabled={!trimmedSubjectId || !dicomPath.trim() || subjectIdInvalid}>
                      {t('common.retry')}
                    </Button>
                  </div>
                )}
              </div>

              <aside className="addsub-rail">
                <div>
                  <div className="addsub-eyebrow addsub-eyebrow--muted">{t('addSubject.afterConversion', { defaultValue: 'After conversion' })}</div>
                  <p className="addsub-after">{t('addSubject.afterConversionNote', { defaultValue: 'Meridian will show all detected scans for you to label before organizing into the BIDS structure.' })}</p>
                </div>
              </aside>
            </div>
          </motion.div>
        )}

        {/* ── Step 2: Review scans ── */}
        {isReview && conversionScans && (
          <motion.div key="review" variants={fadeInUp} initial="initial" animate="animate" exit="exit" transition={springPresets.gentle}>
            <div className="addsub-review">
              <div className="addsub-review__header">
                <div>
                  <span className="addsub-eyebrow">{t('addSubject.reviewScans', { defaultValue: 'Assign modalities' })}</span>
                  <p className="addsub-review__hint">{t('addSubject.reviewHint', { defaultValue: 'Inferred from series descriptions. Adjust if needed, then confirm to organize into BIDS.' })}</p>
                </div>
                <div className="addsub-review__actions">
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={!canFinalize || finalizing}
                    loading={finalizing}
                    onClick={() => void handleFinalize(effectiveAssignments)}
                  >
                    <Icon icon="solar:check-circle-bold-duotone" width={18} />
                    <span>{t('addSubject.confirmImport', { defaultValue: 'Confirm import' })}</span>
                  </Button>
                </div>
              </div>

              <div className="scan-grid">
                {conversionScans.map((scan, i) => (
                  <motion.div
                    key={scan.src_path}
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: i * 0.04, duration: 0.22, ease: [0, 0, 0.2, 1] }}
                  >
                    <ScanCard
                      scan={scan}
                      selected={(effectiveAssignments[scan.src_path] as Modality) || 'skip'}
                      onSelect={m => setAssignments(prev => ({ ...prev, [scan.src_path]: m }))}
                    />
                  </motion.div>
                ))}
              </div>

              {conversionScans.length === 0 && (
                <div className="addsub-empty">
                  <Icon icon="solar:folder-error-bold-duotone" width={28} />
                  <span>{t('addSubject.noScansFound', { defaultValue: 'No usable scans detected. Check the logs in the status panel.' })}</span>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default AddSubject;
