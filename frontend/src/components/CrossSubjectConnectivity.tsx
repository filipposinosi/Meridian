import React, { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { apiUrl } from '../lib/apiBase';
import { Icon } from '@iconify/react/offline';
import { Button, SectionHeader, SubjectPicker } from './ui';
import { useTranslation } from '../locales/useTranslation';
import type { Subject } from '../types';
import { ConnectivityHeatmap, formatNumber, MeasureInfoButton } from './ConnectivityBox';
import './Visualization.css';
import './ConnectivityBox.css';
import './CrossSubjectConnectivity.css';

interface Props {
  subjects: Subject[];
}

type NetworkType = 'all' | '7networks' | '17networks';
type Hemisphere = 'both' | 'left' | 'right';

interface ConnectivityAtlasOption {
  atlas_id: string;
  subjects: string[];
  subject_count: number;
  methods: string[];
  networks_7: string[];
  networks_17: string[];
}

interface ConnectivityOptionsResp {
  subjects_requested: string[];
  atlases: ConnectivityAtlasOption[];
  skipped: Array<{ subject_id: string; reason: string; status: number }>;
}

interface SummaryStat {
  mean: number;
  std: number;
  min: number;
  max: number;
  n: number;
}

interface CrossSubjectConnectivityResult {
  atlas: string;
  method: string | null;
  length_method: string | null;
  network_type: string | null;
  network_name: string | null;
  hemisphere: 'left' | 'right' | null;
  n_subjects: number;
  subjects_requested: string[];
  subjects: Array<{
    subject_id: string;
    descriptive: Record<string, number>;
    measures: Record<string, unknown>;
  }>;
  skipped: Array<{ subject_id: string; reason: string; status: number }>;
  matrix: {
    shape: [number, number];
    mean: number[][];
    std: number[][];
    labels: string[];
  };
  descriptive_summary: Record<string, SummaryStat>;
  measures_summary: Record<string, SummaryStat>;
}

// Results used to be cached in localStorage under this prefix, which served
// stale matrices after reprocessing. Caching is gone; drop leftovers once.
const LEGACY_CACHE_PREFIX = 'xconn_';
function purgeLegacyCache(): void {
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LEGACY_CACHE_PREFIX)) stale.push(k);
    }
    stale.forEach((k) => localStorage.removeItem(k));
  } catch {
    // storage unavailable
  }
}

type Metric = 'fa' | 'md' | 'ad' | 'rd';
const METRICS: { key: Metric; label: string; full: string }[] = [
  { key: 'fa', label: 'FA', full: 'Fractional Anisotropy' },
  { key: 'md', label: 'MD', full: 'Mean Diffusivity' },
  { key: 'ad', label: 'AD', full: 'Axial Diffusivity' },
  { key: 'rd', label: 'RD', full: 'Radial Diffusivity' },
];

const STAT_ORDER = ['nodes', 'edges', 'density', 'total_streamlines', 'mean_strength', 'max_strength'];

const statLabel = (key: string) => key.replace(/_/g, ' ');

