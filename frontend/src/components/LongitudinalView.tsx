import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useTranslation } from '../locales/useTranslation';
import { springPresets, fadeInUp } from '../config/motion-variants';
import { Button, Card, Badge, Modal, LoadingState, ErrorState, PageHeader, SectionHeader, Panel, FormField, Input } from './ui';
import { Combobox } from './ui';
import type { ComboOption } from './ui';
import { API_BASE as API } from '../lib/apiBase';
import './LongitudinalView.css';
import { formatNumber } from '../lib/format';

interface Timepoint {
  subject_id: string;
  date: string;
  label: string;
}

interface Patient {
  id: string;
  patient_id: string;
  timepoints: Timepoint[];
  created_at?: string;
}

interface VolumeChange {
  label_id: number;
  name: string;
  first_volume_mm3: number;
  last_volume_mm3: number;
  absolute_change_mm3: number;
  /** null: no baseline volume to compare with. */
  percent_change: number | null;
}

interface ConnectivitySummary {
  increased: number;
  decreased: number;
  mean_delta: number;
  atlas?: string;
}

interface LongitudinalSummary {
  volume_changes: VolumeChange[];
  connectivity: ConnectivitySummary;
}

interface LongitudinalViewProps {
  patientId: string;
  onBack: () => void;
  onViewSubject: (subjectId: string) => void;
}

