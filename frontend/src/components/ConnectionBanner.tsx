import React from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import { useRuns } from './RunContext';
import { useSettings } from '../contexts/SettingsContext';
import './ConnectionBanner.css';

/**
 * Persistent, non-modal status strip shown above the app shell while the
 * backend is unreachable or the settings failed to load.
 */
const ConnectionBanner: React.FC = () => {
  const { t } = useTranslation();
  const { backendOnline, retryBackendNow } = useRuns();
  const { loadError, reloadSettings } = useSettings();

  if (backendOnline && !loadError) return null;

  const offline = !backendOnline;
  return (
    <div className="connection-banner" role={offline ? 'alert' : 'status'}>
      <Icon icon="solar:danger-triangle-bold-duotone" width={16} aria-hidden="true" />
      <span className="connection-banner__text">
        {offline ? t('backend.unreachable') : t('backend.settingsLoadFailed')}
      </span>
      <button
        type="button"
        className="connection-banner__action"
        onClick={() => (offline ? retryBackendNow() : void reloadSettings())}
      >
        {offline ? t('backend.retryNow') : t('backend.retry')}
      </button>
    </div>
  );
};

export default ConnectionBanner;
