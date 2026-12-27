import React from 'react';
import axios from 'axios';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import { Popover } from './ui';
import { API_BASE as API, getApiErrorMessage } from '../lib/apiBase';
import { formatNumber } from '../lib/format';

interface SubjectUsage {
  subject_id: string;
  cache_bytes: number;
  tmp_bytes: number;
}

interface StorageUsage {
  subjects: SubjectUsage[];
  total_cache_bytes: number;
  total_tmp_bytes: number;
}

type PurgeTarget = 'cache' | 'tmp';

const formatBytes = (bytes: number): string => {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / Math.pow(1024, i);
  return `${formatNumber(v, { maximumFractionDigits: v >= 100 || i === 0 ? 0 : 1 })} ${units[i]}`;
};

export const StorageUsageButton: React.FC = () => {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [usage, setUsage] = React.useState<StorageUsage | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = React.useState<PurgeTarget | null>(null);
  const [purging, setPurging] = React.useState(false);
  const btnRef = React.useRef<HTMLButtonElement | null>(null);
  const openRef = React.useRef(false);
  const purgeLockRef = React.useRef(false);
  const fetchSeqRef = React.useRef(0);
  const openTimer = React.useRef<number | undefined>(undefined);
  const closeTimer = React.useRef<number | undefined>(undefined);

  const clearTimers = () => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  };

  const fetchUsage = async () => {
    // Latest request wins so a slow earlier response cannot overwrite fresher data.
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await axios.get<StorageUsage>(`${API}/storage/usage`);
      if (seq === fetchSeqRef.current) setUsage(res.data);
    } catch (e) {
      console.error('Failed to load storage usage:', e);
      if (seq === fetchSeqRef.current) setError(`${t('storage.loadError')}: ${getApiErrorMessage(e)}`);
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false);
    }
  };

  const openNow = () => {
    if (!openRef.current) {
      openRef.current = true;
      setOpen(true);
      fetchUsage();
    }
  };

  const closeNow = () => {
    clearTimers();
    openRef.current = false;
    setOpen(false);
    setConfirmTarget(null);
  };

  const handleMouseEnter = () => {
    clearTimers();
    openTimer.current = window.setTimeout(openNow, 200);
  };

  // Grace period so moving the pointer across the popover gap doesn't close it
  const handleMouseLeave = () => {
    window.clearTimeout(openTimer.current);
    closeTimer.current = window.setTimeout(() => {
      openRef.current = false;
      setOpen(false);
      setConfirmTarget(null);
    }, 250);
  };

  const purge = async (target: PurgeTarget) => {
    if (purgeLockRef.current) return;
    purgeLockRef.current = true;
    setPurging(true);
    setError(null);
    try {
      await axios.post(`${API}/storage/purge`, { targets: [target] });
      await fetchUsage();
    } catch (e) {
      console.error('Storage purge failed:', e);
      setError(`${t('storage.purgeError')}: ${getApiErrorMessage(e)}`);
    } finally {
      purgeLockRef.current = false;
      setPurging(false);
      setConfirmTarget(null);
    }
  };

  const hasData = !!usage && (usage.total_cache_bytes > 0 || usage.total_tmp_bytes > 0);

  return (
    <>
      <button
        ref={btnRef}
        className="lat-icon-btn"
        aria-label={t('storage.title')}
        title={t('storage.title')}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onClick={() => (openRef.current ? closeNow() : openNow())}
      >
        <Icon icon="solar:database-bold" width={16} />
      </button>
      <Popover
        open={open}
        anchorEl={btnRef.current}
        onClose={closeNow}
        placement="top"
        width={290}
        className="lat-storage-pop"
      >
        <div
          className="lat-storage"
          onMouseEnter={() => window.clearTimeout(closeTimer.current)}
          onMouseLeave={handleMouseLeave}
        >
          <div className="lat-popover__header">
            <span className="lat-popover__header-title">{t('storage.title')}</span>
            <span className="lat-popover__header-actions">
              <button
                className="lat-popover__link"
                disabled={loading || purging}
                onClick={(e) => { e.stopPropagation(); void fetchUsage(); }}
              >
                {t('storage.refresh')}
              </button>
            </span>
          </div>

          <div className="lat-storage__body">
            {loading && !usage && (
              <div className="lat-popover__empty">{t('common.loading')}</div>
            )}
            {!loading && error && (
              <div className="lat-popover__empty lat-storage__error" role="alert">
                <span>{error}</span>
                <button className="lat-popover__link" onClick={(e) => { e.stopPropagation(); void fetchUsage(); }}>
                  {t('common.retry')}
                </button>
              </div>
            )}
            {!loading && !error && usage && !hasData && (
              <div className="lat-popover__empty">{t('storage.empty')}</div>
            )}
            {usage && hasData && (
              <>
                <div className="lat-storage__row lat-storage__row--head">
                  <span>{t('storage.subject')}</span>
                  <span>{t('storage.cache')}</span>
                  <span>{t('storage.tmp')}</span>
                </div>
                {usage.subjects.map(s => (
                  <div key={s.subject_id} className="lat-storage__row">
                    <span className="lat-storage__subject" title={s.subject_id}>{s.subject_id}</span>
                    <span className="lat-storage__size">{formatBytes(s.cache_bytes)}</span>
                    <span className="lat-storage__size">{formatBytes(s.tmp_bytes)}</span>
                  </div>
                ))}
              </>
            )}
          </div>

          <div className="lat-popover__footer lat-storage__footer">
            {confirmTarget ? (
              <>
                <span className="lat-storage__confirm-text">
                  {purging ? t('storage.purging') : (confirmTarget === 'cache' ? t('storage.purgeCacheConfirm') : t('storage.purgeTmpConfirm'))}
                </span>
                <button
                  className="lat-storage__btn"
                  disabled={purging}
                  onClick={() => setConfirmTarget(null)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  className="lat-storage__btn lat-storage__btn--danger"
                  disabled={purging}
                  onClick={() => purge(confirmTarget)}
                >
                  {t('common.confirm')}
                </button>
              </>
            ) : (
              <>
                <span className="lat-storage__total">
                  {t('storage.total')}: <b>{formatBytes(usage?.total_cache_bytes || 0)}</b> · <b>{formatBytes(usage?.total_tmp_bytes || 0)}</b>
                </span>
                {!!usage?.total_cache_bytes && (
                  <button
                    className="lat-storage__btn lat-storage__btn--danger"
                    disabled={loading || purging}
                    onClick={() => setConfirmTarget('cache')}
                  >
                    {t('storage.purgeCache')}
                  </button>
                )}
                {!!usage?.total_tmp_bytes && (
                  <button
                    className="lat-storage__btn"
                    disabled={loading || purging}
                    onClick={() => setConfirmTarget('tmp')}
                  >
                    {t('storage.purgeTmp')}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </Popover>
    </>
  );
};

export default StorageUsageButton;