const formatPercentChange = (v: number | null): string =>
  v === null ? '–' : `${v > 0 ? '+' : ''}${formatNumber(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;

type TabId = 'summary' | 'volumes' | 'connectivity';

const LongitudinalView: React.FC<LongitudinalViewProps> = ({ patientId, onBack, onViewSubject }) => {
  const { t } = useTranslation();
  const [patient, setPatient] = useState<Patient | null>(null);
  const [summary, setSummary] = useState<LongitudinalSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<TabId>('summary');

  // Add timepoint modal state
  const [showAddTimepoint, setShowAddTimepoint] = useState(false);
  const [subjectOptions, setSubjectOptions] = useState<ComboOption[]>([]);
  const [newTpSubject, setNewTpSubject] = useState('');
  const [newTpDate, setNewTpDate] = useState('');
  const [newTpLabel, setNewTpLabel] = useState('');
  const [addingTimepoint, setAddingTimepoint] = useState(false);
  const [removingSubject, setRemovingSubject] = useState<string | null>(null);

  const fetchSubjects = async () => {
    try {
      const resp = await axios.get(`${API}/subjects`);
      const subs = resp.data.subjects || [];
      setSubjectOptions(subs.map((s: any) => ({ value: s.id, label: s.id })));
    } catch {
      setSubjectOptions([]);
    }
  };

  const openAddTimepointModal = () => {
    setNewTpSubject('');
    setNewTpDate('');
    setNewTpLabel('');
    fetchSubjects();
    setShowAddTimepoint(true);
  };

  const handleAddTimepoint = async () => {
    if (!newTpSubject) return;
    setAddingTimepoint(true);
    try {
      await axios.post(`${API}/patients/${encodeURIComponent(patientId)}/timepoints`, {
        action: 'add',
        timepoint: {
          subject_id: newTpSubject,
          date: newTpDate || new Date().toISOString().split('T')[0],
          label: newTpLabel || newTpSubject,
        },
      });
      setShowAddTimepoint(false);
      await fetchData();
    } catch {
      // error handled silently
    } finally {
      setAddingTimepoint(false);
    }
  };

  const handleRemoveTimepoint = async (subjectId: string) => {
    setRemovingSubject(subjectId);
    try {
      await axios.post(`${API}/patients/${encodeURIComponent(patientId)}/timepoints`, {
        action: 'remove',
        subject_id: subjectId,
      });
      await fetchData();
    } catch {
      // error handled silently
    } finally {
      setRemovingSubject(null);
    }
  };

  const fetchData = async (isStale: () => boolean = () => false) => {
    setLoading(true);
    setError('');
    try {
      const [patientResp, summaryResp] = await Promise.all([
        axios.get(`${API}/patients/${encodeURIComponent(patientId)}`),
        axios.get(`${API}/patients/${encodeURIComponent(patientId)}/longitudinal/summary`),
      ]);
      if (isStale()) return;
      setPatient(patientResp.data);
      setSummary(summaryResp.data);
    } catch {
      if (isStale()) return;
      setError(t('longitudinal.loadError', { defaultValue: 'Failed to load patient data' }));
    } finally {
      if (!isStale()) setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    fetchData(() => cancelled);
    return () => { cancelled = true; };
  }, [patientId]);

  if (loading) {
    return <LoadingState message={t('common.loading', { defaultValue: 'Loading...' })} />;
  }

  if (error || !patient) {
    return (
      <ErrorState
        title={t('common.error', { defaultValue: 'Error' })}
        message={error || t('longitudinal.patientNotFound', { defaultValue: 'Patient not found' })}
        action={<Button variant="secondary" size="sm" onClick={onBack}>{t('common.goBack', { defaultValue: 'Go Back' })}</Button>}
      />
    );
  }

  const timepoints = patient.timepoints || [];
  const topVolumeChanges = [...(summary?.volume_changes || [])]
    .sort((a, b) => Math.abs(b.percent_change ?? 0) - Math.abs(a.percent_change ?? 0))
    .slice(0, 5);

  const connectivity = summary?.connectivity || { increased: 0, decreased: 0, mean_delta: 0 };

  return (
    <div className="lat-longitudinal-view">
      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={springPresets.gentle}
      >
        <PageHeader
          title={patient.patient_id}
          subtitle={`${timepoints.length} ${t('longitudinal.sessions', { defaultValue: 'sessions' })}`}
          actions={
            <Button variant="ghost" size="sm" onClick={onBack}>
              <Icon icon="solar:arrow-left-linear" width={16} className="lat-back-icon" />
              {t('common.back', { defaultValue: 'Back' })}
            </Button>
          }
        />
      </motion.div>

      {/* Timeline strip */}
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ ...springPresets.gentle, delay: 0.05 }}
      >
        <Panel
          title={t('longitudinal.timeline', { defaultValue: 'Timeline' })}
          actions={
            <Button variant="secondary" size="sm" onClick={openAddTimepointModal}>
              <Icon icon="solar:add-circle-linear" width={14} className="lat-add-icon" />
              {t('longitudinal.addSession', { defaultValue: 'Add Session' })}
            </Button>
          }
          style={{ marginBottom: '1.5rem' }}
        >
          <div className="lat-timeline">
            {timepoints.map((tp, idx) => (
              <React.Fragment key={tp.subject_id}>
                {idx > 0 && (
                  <div className="lat-timeline-connector" />
                )}
                <div className="lat-timeline-node-wrapper">
                  <button
                    onClick={() => onViewSubject(tp.subject_id)}
                    className="lat-timeline-node"
                  >
                    <div className="lat-timeline-dot" />
                    <span className="lat-timeline-label">{tp.label || tp.subject_id}</span>
                    {tp.date && <span className="lat-timeline-date">{tp.date}</span>}
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); handleRemoveTimepoint(tp.subject_id); }}
                    disabled={removingSubject === tp.subject_id}
                    className="lat-timeline-remove"
                    aria-label={t('longitudinal.removeSession', { defaultValue: 'Remove session' })}
                    title={t('longitudinal.removeSession', { defaultValue: 'Remove session' })}
                  >
                    <Icon icon="solar:close-circle-linear" width={12} />
                  </button>
                </div>
              </React.Fragment>
            ))}
          </div>
        </Panel>
      </motion.div>

      {/* Tabs */}
      <div className="lat-tabs" role="tablist">
        {(['summary', 'volumes', 'connectivity'] as TabId[]).map(id => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={`lat-tab ${tab === id ? 'is-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {id === 'summary' && t('longitudinal.summary', { defaultValue: 'Summary' })}
            {id === 'volumes' && t('longitudinal.volumes', { defaultValue: 'Volumes' })}
            {id === 'connectivity' && t('longitudinal.connectivity', { defaultValue: 'Connectivity' })}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {tab === 'summary' && (
        <motion.div
          key="summary"
          variants={fadeInUp}
          initial="initial"
          animate="animate"
          className="lat-summary-grid"
        >
          {/* Volume changes card */}
          <Card variant="elevated">
            <SectionHeader
              title={t('longitudinal.volumeChanges', { defaultValue: 'Volume Changes' })}
              caption={t('longitudinal.topStructures', { defaultValue: 'Top 5 biggest changes' })}
            />
            {topVolumeChanges.length === 0 ? (
              <div className="lat-empty-data">
                {t('longitudinal.noVolumeData', { defaultValue: 'No volume data available' })}
              </div>
            ) : (
              <div className="lat-summary-change-list">
                {topVolumeChanges.map(vc => (
                  <div key={vc.label_id} className="lat-summary-change-row">
                    <span className="lat-summary-change-name">{vc.name}</span>
                    <Badge variant={(vc.percent_change ?? 0) > 0 ? 'success' : (vc.percent_change ?? 0) < 0 ? 'danger' : 'default'} size="sm">
                      {formatPercentChange(vc.percent_change)}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* Connectivity summary card */}
          <Card variant="elevated">
            <SectionHeader
              title={t('longitudinal.connectivitySummary', { defaultValue: 'Connectivity Summary' })}
              caption={t('longitudinal.connectionChanges', { defaultValue: 'Changed connections across sessions' })}
            />
            <div className="lat-summary-conn-list">
              <div className="lat-summary-conn-row">
                <span className="lat-summary-conn-label">
                  <Icon icon="solar:arrow-up-linear" width={12} className="lat-icon-inline" style={{ color: 'var(--success)' }} />
                  {t('longitudinal.increased', { defaultValue: 'Increased' })}
                </span>
                <span className="lat-summary-conn-value">{connectivity.increased}</span>
              </div>
              <div className="lat-summary-conn-row">
                <span className="lat-summary-conn-label">
                  <Icon icon="solar:arrow-down-linear" width={12} className="lat-icon-inline" style={{ color: 'var(--danger)' }} />
                  {t('longitudinal.decreased', { defaultValue: 'Decreased' })}
                </span>
                <span className="lat-summary-conn-value">{connectivity.decreased}</span>
              </div>
            </div>
          </Card>
        </motion.div>
      )}

      {tab === 'volumes' && (
        <motion.div
          key="volumes"
          variants={fadeInUp}
          initial="initial"
          animate="animate"
        >
          <Card variant="elevated">
            {(summary?.volume_changes || []).length === 0 ? (
              <div className="lat-empty-data">
                {t('longitudinal.noVolumeData', { defaultValue: 'No volume data available' })}
              </div>
            ) : (
              <div className="lat-volume-table-wrap">
                <table className="lat-volume-table">
                  <thead>
                    <tr>
                      <th>
                        {t('longitudinal.structure', { defaultValue: 'Structure' })}
                      </th>
                      <th className="lat-num">
                        {t('longitudinal.baseline', { defaultValue: 'Baseline' })}
                      </th>
                      <th className="lat-num">
                        {t('longitudinal.latest', { defaultValue: 'Latest' })}
                      </th>
                      <th className="lat-num">
                        {t('longitudinal.delta', { defaultValue: 'Delta' })}
                      </th>
                      <th className="lat-num">
                        {t('longitudinal.change', { defaultValue: '% Change' })}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {(summary?.volume_changes || []).map(vc => (
                      <tr key={vc.label_id}>
                        <td>{vc.name}</td>
                        <td className="lat-num">
                          {formatNumber(vc.first_volume_mm3, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                        </td>
                        <td className="lat-num">
                          {formatNumber(vc.last_volume_mm3, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                        </td>
                        <td className="lat-num">
                          {vc.absolute_change_mm3 > 0 ? '+' : ''}{formatNumber(vc.absolute_change_mm3, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                        </td>
                        <td className="lat-num-badge">
                          <Badge variant={(vc.percent_change ?? 0) > 0 ? 'success' : (vc.percent_change ?? 0) < 0 ? 'danger' : 'default'} size="sm">
                            {formatPercentChange(vc.percent_change)}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </motion.div>
      )}

      {tab === 'connectivity' && (
        <motion.div
          key="connectivity"
          variants={fadeInUp}
          initial="initial"
          animate="animate"
          className="lat-connectivity-grid"
        >
          <Card variant="tonal" tone="tonal-mint">
            <div className="lat-connectivity-stat">
              <div className="lat-connectivity-stat__value">{connectivity.increased}</div>
              <div className="lat-connectivity-stat__label">
                <Icon icon="solar:arrow-up-linear" width={12} className="lat-icon-inline-sm" />
                {t('longitudinal.increased', { defaultValue: 'Increased' })}
              </div>
            </div>
          </Card>

          <Card variant="tonal" tone="tonal-peach">
            <div className="lat-connectivity-stat">
              <div className="lat-connectivity-stat__value">{connectivity.decreased}</div>
              <div className="lat-connectivity-stat__label">
                <Icon icon="solar:arrow-down-linear" width={12} className="lat-icon-inline-sm" />
                {t('longitudinal.decreased', { defaultValue: 'Decreased' })}
              </div>
            </div>
          </Card>

          <Card variant="tonal" tone="tonal-lavender">
            <div className="lat-connectivity-stat">
              <div className="lat-connectivity-stat__value">
                {connectivity.mean_delta > 0 ? '+' : ''}{formatNumber(connectivity.mean_delta, { minimumFractionDigits: 3, maximumFractionDigits: 3 })}
              </div>
              <div className="lat-connectivity-stat__label">
                {t('longitudinal.meanDelta', { defaultValue: 'Mean Delta' })}
              </div>
            </div>
          </Card>

          {connectivity.atlas && (
            <div className="lat-connectivity-atlas-note">
              <Icon icon="solar:info-circle-linear" width={12} style={{ verticalAlign: 'text-bottom' }} />
              {t('longitudinal.atlas', { defaultValue: 'Atlas' })}: {connectivity.atlas}
            </div>
          )}
        </motion.div>
      )}

      {/* Add Timepoint Modal */}
      <Modal
        isOpen={showAddTimepoint}
        onClose={() => setShowAddTimepoint(false)}
        title={t('longitudinal.addSession', { defaultValue: 'Add Session' })}
        size="sm"
        footer={
          <div className="lat-modal-footer">
            <Button variant="ghost" size="sm" onClick={() => setShowAddTimepoint(false)}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleAddTimepoint}
              loading={addingTimepoint}
              disabled={!newTpSubject}
            >
              {t('common.add', { defaultValue: 'Add' })}
            </Button>
          </div>
        }
      >
        <div className="lat-add-session-form">
          <FormField label={t('longitudinal.subject', { defaultValue: 'Subject' })}>
            <Combobox
              options={subjectOptions.filter(o => !timepoints.find(tp => tp.subject_id === o.value))}
              onSelect={(value) => setNewTpSubject(value)}
              placeholder={t('longitudinal.searchSubjects', { defaultValue: 'Search subjects...' })}
              icon="solar:magnifer-linear"
            />
            {newTpSubject && (
              <div className="lat-add-session-selected">
                <Icon icon="solar:check-circle-bold" width={13} style={{ color: 'var(--success)' }} />
                {newTpSubject}
              </div>
            )}
          </FormField>
          <FormField label={t('longitudinal.date', { defaultValue: 'Date' })}>
            <Input
              type="date"
              value={newTpDate}
              onChange={e => setNewTpDate(e.target.value)}
            />
          </FormField>
          <FormField label={t('longitudinal.label', { defaultValue: 'Label' })}>
            <Input
              value={newTpLabel}
              onChange={e => setNewTpLabel(e.target.value)}
              placeholder={t('longitudinal.sessionLabelPlaceholder', { defaultValue: 'e.g. Follow-up 1' })}
            />
          </FormField>
        </div>
      </Modal>
    </div>
  );
};

export default LongitudinalView;
