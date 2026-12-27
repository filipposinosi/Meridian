import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { Button } from './ui';
import { Popover } from './ui/Popover';
import { API_BASE as API } from '../lib/apiBase';
import { useTranslation } from '../locales/useTranslation';
import { formatNumber as fmtNum } from '../lib/format';
import './ConnectivityBox.css';

interface MethodInfo {
  name: string;
  networks_7: string[];
  networks_17: string[];
}

interface ScalarInfo {
  name: string;
  label: string;
  exists: boolean;
}

interface MicrostructureScalarsResp {
  scalars: ScalarInfo[];
  tensor_exists: boolean;
  can_compute: boolean;
}

interface AtlasInfo {
  atlas_id: string;
  methods: MethodInfo[];
  labels: Record<string, string>;
}

interface MatrixResp {
  atlas: string;
  method: string;
  network_type: string | null;
  network_name: string | null;
  hemisphere: 'left' | 'right' | null;
  shape: [number, number];
  labels: string[];
  matrix: number[][];
}

interface MeasuresResp {
  atlas: string;
  method: string;
  length_method: string | null;
  network_type: string | null;
  network_name: string | null;
  hemisphere: 'left' | 'right' | null;
  descriptive: {
    nodes: number;
    edges: number;
    density: number;
    mean_strength: number;
    max_strength: number;
    min_strength: number;
    total_streamlines: number;
  };
  measures: Record<string, unknown>;
}

interface Props {
  subject: string;
}

// ── Graph theory measure definitions ─────────────────────────────────────────
// Copy lives in locales (measureInfo.<key>.{title,desc}); aliases map to one entry.
const MEASURE_ALIAS: Record<string, string> = {
  clustering: 'clustering_coefficient',
  rich_club_coefficient: 'rich_club',
  strength: 'nodal_strength',
  participation_coefficient: 'participation',
};
const MEASURE_KEYS = new Set([
  'nodes', 'edges', 'density', 'mean_strength', 'max_strength', 'min_strength', 'total_streamlines',
  'clustering_coefficient', 'betweenness_centrality', 'modularity', 'characteristic_path_length',
  'global_efficiency', 'local_efficiency', 'transitivity', 'rich_club', 'nodal_strength', 'degree',
  'assortativity', 'weighted_clustering_coefficient', 'weighted_betweenness_centrality', 'path_length',
  'network_efficiency', 'participation', 'edge_count', 'small_worldness',
]);

const resolveMeasureKey = (raw: string): string | null => {
  const key = raw.replace(/ /g, '_');
  const canon = MEASURE_ALIAS[key] ?? key;
  return MEASURE_KEYS.has(canon) ? canon : null;
};

/** Localized display name for a measure key, falling back to the raw key. */
export const useMeasureTitle = () => {
  const { t } = useTranslation();
  return (raw: string): string => {
    const canon = resolveMeasureKey(raw);
    return canon ? t(`measureInfo.${canon}.title`) : raw.replace(/_/g, ' ');
  };
};

export const MeasureInfoButton: React.FC<{ measureKey: string }> = ({ measureKey }) => {
  const { t } = useTranslation();
  const canon = resolveMeasureKey(measureKey);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!canon) return null;
  const info = { title: t(`measureInfo.${canon}.title`), desc: t(`measureInfo.${canon}.desc`) };
  return (
    <>
      <button
        ref={btnRef}
        className="measure-info-btn"
        onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
        aria-label={t('connectivityBox.aboutMeasure', { title: info.title })}
        aria-expanded={open}
      >
        <Icon icon="solar:info-circle-linear" width={11} />
      </button>
      <Popover
        open={open}
        anchorEl={btnRef.current}
        onClose={() => setOpen(false)}
        width={240}
        className="measure-info-popover"
      >
        <div className="measure-info-popover__inner">
          <div className="measure-info-popover__title">{info.title}</div>
          <div className="measure-info-popover__desc">{info.desc}</div>
        </div>
      </Popover>
    </>
  );
};

export const formatNumber = (n: unknown, digits = 3): string => {
  if (typeof n !== 'number' || !isFinite(n)) return String(n);
  if (n === 0) return '0';
  if (Number.isInteger(n)) return fmtNum(n);
  const abs = Math.abs(n);
  if (abs >= 1000 || abs < 0.001) return n.toExponential(2);
  // Intl trims trailing zeros (0.450 -> 0.45, 156.000 -> 156)
  return fmtNum(n, { maximumFractionDigits: digits });
};

