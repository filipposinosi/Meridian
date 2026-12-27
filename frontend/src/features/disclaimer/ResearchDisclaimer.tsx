import React, { useId, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { useSettings } from '../../contexts/SettingsContext';
import { Modal, Button } from '../../components/ui';
import { version as APP_VERSION } from '../../../package.json';
import './ResearchDisclaimer.css';

/** Bump to ask everyone again (e.g. when the wording changes materially). */
export const DISCLAIMER_VERSION = 1;

export function disclaimerAccepted(record: unknown): boolean {
  const r = record as { version?: unknown; acceptedAt?: unknown } | null | undefined;
  return !!r && typeof r.acceptedAt === 'string' && typeof r.version === 'number' && r.version >= DISCLAIMER_VERSION;
}

/**
 * First-launch acknowledgement: Meridian is research software, not a medical device.
 * Not dismissible: the only ways out are accepting (recorded in settings with a timestamp) or quitting.
 */
const ResearchDisclaimer: React.FC<{ open: boolean }> = ({ open }) => {
  const { t } = useTranslation();
  const { updateSetting } = useSettings();
  const checkId = useId();
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const accept = async () => {
    setSaving(true);
    setFailed(false);
    try {
      await updateSetting('general', 'researchDisclaimer', {
        version: DISCLAIMER_VERSION,
        acceptedAt: new Date().toISOString(),
        appVersion: APP_VERSION,
      });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={open}
      onClose={() => { /* acknowledgement required: Esc and backdrop do nothing */ }}
      title={t('disclaimer.title')}
      showCloseButton={false}
      size="md"
      footer={
        <div className="rd-footer">
          <Button variant="ghost" size="sm" onClick={() => window.close()}>{t('disclaimer.quit')}</Button>
          <span className="rd-footer__spacer" />
          <Button variant="primary" size="sm" disabled={!checked || saving} loading={saving} onClick={accept}>
            {t('disclaimer.accept')}
          </Button>
        </div>
      }
    >
      <div className="rd">
        <div className="rd-lead">
          <Icon icon="solar:shield-warning-bold-duotone" width={28} className="rd-lead__icon" />
          <p>{t('disclaimer.lead')}</p>
        </div>
        <ul className="rd-points">
          <li>{t('disclaimer.pointDevice')}</li>
          <li>{t('disclaimer.pointSoleTool')}</li>
          <li>{t('disclaimer.pointVerify')}</li>
          <li>{t('disclaimer.pointWarranty')}</li>
        </ul>
        <label className="rd-ack" htmlFor={checkId}>
          <input id={checkId} type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>{t('disclaimer.acknowledge')}</span>
        </label>
        {failed && <p className="rd-err" role="alert">{t('disclaimer.saveError')}</p>}
      </div>
    </Modal>
  );
};

export default ResearchDisclaimer;
