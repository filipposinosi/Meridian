import React, { useEffect, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useSettings } from '../contexts/SettingsContext';
import { useTranslation } from '../locales/useTranslation';
import { formatNumber } from '../lib/format';
import { API_BASE as API } from '../lib/apiBase';
import './LesionRiskPanel.css';

interface TractRisk {
  name: string;
  distance: number;
  intersects: boolean;
}

const withConcurrency = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const LesionRiskPanel: React.FC<{ subject: string }> = ({ subject }) => {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const threshold = settings.modules?.lesionDistanceThresholdMm ?? 10;
  const [risks, setRisks] = useState<TractRisk[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [partialFail, setPartialFail] = useState<{ failed: number; total: number } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!subject) return;
    const ctrl = new AbortController();
    setLoading(true);
    setFetchError(null);
    setPartialFail(null);

    const run = async () => {
      try {
        const r = await axios.get(`${API}/subjects/${subject}/tract-files`, { signal: ctrl.signal });
        const tracts: { name: string; path: string }[] = r.data.tracts ?? [];
        if (tracts.length === 0) { setRisks([]); return; }

        let failed = 0;
        const results = await withConcurrency(tracts, 8, async ({ name, path }) => {
          try {
            const resp = await axios.get(`${API}/subjects/${subject}/tract-lesion-distance`, {
              params: { tract: path },
              signal: ctrl.signal,
            });
            const d = resp.data;
            const cands = [d?.distances?.tumorcore, d?.distances?.edema, d?.distances?.necrosis]
              .filter(Boolean) as Array<{ min_distance_mm: number; intersects: boolean }>;
            const nearest = cands.length
              ? cands.reduce((a, b) => (b.min_distance_mm < a.min_distance_mm ? b : a))
              : (typeof d?.min_distance_mm === 'number'
                ? { min_distance_mm: d.min_distance_mm, intersects: !!d.intersects }
                : null);
            const displayName = name.replace(/\.(tck|trk)$/i, '');
            return nearest ? { name: displayName, distance: nearest.min_distance_mm, intersects: nearest.intersects } : null;
          } catch {
            failed++;
            return null;
          }
        });

        if (!ctrl.signal.aborted) {
          const valid = (results.filter(Boolean) as TractRisk[]).sort((a, b) => a.distance - b.distance);
          setRisks(valid);
          setPartialFail(failed > 0 ? { failed, total: tracts.length } : null);
        }
      } catch {
        if (!ctrl.signal.aborted) {
          setRisks(null);
          setFetchError(t('lesionRisk.loadFailed'));
        }
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    };

    run();
    return () => ctrl.abort();
  }, [subject, attempt]);

  const atRisk = (risks ?? []).filter(r => r.distance <= threshold);

  if (loading) {
    return (
      <div className="lrp-loading">
        <Icon icon="solar:loader-bold" className="spin" width={14} />
        <span>{t('lesionRisk.computing')}</span>
      </div>
    );
  }

  if (fetchError) {
    return (
      <div className="lrp-error" role="alert">
        <Icon icon="solar:danger-triangle-bold" width={13} />
        <span>{fetchError} {t('lesionRisk.noRiskInfo')}</span>
        <button
          className="lrp-retry"
          onClick={() => { setFetchError(null); setAttempt(a => a + 1); }}
        >{t('lesionRisk.retry')}</button>
      </div>
    );
  }

  const partialWarn = partialFail && partialFail.failed > 0 && (
    <div className="lrp-warn">
      <Icon icon="solar:danger-circle-bold" width={12} />
      <span>{t('lesionRisk.partialFail', { failed: partialFail.failed, total: partialFail.total })}</span>
    </div>
  );

  if (!risks || risks.length === 0) {
    return (
      <>
        <div className="lrp-empty">{t('lesionRisk.noTractsOrMask')}</div>
        {partialWarn}
      </>
    );
  }

  if (atRisk.length === 0) {
    return (
      <>
        <div className="lrp-empty">{t('lesionRisk.noneWithin', { threshold })}</div>
        {partialWarn}
      </>
    );
  }

  return (
    <div className="lrp-list">
      {atRisk.map(r => {
        const fill = Math.max(4, 100 - (r.distance / threshold) * 100);
        return (
          <div key={r.name} className={`lrp-row${r.intersects ? ' is-hit' : ''}`}>
            <span className="lrp-name" title={r.name}>{r.name}</span>
            <div className="lrp-bar">
              <div className="lrp-bar-fill" style={{ transform: `scaleX(${Math.max(fill / 100, 0.02)})` }} />
            </div>
            <span className="lrp-dist lat-mono">
              {r.intersects ? (
                <><Icon icon="solar:danger-triangle-bold" width={10} /> {t('lesionRisk.intersects')}</>
              ) : (
                <>{r.distance < 0.1 ? '<0.1' : formatNumber(r.distance, { maximumFractionDigits: r.distance < 10 ? 1 : 0, minimumFractionDigits: r.distance < 10 ? 1 : 0 })} mm</>
              )}
            </span>
          </div>
        );
      })}
      <div className="lrp-footer">{t('lesionRisk.bundlesWithin', { count: atRisk.length, threshold })}</div>
      {partialWarn}
    </div>
  );
};

export default LesionRiskPanel;
