import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useTranslation } from '../locales/useTranslation';
import { springPresets, fadeInUp } from '../config/motion-variants';
import { Button, Card, Modal, EmptyState, ErrorState, SubjectSkeleton, FormField, Input, PageHeader } from './ui';
import { Combobox } from './ui';
import type { ComboOption } from './ui';
import { API_BASE as API, getApiErrorMessage } from '../lib/apiBase';
import { NotificationContext } from './Notifications';
import './PatientTimeline.css';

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

interface PatientTimelineProps {
  onSelectPatient: (patientId: string) => void;
}

const PatientTimeline: React.FC<PatientTimelineProps> = ({ onSelectPatient }) => {
  const { t } = useTranslation();
  const notifications = React.useContext(NotificationContext);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Create modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newPatientId, setNewPatientId] = useState('');
  const [subjectOptions, setSubjectOptions] = useState<ComboOption[]>([]);
  const [selectedSubjects, setSelectedSubjects] = useState<{ subject_id: string; date: string; label: string }[]>([]);
  const [creating, setCreating] = useState(false);

  // Delete modal state
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fetchPatients = async () => {
    setLoading(true);
    try {
      const resp = await axios.get(`${API}/patients`);
      setPatients(resp.data.patients || resp.data || []);
      setError('');
    } catch {
      setError(t('longitudinal.fetchError', { defaultValue: 'Failed to load patients' }));
    } finally {
      setLoading(false);
    }
  };

  const fetchSubjects = async () => {
    try {
      const resp = await axios.get(`${API}/subjects`);
      const subs = resp.data.subjects || [];
      setSubjectOptions(subs.map((s: any) => ({ value: s.id, label: s.id })));
    } catch {
      setSubjectOptions([]);
    }
  };

  useEffect(() => { fetchPatients(); }, []);

  const openCreateModal = () => {
    setNewPatientId('');
    setSelectedSubjects([]);
    fetchSubjects();
    setShowCreate(true);
  };

  const handleAddSubject = (subjectId: string) => {
    if (selectedSubjects.find(s => s.subject_id === subjectId)) return;
    setSelectedSubjects(prev => [...prev, { subject_id: subjectId, date: '', label: '' }]);
  };

  const handleRemoveSubject = (subjectId: string) => {
    setSelectedSubjects(prev => prev.filter(s => s.subject_id !== subjectId));
  };

  const updateSubjectField = (subjectId: string, field: 'date' | 'label', value: string) => {
    setSelectedSubjects(prev => prev.map(s =>
      s.subject_id === subjectId ? { ...s, [field]: value } : s
    ));
  };

  const handleCreate = async () => {
    if (!newPatientId.trim() || selectedSubjects.length === 0) return;
    setCreating(true);
    try {
      await axios.post(`${API}/patients`, {
        patient_id: newPatientId.trim(),
        timepoints: selectedSubjects.map(s => ({
          subject_id: s.subject_id,
          date: s.date || new Date().toISOString().split('T')[0],
          label: s.label || s.subject_id,
        })),
      });
      setShowCreate(false);
      await fetchPatients();
    } catch (e) {
      notifications?.addNotification(`${t('longitudinal.createFailed')} ${getApiErrorMessage(e)}`, 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await axios.delete(`${API}/patients/${encodeURIComponent(deleteTarget)}`);
      setDeleteTarget(null);
      await fetchPatients();
    } catch (e) {
      notifications?.addNotification(`${t('longitudinal.deleteFailed')} ${getApiErrorMessage(e)}`, 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="lat-patient-timeline">
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={springPresets.gentle}
      >
        <PageHeader
          title={t('longitudinal.patients', { defaultValue: 'Patients' })}
          subtitle={t('longitudinal.patientsDescription', { defaultValue: 'Track subjects across multiple sessions for longitudinal analysis' })}
          actions={
            <Button variant="primary" size="sm" onClick={openCreateModal}>
              <Icon icon="solar:add-circle-linear" width={16} />
              {t('longitudinal.createPatient', { defaultValue: 'Create Patient' })}
            </Button>
          }
        />
      </motion.div>

      {error && patients.length > 0 && (
        <div className="lat-patient-error">{error}</div>
      )}

      {loading && patients.length === 0 ? (
        <SubjectSkeleton variant="cards" label={t('common.loading', { defaultValue: 'Loading...' })} />
      ) : error && patients.length === 0 ? (
        <ErrorState
          title={t('common.loadFailedTitle')}
          message={error}
          action={<Button variant="secondary" size="sm" onClick={fetchPatients}>{t('common.retryAction')}</Button>}
        />
      ) : patients.length === 0 ? (
        <EmptyState
          icon="solar:users-group-rounded-bold-duotone"
          title={t('longitudinal.noPatients', { defaultValue: 'No patients yet' })}
          description={t('longitudinal.noPatientsDescription', { defaultValue: 'Create a patient to begin tracking subjects across sessions.' })}
          action={
            <Button variant="secondary" size="sm" onClick={openCreateModal}>
              {t('longitudinal.createPatient', { defaultValue: 'Create Patient' })}
            </Button>
          }
        />
      ) : (
        <div className="lat-patient-grid">
          {patients.map((patient, idx) => (
            <motion.div
              key={patient.id || patient.patient_id}
              variants={fadeInUp}
              initial="initial"
              animate="animate"
              transition={{ ...springPresets.gentle, delay: idx * 0.04 }}
            >
              <Card variant="elevated" onClick={() => onSelectPatient(patient.id || patient.patient_id)}>
                <div className="lat-patient-card__header">
                  <div>
                    <button
                      type="button"
                      className="lat-patient-card__name"
                      onClick={(e) => { e.stopPropagation(); onSelectPatient(patient.id || patient.patient_id); }}
                    >
                      <Icon icon="solar:user-rounded-linear" width={14} />
                      {patient.patient_id}
                    </button>
                    <div className="lat-patient-card__sessions">
                      <Icon icon="solar:clock-circle-linear" width={12} />
                      {patient.timepoints?.length || 0} {t('longitudinal.sessions', { defaultValue: 'sessions' })}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={(e) => { e.stopPropagation(); setDeleteTarget(patient.id || patient.patient_id); }}
                    aria-label={t('common.delete', { defaultValue: 'Delete' })}
                  >
                    <Icon icon="solar:trash-bin-minimalistic-linear" width={14} />
                  </Button>
                </div>
              </Card>
            </motion.div>
          ))}
        </div>
      )}

      {/* Create Patient Modal */}
      <Modal
        isOpen={showCreate}
        onClose={() => setShowCreate(false)}
        title={t('longitudinal.createPatient', { defaultValue: 'Create Patient' })}
        size="md"
        footer={
          <div className="lat-modal-footer">
            <Button variant="ghost" size="sm" onClick={() => setShowCreate(false)}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleCreate}
              loading={creating}
              disabled={!newPatientId.trim() || selectedSubjects.length === 0}
            >
              {t('common.create', { defaultValue: 'Create' })}
            </Button>
          </div>
        }
      >
        <div className="lat-create-form">
          <FormField label={t('longitudinal.patientId', { defaultValue: 'Patient ID' })}>
            <Input
              value={newPatientId}
              onChange={e => setNewPatientId(e.target.value)}
              placeholder={t('longitudinal.patientIdPlaceholder', { defaultValue: 'e.g. PAT-001' })}
            />
          </FormField>

          <FormField label={t('longitudinal.addSubjects', { defaultValue: 'Add Subjects as Sessions' })}>
            <Combobox
              options={subjectOptions.filter(o => !selectedSubjects.find(s => s.subject_id === o.value))}
              onSelect={handleAddSubject}
              placeholder={t('longitudinal.searchSubjects', { defaultValue: 'Search subjects...' })}
              icon="solar:magnifer-linear"
            />
          </FormField>

          {selectedSubjects.length > 0 && (
            <div className="lat-subject-list">
              {selectedSubjects.map(sub => (
                <Card key={sub.subject_id} variant="outlined" padding="sm">
                  <div className="lat-subject-entry__header">
                    <span className="lat-subject-entry__name">
                      <Icon icon="solar:user-rounded-linear" width={13} />
                      {sub.subject_id}
                    </span>
                    <Button variant="ghost" size="sm" onClick={() => handleRemoveSubject(sub.subject_id)}>
                      <Icon icon="solar:close-circle-linear" width={14} />
                    </Button>
                  </div>
                  <div className="lat-subject-entry__fields">
                    <FormField label={t('longitudinal.date', { defaultValue: 'Date' })}>
                      <Input
                        type="date"
                        value={sub.date}
                        onChange={e => updateSubjectField(sub.subject_id, 'date', e.target.value)}
                      />
                    </FormField>
                    <FormField label={t('longitudinal.label', { defaultValue: 'Label' })}>
                      <Input
                        value={sub.label}
                        onChange={e => updateSubjectField(sub.subject_id, 'label', e.target.value)}
                        placeholder={t('longitudinal.labelPlaceholder', { defaultValue: 'e.g. Baseline' })}
                      />
                    </FormField>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        title={t('longitudinal.deletePatient', { defaultValue: 'Delete Patient' })}
        size="sm"
        footer={
          <div className="lat-modal-footer">
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button variant="danger" size="sm" onClick={handleDelete} loading={deleting}>
              {t('common.delete', { defaultValue: 'Delete' })}
            </Button>
          </div>
        }
      >
        <p>{t('longitudinal.deleteConfirmation', { defaultValue: 'Are you sure you want to delete this patient? This action cannot be undone.' })}</p>
      </Modal>
    </div>
  );
};

export default PatientTimeline;