export const ConnectivityHeatmap: React.FC<{ matrix: number[][]; labels: string[]; maxSize?: number }> = ({ matrix, labels, maxSize = 320 }) => {
  const { t } = useTranslation();
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const max = useMemo(() => {
    let mx = 0;
    for (const row of matrix) for (const v of row) if (v > mx) mx = v;
    return mx;
  }, [matrix]);
  const [hover, setHover] = useState<{ i: number; j: number; v: number } | null>(null);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const n = matrix.length;
    if (n === 0) return;
    // Render at full display resolution (DPR-aware) so boxes stay crisp — no
    // upscaling of a tiny n×n bitmap (that was the blur). Cells get a small
    // transparent gap so the paper backdrop shows between them.
    const dpr = window.devicePixelRatio || 1;
    const size = maxSize;
    const cell = size / n;
    const gap = n > 60 ? 0.5 : 1;
    cvs.width = Math.round(size * dpr);
    cvs.height = Math.round(size * dpr);
    cvs.style.imageRendering = 'auto';
    const ctx = cvs.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    const logMax = Math.log1p(max);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const v = matrix[i][j] || 0;
        const t = logMax > 0 ? Math.log1p(v) / logMax : 0;
        // Lattice ramp: paper (low) → ink (high)
        const r = Math.round(250 - t * (250 - 21));
        const g = Math.round(248 - t * (248 - 23));
        const b = Math.round(243 - t * (243 - 28));
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        const x = Math.round(j * cell);
        const y = Math.round(i * cell);
        const w = Math.max(1, Math.round((j + 1) * cell - gap) - x);
        const h = Math.max(1, Math.round((i + 1) * cell - gap) - y);
        ctx.fillRect(x, y, w, h);
      }
    }
  }, [matrix, max, maxSize]);

  const handleMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const n = matrix.length;
    const j = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * n)));
    const i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientY - rect.top) / rect.height) * n)));
    setHover({ i, j, v: matrix[i][j] });
  };

  return (
    <div style={{ width: '100%', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.4rem' }}>
      <div style={{ width: `min(${maxSize}px, 100%)`, maxWidth: '100%', aspectRatio: '1 / 1', flex: '0 0 auto' }}>
        <canvas
          ref={canvasRef}
          onMouseMove={handleMove}
          onMouseLeave={() => setHover(null)}
          tabIndex={0}
          onFocus={() => setHover(h => h ?? (matrix.length ? { i: 0, j: 0, v: matrix[0][0] } : null))}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => {
            const n = matrix.length;
            if (!n) return;
            const d: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
            const step = d[e.key];
            if (!step) return;
            e.preventDefault();
            setHover(h => {
              const i = Math.min(n - 1, Math.max(0, (h?.i ?? 0) + step[0]));
              const j = Math.min(n - 1, Math.max(0, (h?.j ?? 0) + step[1]));
              return { i, j, v: matrix[i][j] };
            });
          }}
          role="img"
          aria-label={t('connectivityBox.heatmapAria')}
          style={{
            width: '100%',
            height: '100%',
            display: 'block',
            border: '1px solid var(--border-main)',
            borderRadius: 4,
            cursor: 'crosshair',
            background: 'var(--surface-2)',
            imageRendering: 'auto',
          }}
        />
      </div>
      <span className="cbox__sr">{t('connectivityBox.heatmapSummary', { n: matrix.length, max: formatNumber(max) })}</span>
      <div aria-live="polite" style={{ width: `min(${maxSize}px, 100%)`, maxWidth: '100%', fontSize: '0.7rem', color: 'var(--text-muted)', minHeight: '2.2em', textAlign: 'center', overflowWrap: 'anywhere' }}>
        {hover ? (
          <span>
            <strong>{labels[hover.i] || `#${hover.i + 1}`}</strong>
            {' ↔ '}
            <strong>{labels[hover.j] || `#${hover.j + 1}`}</strong>
            {' = '}
            {formatNumber(hover.v)}
          </span>
        ) : (
          <span>{t('connectivityBox.summaryLine', { n: matrix.length, max: formatNumber(max) })}</span>
        )}
      </div>
    </div>
  );
};

