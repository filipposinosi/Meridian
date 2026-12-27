import type { Subject } from '../types';

export function getSubjectStatus(
  subject: Subject,
  t: (key: string) => string
): { label: string; color: 'green' | 'orange' | 'red' } {
  const mod = subject.modules || {};
  const prep = mod['preprocessing'];
  const rec = mod['reconstruction'];
  const parc = mod['parcellations'];

  const isProcessed = subject.has_preprocessed;
  let label = isProcessed ? t('subjectList.processed') : t('dashboard.pending');
  let color: 'green' | 'orange' | 'red' = isProcessed ? 'green' : 'orange';

  if (prep && prep.status === 'missing_inputs') {
    label = t('subjectList.missingNative');
    color = 'red';
  } else if (prep && prep.status === 'pending') {
    label = t('dashboard.pending');
  } else if (rec && rec.status === 'pending') {
    label = t('dashboard.pending');
  } else if (parc && parc.status === 'completed') {
    label = t('subjectList.processed');
  }

  return { label, color };
}