export const CrossSubjectConnectivity: React.FC<Props> = ({ subjects }) => {
  const { t } = useTranslation();
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>([]);
  const [options, setOptions] = useState<ConnectivityOptionsResp | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [selectedAtlas, setSelectedAtlas] = useState<string | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<string | null>(null);
  const [networkType, setNetworkType] = useState<NetworkType>('all');
  const [selectedNetwork, setSelectedNetwork] = useState<string | null>(null);
  const [hemisphere, setHemisphere] = useState<Hemisphere>('both');
  const [result, setResult] = useState<CrossSubjectConnectivityResult | null>(null);
  const [selectedMetric, setSelectedMetric] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const subjectIds = useMemo(() => subjects.map(s => s.id), [subjects]);

  useEffect(() => {
    setSelectedSubjects(prev => {
      const valid = prev.filter(id => subjectIds.includes(id));
      return valid.length > 0 ? valid : subjectIds;
    });
  }, [subjectIds.join(',')]);

  useEffect(() => {
    if (selectedSubjects.length === 0) {
      setOptions(null);
      setSelectedAtlas(null);
      return;
    }

    let cancelled = false;
    setOptionsLoading(true);
    setError(null);
    axios.get<ConnectivityOptionsResp>(apiUrl('/connectivity/cross-subject/options'), {
      params: { subjects: selectedSubjects.join(',') },
    })
      .then(resp => {
        if (cancelled) return;
        const data = resp.data;
        setOptions(data);
        setSelectedAtlas(prev => (
          data.atlases.some(a => a.atlas_id === prev)
            ? prev
            : data.atlases[0]?.atlas_id ?? null
        ));
        const firstAtlas = data.atlases[0];
        if (firstAtlas && firstAtlas.methods.length > 0) {
          setSelectedMethod(firstAtlas.methods[0]);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setOptions(null);
        setSelectedAtlas(null);
        setError(e?.response?.data?.detail || e?.message || 'Failed to load connectivity options');
      })
      .finally(() => {
        if (!cancelled) setOptionsLoading(false);
      });

    return () => { cancelled = true; };
  }, [selectedSubjects.join(',')]);

  const atlas = useMemo(
    () => options?.atlases.find(a => a.atlas_id === selectedAtlas) ?? null,
    [options, selectedAtlas]
  );

  const availableNetworks = useMemo(() => {
    if (!atlas || networkType === 'all') return [];
    return networkType === '7networks' ? atlas.networks_7 : atlas.networks_17;
  }, [atlas, networkType]);

  useEffect(() => {
    if (networkType === 'all') {
      setSelectedNetwork(null);
    } else if (availableNetworks.length > 0 && !availableNetworks.includes(selectedNetwork || '')) {
      setSelectedNetwork(availableNetworks[0]);
    } else if (availableNetworks.length === 0) {
      setSelectedNetwork(null);
    }
  }, [networkType, availableNetworks, selectedNetwork]);

  // Invalidate any in-flight analysis when its parameters change (or on unmount).
  const analysisSeqRef = useRef(0);
  useEffect(() => {
    analysisSeqRef.current += 1;
    setLoading(false);
    setResult(null);
  }, [selectedSubjects.join(','), selectedAtlas, selectedMethod, selectedMetric, networkType, selectedNetwork, hemisphere]);
  useEffect(() => () => { analysisSeqRef.current += 1; }, []);

  useEffect(() => { purgeLegacyCache(); }, []);

  const runAnalysis = async () => {
    if (!selectedAtlas || !selectedMethod || selectedSubjects.length === 0) return;
    const seq = ++analysisSeqRef.current;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const payload: Record<string, unknown> = {
        subjects: selectedSubjects,
        atlas: selectedAtlas,
        method: selectedMethod,
        avg_node_wise: true,
      };
      if (networkType !== 'all' && selectedNetwork) {
        payload.network_type = networkType;
        payload.network_name = selectedNetwork;
      }
      if (hemisphere !== 'both') {
        payload.hemisphere = hemisphere;
      }
      // Microstructure matrices are weighted by a scalar map; the backend names MD 'adc'.
      if (selectedMethod === 'microstructure' && selectedMetric) {
        payload.scalar = selectedMetric === 'md' ? 'adc' : selectedMetric;
      }
      const resp = await axios.post<CrossSubjectConnectivityResult>(apiUrl('/connectivity/cross-subject/measures'), payload);
      if (seq !== analysisSeqRef.current) return;
      setResult(resp.data);
    } catch (e: any) {
      if (seq !== analysisSeqRef.current) return;
      setError(e?.response?.data?.detail || e?.message || t('crossSubjectConnectivity.computeFailed', { defaultValue: 'Failed to compute cross-subject connectivity metrics' }));
    } finally {
      if (seq === analysisSeqRef.current) setLoading(false);
    }
  };

  if (subjects.length === 0) {
    return (
      <div className="cbox__muted" style={{ padding: '1rem', textAlign: 'center' }}>
        <Icon icon="solar:graph-new-bold-duotone" width={18} />
        <div style={{ marginTop: '0.4rem' }}>{t('crossSubjectConnectivity.noSubjectsEmpty')}</div>
      </div>
    );
  }

  const descriptiveKeys = result
    ? STAT_ORDER.filter(k => result.descriptive_summary?.[k])
    : [];
  const measureKeys = result ? Object.keys(result.measures_summary || {}) : [];

  return (
    <div className="cbox cbox--xconn">
      <div className="cbox__left">
        <SectionHeader
          title={t('crossSubjectConnectivity.configurationHeading', { defaultValue: 'Configuration' })}
          caption={t('crossSubjectConnectivity.configurationCaption', { defaultValue: 'Select subjects, atlas, and analysis parameters.' })}
        />

        {/* Cohort */}
        <div className="xconn__group">
          <div className="network-section">
            <label className="network-label">{t('crossSubjectConnectivity.subjects')}</label>
            <SubjectPicker
              subjects={subjects}
              selected={selectedSubjects}
              onChange={setSelectedSubjects}
              label={t('crossSubjectConnectivity.subjects')}
              allLabel={t('crossSubjectConnectivity.all', { defaultValue: 'All' })}
              clearLabel={t('crossSubjectConnectivity.clear', { defaultValue: 'Clear' })}
              searchPlaceholder={t('crossSubjectConnectivity.searchSubjects', { defaultValue: 'Search subjects…' })}
              emptyText={t('crossSubjectConnectivity.noSubjectsFound', { defaultValue: 'No subjects found' })}
              idleLabel={t('crossSubjectConnectivity.selectSubjects', { defaultValue: 'Select subjects' })}
            />
          </div>
        </div>

        {/* Model: atlas + matrix + microstructure */}
        <div className="xconn__group xconn__group--divider">
          <div className="network-section">
            <label className="network-label">{t('crossSubjectConnectivity.atlas')}</label>
            {optionsLoading ? (
              <div className="cbox__muted">{t('crossSubjectConnectivity.loadingAtlases')}</div>
            ) : (options?.atlases?.length ?? 0) > 0 ? (
              <div className="network-atlas-pills" role="group" aria-label={t('crossSubjectConnectivity.atlas')}>
                {(options?.atlases ?? []).map(a => (
                  <button
                    key={a.atlas_id}
                    className={`network-pill ${selectedAtlas === a.atlas_id ? 'active' : ''}`}
                    aria-pressed={selectedAtlas === a.atlas_id}
                    onClick={() => {
                      setSelectedAtlas(a.atlas_id);
                      setSelectedMethod(a.methods[0] || null);
                    }}
                  >
                    {a.atlas_id}
                  </button>
                ))}
              </div>
            ) : (
              <div className="cbox__muted">{t('crossSubjectConnectivity.noConnectivityMatrices')}</div>
            )}
          </div>

          {atlas && atlas.methods.length > 0 && (
            <div className="network-section">
              <label className="network-label">{t('crossSubjectConnectivity.matrix')}</label>
              <div className="network-atlas-pills" role="group" aria-label={t('crossSubjectConnectivity.matrix')}>
                {atlas.methods.map(m => (
                  <button
                    key={m}
                    className={`network-pill ${selectedMethod === m ? 'active' : ''}`}
                    aria-pressed={selectedMethod === m}
                    onClick={() => setSelectedMethod(m)}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          )}

          {atlas && selectedMethod && (
            <div className="network-section">
              <label className="network-label">{t('crossSubjectConnectivity.microstructure')}</label>
              <div className="network-atlas-pills" role="group" aria-label={t('crossSubjectConnectivity.microstructure')}>
                <button
                  className={`network-pill ${!selectedMetric ? 'active' : ''}`}
                  aria-pressed={!selectedMetric}
                  onClick={() => setSelectedMetric(null)}
                >
                  {t('crossSubjectConnectivity.none')}
                </button>
                {METRICS.map(m => (
                  <button
                    key={m.key}
                    className={`network-pill ${selectedMetric === m.key ? 'active' : ''}`}
                    aria-pressed={selectedMetric === m.key}
                    onClick={() => setSelectedMetric(m.key)}
                    title={m.full}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Extent: scope + network name + hemisphere */}
        <div className="xconn__group xconn__group--divider">
          <div className="network-section">
            <label className="network-label">{t('crossSubjectConnectivity.network')}</label>
            <div className="network-type-toggle" role="group" aria-label={t('crossSubjectConnectivity.network')}>
              <button className={`network-type-btn ${networkType === 'all' ? 'active' : ''}`} aria-pressed={networkType === 'all'} onClick={() => setNetworkType('all')}>{t('crossSubjectConnectivity.full')}</button>
              <button className={`network-type-btn ${networkType === '7networks' ? 'active' : ''}`} aria-pressed={networkType === '7networks'} onClick={() => setNetworkType('7networks')} disabled={!atlas || atlas.networks_7.length === 0}>Yeo&apos;s 7 networks</button>
              <button className={`network-type-btn ${networkType === '17networks' ? 'active' : ''}`} aria-pressed={networkType === '17networks'} onClick={() => setNetworkType('17networks')} disabled={!atlas || atlas.networks_17.length === 0}>Yeo&apos;s 17 networks</button>
            </div>
          </div>

          {networkType !== 'all' && (
            <div className="network-section">
              <label className="network-label">{t('crossSubjectConnectivity.networkName')}</label>
              {availableNetworks.length > 0 ? (
                <div className="network-list" style={{ maxHeight: 160 }} role="group" aria-label={t('crossSubjectConnectivity.networkName')}>
                  {availableNetworks.map(net => (
                    <button
                      key={net}
                      className={`network-list-item ${selectedNetwork === net ? 'active' : ''}`}
                      aria-pressed={selectedNetwork === net}
                      onClick={() => setSelectedNetwork(net)}
                    >
                      <span className="network-list-name">{net}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="cbox__muted">{t('crossSubjectConnectivity.noNetworksAvailable')}</div>
              )}
            </div>
          )}

          <div className="network-section">
            <label className="network-label">{t('crossSubjectConnectivity.hemisphere')}</label>
            <div className="network-type-toggle" role="group" aria-label={t('crossSubjectConnectivity.hemisphere')}>
              <button className={`network-type-btn ${hemisphere === 'both' ? 'active' : ''}`} aria-pressed={hemisphere === 'both'} onClick={() => setHemisphere('both')}>{t('crossSubjectConnectivity.both')}</button>
              <button className={`network-type-btn ${hemisphere === 'left' ? 'active' : ''}`} aria-pressed={hemisphere === 'left'} onClick={() => setHemisphere('left')}>{t('crossSubjectConnectivity.left')}</button>
              <button className={`network-type-btn ${hemisphere === 'right' ? 'active' : ''}`} aria-pressed={hemisphere === 'right'} onClick={() => setHemisphere('right')}>{t('crossSubjectConnectivity.right')}</button>
            </div>
          </div>
        </div>

        <div className="xconn__actions">
          <Button
            variant="primary"
            size="sm"
            onClick={runAnalysis}
            loading={loading}
            disabled={loading || !selectedAtlas || !selectedMethod || selectedSubjects.length === 0 || (networkType !== 'all' && !selectedNetwork)}
          >
            <Icon icon="solar:chart-square-bold-duotone" width={14} />
            {t('crossSubjectConnectivity.computeMetrics')}
          </Button>
          {error && <span className="cbox__err">{error}</span>}
        </div>
      </div>

      {/* Right: matrix + graph metrics */}
      <aside className="cbox__right">
        <SectionHeader
          title={t('crossSubjectConnectivity.resultsHeading', { defaultValue: 'Results' })}
          caption={t('crossSubjectConnectivity.resultsCaption', { defaultValue: 'Group connectivity metrics and graph theory measures.' })}
        />
        {loading ? (
          <div className="cbox__muted"><Icon icon="solar:loader-bold" className="spin" width={14} /> {t('crossSubjectConnectivity.computing', { defaultValue: 'Computing…' })}</div>
        ) : result ? (
          <>
            {result.matrix.mean.length > 0 && (
              <div className="cbox__matrix">
                <ConnectivityHeatmap matrix={result.matrix.mean} labels={result.matrix.labels} maxSize={340} />
              </div>
            )}

            {descriptiveKeys.length > 0 && (
              <div className="cbox-stat-grid">
                {descriptiveKeys.map(key => {
                  const stat = result.descriptive_summary[key];
                  return (
                    <div key={key} className="cbox-stat">
                      <div className="cbox-stat__label">
                        <span>{statLabel(key)}</span>
                        <MeasureInfoButton measureKey={key} />
                      </div>
                      <div className="cbox-stat__value">{formatNumber(stat.mean)}</div>
                    </div>
                  );
                })}
              </div>
            )}

            {measureKeys.length > 0 && (
              <>
                <div className="cbox__section-label">{t('crossSubjectConnectivity.connectivityMatrixSummary')}</div>
                <div className="cbox-metric-list">
                  <div className="cbox-metric-head">
                    <span>{t('crossSubjectConnectivity.metric', { defaultValue: 'Measure' })}</span>
                    <span>{t('crossSubjectConnectivity.mean', { defaultValue: 'Value' })}</span>
                  </div>
                  {measureKeys.map(key => {
                    const stat = result.measures_summary[key];
                    return (
                      <div key={key} className="cbox-metric">
                        <span className="cbox-metric__key">
                          <span className="cbox-metric__key-text">{statLabel(key)}</span>
                          <MeasureInfoButton measureKey={key} />
                        </span>
                        <span className="cbox-metric__val">{formatNumber(stat.mean)}<em>± {formatNumber(stat.std)}</em></span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div className="cbox__note">
              <code>scil_connectivity_structural_graph_measures</code> · {result.method || 'count'}
              {result.length_method ? ` · ${result.length_method}` : ''}
              {result.hemisphere ? ` · ${result.hemisphere}` : ''}
              {result.network_name ? ` · ${result.network_name}` : ''}
              {' · '}n={result.n_subjects}
            </div>

            {result.skipped.length > 0 && (
              <details className="xconn__skipped">
                <summary>{result.skipped.length} {result.skipped.length === 1 ? t('crossSubjectConnectivity.subjectsSkipped') : t('crossSubjectConnectivity.subjectsSkippedPlural')}</summary>
                <ul>
                  {result.skipped.map(s => (
                    <li key={s.subject_id}>
                      <strong>{s.subject_id}</strong>: {s.reason}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        ) : (
          <div className="cbox__muted">{t('crossSubjectConnectivity.computePrompt', { defaultValue: 'Compute metrics to view graph measures.' })}</div>
        )}
      </aside>
    </div>
  );
};

export default CrossSubjectConnectivity;