const ConnectivityBox: React.FC<Props> = ({ subject }) => {
  const { t } = useTranslation();
  const measureTitle = useMeasureTitle();
  const [atlases, setAtlases] = useState<AtlasInfo[]>([]);
  const [loadingAtlases, setLoadingAtlases] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedAtlas, setSelectedAtlas] = useState<string | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<string | null>(null);
  const [selectedScalar, setSelectedScalar] = useState<string>('fa');
  const [networkType, setNetworkType] = useState<'all' | '7networks' | '17networks'>('all');
  const [selectedNetwork, setSelectedNetwork] = useState<string | null>(null);
  const [hemisphere, setHemisphere] = useState<'both' | 'left' | 'right'>('both');

  const [scalarsData, setScalarsData] = useState<MicrostructureScalarsResp | null>(null);
  const [creatingScalars, setCreatingScalars] = useState(false);
  const [scalarsError, setScalarsError] = useState<string | null>(null);

  const [matrix, setMatrix] = useState<MatrixResp | null>(null);
  const [matrixLoading, setMatrixLoading] = useState(false);
  const [matrixError, setMatrixError] = useState<string | null>(null);
  const [matrixNonce, setMatrixNonce] = useState(0);

  const [measures, setMeasures] = useState<MeasuresResp | null>(null);
  const [measuresLoading, setMeasuresLoading] = useState(false);
  const [measuresError, setMeasuresError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadingAtlases(true);
    setError(null);
    axios.get(`${API}/subjects/${subject}/connectivity/atlases`)
      .then(resp => {
        if (cancelled) return;
        const data = resp.data?.atlases || [];
        setAtlases(data);
        if (data.length > 0) {
          setSelectedAtlas(data[0].atlas_id);
          setSelectedMethod(data[0].methods[0]?.name || null);
        }
      })
      .catch(err => {
        if (cancelled) return;
        setError(err?.response?.data?.detail || err?.message || t('connectivityBox.loadAtlasesFailed'));
      })
      .finally(() => { if (!cancelled) setLoadingAtlases(false); });
    return () => { cancelled = true; };
  }, [subject]);

  useEffect(() => {
    if (selectedMethod !== 'microstructure') { setScalarsData(null); return; }
    let cancelled = false;
    axios.get(`${API}/subjects/${subject}/connectivity/microstructure-scalars`)
      .then(r => { if (!cancelled) setScalarsData(r.data); })
      .catch(() => { if (!cancelled) setScalarsData(null); });
    return () => { cancelled = true; };
  }, [subject, selectedMethod]);

  const createScalars = async () => {
    setCreatingScalars(true);
    setScalarsError(null);
    try {
      await axios.post(`${API}/subjects/${subject}/connectivity/microstructure-scalars/create`);
      const r = await axios.get(`${API}/subjects/${subject}/connectivity/microstructure-scalars`);
      setScalarsData(r.data);
      const firstAvail = r.data?.scalars?.find((s: ScalarInfo) => s.exists)?.name;
      if (firstAvail) setSelectedScalar(firstAvail);
    } catch (e) {
      console.warn('[ConnectivityBox] creating microstructure scalars failed', e);
      setScalarsError(t('connectivityBox.createScalarsFailed'));
    }
    finally { setCreatingScalars(false); }
  };

  const atlas = useMemo(() => atlases.find(a => a.atlas_id === selectedAtlas) || null, [atlases, selectedAtlas]);
  const method = useMemo(() => atlas?.methods.find(m => m.name === selectedMethod) || null, [atlas, selectedMethod]);

  const availableNetworks = useMemo(() => {
    if (!method || networkType === 'all') return [];
    return networkType === '7networks' ? method.networks_7 : method.networks_17;
  }, [method, networkType]);

  useEffect(() => {
    if (networkType === 'all') {
      setSelectedNetwork(null);
    } else if (availableNetworks.length > 0 && !availableNetworks.includes(selectedNetwork || '')) {
      setSelectedNetwork(availableNetworks[0]);
    }
  }, [networkType, availableNetworks, selectedNetwork]);

  useEffect(() => {
    setMeasures(null);
    setMeasuresError(null);
  }, [selectedAtlas, networkType, selectedNetwork, hemisphere]);

  // Fetch matrix
  useEffect(() => {
    if (!selectedAtlas || !selectedMethod) return;
    if (selectedMethod === 'microstructure' && !scalarsData?.scalars.find(s => s.name === selectedScalar && s.exists)) return;
    if (networkType !== 'all' && !selectedNetwork) return;
    let cancelled = false;
    setMatrixLoading(true);
    setMatrixError(null);
    const params: Record<string, string> = { atlas: selectedAtlas, method: selectedMethod };
    if (selectedMethod === 'microstructure') params.scalar = selectedScalar;
    if (networkType !== 'all' && selectedNetwork) {
      params.network_type = networkType;
      params.network_name = selectedNetwork;
    }
    if (hemisphere !== 'both') {
      params.hemisphere = hemisphere;
    }
    axios.get(`${API}/subjects/${subject}/connectivity/matrix`, { params })
      .then(resp => { if (!cancelled) setMatrix(resp.data); })
      .catch(err => {
        if (!cancelled) {
          setMatrix(null);
          setMatrixError(err?.response?.data?.detail || err?.message || t('connectivityBox.loadMatrixFailed'));
        }
      })
      .finally(() => { if (!cancelled) setMatrixLoading(false); });
    return () => { cancelled = true; };
  }, [subject, selectedAtlas, selectedMethod, selectedScalar, networkType, selectedNetwork, hemisphere, scalarsData, matrixNonce]);

  // Auto-compute graph measures whenever the scope changes (metrics render on the right).
  useEffect(() => {
    if (!selectedAtlas || !selectedMethod) return;
    if (selectedMethod === 'microstructure' && !scalarsData?.scalars.find(s => s.name === selectedScalar && s.exists)) return;
    if (networkType !== 'all' && !selectedNetwork) return;
    let cancelled = false;
    setMeasuresLoading(true);
    setMeasuresError(null);
    const params: Record<string, string> = { atlas: selectedAtlas, method: selectedMethod };
    if (selectedMethod === 'microstructure') params.scalar = selectedScalar;
    if (networkType !== 'all' && selectedNetwork) { params.network_type = networkType; params.network_name = selectedNetwork; }
    if (hemisphere !== 'both') params.hemisphere = hemisphere;
    axios.get(`${API}/subjects/${subject}/connectivity/measures`, { params, timeout: 0 })
      .then(resp => { if (!cancelled) setMeasures(resp.data); })
      .catch(err => { if (!cancelled) setMeasuresError(err?.response?.data?.detail || err?.message || t('connectivityBox.computeFailed')); })
      .finally(() => { if (!cancelled) setMeasuresLoading(false); });
    return () => { cancelled = true; };
  }, [subject, selectedAtlas, selectedMethod, selectedScalar, networkType, selectedNetwork, hemisphere, scalarsData]);

  const computeMeasures = async () => {
    if (!selectedAtlas || !selectedMethod) return;
    setMeasuresLoading(true);
    setMeasuresError(null);
    setMeasures(null);
    try {
      const params: Record<string, string> = { atlas: selectedAtlas, method: selectedMethod };
      if (selectedMethod === 'microstructure') params.scalar = selectedScalar;
      if (networkType !== 'all' && selectedNetwork) {
        params.network_type = networkType;
        params.network_name = selectedNetwork;
      }
      if (hemisphere !== 'both') params.hemisphere = hemisphere;
      const resp = await axios.get(`${API}/subjects/${subject}/connectivity/measures`, { params, timeout: 0 });
      setMeasures(resp.data);
    } catch (err: any) {
      setMeasuresError(err?.response?.data?.detail || err?.message || t('connectivityBox.computeFailed'));
    } finally {
      setMeasuresLoading(false);
    }
  };

  if (loadingAtlases) {
    return (
      <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
        <Icon icon="solar:loader-bold" className="spin" width={18} /> {t('connectivityBox.loadingAtlases')}
      </div>
    );
  }

  if (error || atlases.length === 0) {
    return (
      <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
        <Icon icon="solar:info-circle-bold-duotone" width={18} />
        <div style={{ marginTop: '0.4rem' }}>
          {error || t('connectivityBox.noMatrices')}
        </div>
      </div>
    );
  }

  return (
    <div className="cbox">
      <div className="cbox__left">
      {/* Atlas */}
      <div className="network-section">
        <label className="network-label">{t('connectivityBox.atlas')}</label>
        <div className="network-atlas-pills">
          {atlases.map(a => (
            <button
              key={a.atlas_id}
              className={`network-pill ${selectedAtlas === a.atlas_id ? 'active' : ''}`}
              onClick={() => {
                setSelectedAtlas(a.atlas_id);
                setSelectedMethod(a.methods[0]?.name || null);
                setMeasures(null);
                setMeasuresError(null);
              }}
            >
              {a.atlas_id}
            </button>
          ))}
        </div>
      </div>

      {/* Method */}
      {atlas && (
        <div className="network-section">
          <label className="network-label">{t('connectivityBox.matrix')}</label>
          <div className="network-atlas-pills">
            {atlas.methods.map(m => (
              <button
                key={m.name}
                className={`network-pill ${selectedMethod === m.name ? 'active' : ''}`}
                onClick={() => setSelectedMethod(m.name)}
              >
                {m.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Microstructure scalar selector */}
      {selectedMethod === 'microstructure' && (
        <div className="network-section">
          <label className="network-label">{t('connectivityBox.scalar')}</label>
          <div className="network-atlas-pills" style={{ alignItems: 'center', gap: 6 }}>
            {scalarsData?.scalars.map(s => (
              <button
                key={s.name}
                title={s.exists ? s.label : t('connectivityBox.notComputed', { label: s.label })}
                className={`network-pill ${selectedScalar === s.name && s.exists ? 'active' : ''}`}
                style={!s.exists ? { opacity: 0.38, cursor: 'not-allowed' } : undefined}
                disabled={!s.exists}
                onClick={() => { if (s.exists) setSelectedScalar(s.name); }}
              >
                {s.label}
              </button>
            ))}
            {scalarsData && !scalarsData.scalars.every(s => s.exists) && scalarsData.can_compute && (
              <button
                className="network-pill"
                style={{ marginLeft: 4, borderStyle: 'dashed' }}
                disabled={creatingScalars}
                onClick={createScalars}
                title={t('connectivityBox.computeAllTitle')}
              >
                {creatingScalars
                  ? <><Icon icon="solar:loader-bold" className="spin" width={11} /> {t('connectivityBox.computing')}</>
                  : <><Icon icon="solar:add-circle-bold" width={11} /> {t('connectivityBox.create')}</>
                }
              </button>
            )}
            {scalarsData && !scalarsData.can_compute && !scalarsData.scalars.some(s => s.exists) && (
              <span style={{ fontSize: '0.68rem', color: 'var(--text-dim)' }}>{t('connectivityBox.noScalars')}</span>
            )}
            {scalarsError && (
              <span role="alert" style={{ fontSize: '0.68rem', color: 'var(--status-error, var(--text-muted))' }}>{scalarsError}</span>
            )}
          </div>
        </div>
      )}

      {/* Scope: full or per-network */}
      {method && (method.networks_7.length > 0 || method.networks_17.length > 0) && (
        <div className="network-section">
          <label className="network-label">{t('connectivityBox.scope')}</label>
          <div className="network-type-toggle">
            <button className={`network-type-btn ${networkType === 'all' ? 'active' : ''}`} onClick={() => setNetworkType('all')}>{t('connectivityBox.full')}</button>
            <button
              className={`network-type-btn ${networkType === '7networks' ? 'active' : ''}`}
              onClick={() => setNetworkType('7networks')}
              disabled={method.networks_7.length === 0}
            >{t('connectivityBox.yeo7')}</button>
            <button
              className={`network-type-btn ${networkType === '17networks' ? 'active' : ''}`}
              onClick={() => setNetworkType('17networks')}
              disabled={method.networks_17.length === 0}
            >{t('connectivityBox.yeo17')}</button>
          </div>
        </div>
      )}

      {networkType !== 'all' && availableNetworks.length > 0 && (
        <div className="network-section">
          <label className="network-label">{t('connectivityBox.network')}</label>
          <div className="network-list" style={{ maxHeight: 160 }}>
            {availableNetworks.map(net => (
              <button
                key={net}
                className={`network-list-item ${selectedNetwork === net ? 'active' : ''}`}
                onClick={() => setSelectedNetwork(net)}
              >
                <span className="network-list-name">{net}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Hemisphere scope */}
      <div className="network-section">
        <label className="network-label">{t('connectivityBox.hemisphere')}</label>
        <div className="network-type-toggle">
          <button className={`network-type-btn ${hemisphere === 'both' ? 'active' : ''}`} onClick={() => setHemisphere('both')}>{t('connectivityBox.both')}</button>
          <button className={`network-type-btn ${hemisphere === 'left' ? 'active' : ''}`} onClick={() => setHemisphere('left')}>{t('connectivityBox.left')}</button>
          <button className={`network-type-btn ${hemisphere === 'right' ? 'active' : ''}`} onClick={() => setHemisphere('right')}>{t('connectivityBox.right')}</button>
        </div>
      </div>

      {/* Matrix heatmap */}
      <div className="cbox__matrix">
        {matrixLoading && (
          <div className="cbox__muted">
            <Icon icon="solar:loader-bold" className="spin" width={14} /> {t('connectivityBox.loadingMatrix')}
          </div>
        )}
        {!matrixLoading && matrixError && (
          <div className="cbox__err cbox__err--callout" role="alert">
            <Icon icon="solar:danger-triangle-bold" width={13} />
            <span>{matrixError}</span>
            <button
              className="cbox__retry"
              onClick={() => { setMatrixError(null); setMatrixNonce(n => n + 1); }}
            >{t('connectivityBox.retry')}</button>
          </div>
        )}
        {!matrixLoading && matrix && matrix.matrix.length > 0 && (
          <ConnectivityHeatmap matrix={matrix.matrix} labels={matrix.labels} maxSize={300} />
        )}
      </div>
      </div>

      {/* Right: graph metrics (auto-computed) */}
      <aside className="cbox__right">
        <div className="cbox__section-label">{t('connectivityBox.graphMetrics')}</div>
        {measuresLoading ? (
          <div className="cbox__muted"><Icon icon="solar:loader-bold" className="spin" width={14} /> {t('connectivityBox.computingShort')}</div>
        ) : measuresError ? (
          <div className="cbox__err">{measuresError}</div>
        ) : measures ? (
          <>
            <div className="cbox-stat-grid">
              {Object.entries(measures.descriptive).map(([k, v]) => (
                <div key={k} className="cbox-stat">
                  <div className="cbox-stat__label">
                    <span className="cbox-stat__label-text" title={measureTitle(k)}>{measureTitle(k)}</span>
                    <MeasureInfoButton measureKey={k} />
                  </div>
                  <div className="cbox-stat__value">{formatNumber(v as number)}</div>
                </div>
              ))}
            </div>
            <div className="cbox__section-label">{t('connectivityBox.graphMeasures')}</div>
            <div className="cbox-metric-list">
              <div className="cbox-metric-head">
                <span>{t('connectivityBox.measure')}</span>
                <span>{t('connectivityBox.value')}</span>
              </div>
              {Object.entries(measures.measures).map(([k, v]) => {
                const display = Array.isArray(v)
                  ? `${formatNumber((v as number[]).reduce((a, b) => a + b, 0) / Math.max(1, (v as number[]).length))}`
                  : typeof v === 'number' ? formatNumber(v) : JSON.stringify(v);
                const sub = Array.isArray(v) ? t('connectivityBox.meanN', { n: (v as number[]).length }) : null;
                return (
                  <div key={k} className="cbox-metric">
                    <span className="cbox-metric__key">
                      <span className="cbox-metric__key-text" title={measureTitle(k)}>{measureTitle(k)}</span>
                      <MeasureInfoButton measureKey={k} />
                    </span>
                    <span className="cbox-metric__val">{display}{sub && <em>{sub}</em>}</span>
                  </div>
                );
              })}
            </div>
            <div className="cbox__note">
              <code>scil_connectivity_structural_graph_measures</code> · {measures.method}
              {measures.hemisphere ? ` · ${measures.hemisphere}` : ''}
            </div>
          </>
        ) : (
          <div className="cbox__muted">{t('connectivityBox.selectScope')}</div>
        )}
      </aside>
    </div>
  );
};

export default ConnectivityBox;
