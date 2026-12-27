import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { formatNumber } from './ConnectivityBox';
import { formatNumber as fmt } from '../lib/format';
import { API_BASE as API } from '../lib/apiBase';
import { useTranslation } from '../locales/useTranslation';
import './SurgicalComparison.css';

// ── Types ────────────────────────────────────────────────────────────────────

interface ResectionPlan {
  name: string;
  maskPath: string;
  historyPath: string;
  volumePath: string;
}

export interface LesionMask {
  name: string;
  path: string;
}

type MaskRef =
  | { kind: 'plan'; name: string }
  | { kind: 'lesion'; name: string; path: string };

interface TractImpact {
  name: string;
  original_count: number;
  resected_count: number;
  pct_removed: number;
}

interface AtlasInfo {
  atlas_id: string;
  methods: Array<{ name: string; networks_7: string[]; networks_17: string[] }>;
}

interface MatrixResp {
  matrix: number[][];
  labels: string[];
}

interface ScalarInfo {
  name: string;
  label: string;
  exists: boolean;
}

interface MicrostructureScalarsResp {
  scalars: ScalarInfo[];
  can_compute: boolean;
}

interface ScopeState {
  atlas: string | null;
  method: string | null;
  scalar: string;
  networkType: 'all' | '7networks' | '17networks';
  network: string | null;
  hemisphere: 'both' | 'left' | 'right';
}

// ── Delta heatmap ─────────────────────────────────────────────────────────────

const DeltaHeatmap: React.FC<{
  baseline: number[][];
  post: number[][];
  labels: string[];
  maxSize?: number;
}> = ({ baseline, post, labels, maxSize = 280 }) => {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ i: number; j: number; base: number; after: number } | null>(null);

  const { delta, maxLoss } = useMemo(() => {
    const d = baseline.map((row, i) =>
      row.map((v, j) => v - (post[i]?.[j] ?? v)),
    );
    let m = 0;
    for (const row of d) for (const v of row) if (v > m) m = v;
    return { delta: d, maxLoss: m };
  }, [baseline, post]);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const n = delta.length;
    if (n === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const size = maxSize;
    const cell = size / n;
    const gap = n > 60 ? 0.5 : 1;
    cvs.width = Math.round(size * dpr);
    cvs.height = Math.round(size * dpr);
    const ctx = cvs.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const t = maxLoss > 0 ? Math.min(1, (delta[i][j] ?? 0) / maxLoss) : 0;
        const r = Math.round(250 - t * 65);
        const g = Math.round(248 - t * 220);
        const b = Math.round(243 - t * 215);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        const x = Math.round(j * cell);
        const y = Math.round(i * cell);
        ctx.fillRect(x, y, Math.max(1, Math.round((j + 1) * cell - gap) - x), Math.max(1, Math.round((i + 1) * cell - gap) - y));
      }
    }
  }, [delta, maxLoss, maxSize]);

  const handleMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const n = delta.length;
    const j = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * n)));
    const i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientY - rect.top) / rect.height) * n)));
    setHover({ i, j, base: baseline[i]?.[j] ?? 0, after: post[i]?.[j] ?? 0 });
  };

  return (
    <div className="sc-delta">
      <div className="sc-delta__canvas-wrap">
        <canvas
          ref={canvasRef}
          className="sc-delta__canvas"
          onMouseMove={handleMove}
          onMouseLeave={() => setHover(null)}
          tabIndex={0}
          onFocus={() => setHover(h => h ?? (delta.length ? { i: 0, j: 0, base: baseline[0]?.[0] ?? 0, after: post[0]?.[0] ?? 0 } : null))}
          onBlur={() => setHover(null)}
          onKeyDown={(e) => {
            const n = delta.length;
            const d: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
            const step = d[e.key];
            if (!n || !step) return;
            e.preventDefault();
            setHover(h => {
              const i = Math.min(n - 1, Math.max(0, (h?.i ?? 0) + step[0]));
              const j = Math.min(n - 1, Math.max(0, (h?.j ?? 0) + step[1]));
              return { i, j, base: baseline[i]?.[j] ?? 0, after: post[i]?.[j] ?? 0 };
            });
          }}
          role="img"
          aria-label={t('surgicalComparison.heatmapAria')}
        />
      </div>
      <div className="sc-delta__tip">
        {hover ? (
          <span>
            <strong>{labels[hover.i] || `#${hover.i + 1}`}</strong>
            {' ↔ '}
            <strong>{labels[hover.j] || `#${hover.j + 1}`}</strong>
            {' · '}
            {t('surgicalComparison.beforeAfter', {
              before: formatNumber(hover.base),
              after: formatNumber(hover.after),
              delta: formatNumber(hover.after - hover.base),
            })}
          </span>
        ) : (
          <span>{t('surgicalComparison.summaryMaxLoss', { n: delta.length, max: formatNumber(maxLoss) })}</span>
        )}
      </div>
      <div className="sc-legend">
        <span className="sc-legend__swatch sc-legend__swatch--zero" />
        <span className="sc-legend__label">{t('surgicalComparison.preserved')}</span>
        <span className="sc-legend__swatch sc-legend__swatch--full" />
        <span className="sc-legend__label">{t('surgicalComparison.disconnected')}</span>
      </div>
    </div>
  );
};

// ── Shared scope controls ────────────────────────────────────────────────��────

const ScopeBar: React.FC<{
  atlases: AtlasInfo[];
  scope: ScopeState;
  onChange: (s: ScopeState) => void;
  scalarsData: MicrostructureScalarsResp | null;
  creatingScalars: boolean;
  onCreateScalars: () => void;
}> = ({ atlases, scope, onChange, scalarsData, creatingScalars, onCreateScalars }) => {
  const { t } = useTranslation();
  const atlas = atlases.find(a => a.atlas_id === scope.atlas) ?? null;
  const method = atlas?.methods.find(m => m.name === scope.method) ?? null;
  const nets = scope.networkType === '7networks'
    ? (method?.networks_7 ?? [])
    : (method?.networks_17 ?? []);

  return (
    <div className="sc-scope-bar">
      <div className="sc-scope-row">
        <span className="sc-scope-label">{t('surgicalComparison.atlas')}</span>
        <div className="sc-pills">
          {atlases.map(a => (
            <button
              key={a.atlas_id}
              className={`sc-pill${scope.atlas === a.atlas_id ? ' active' : ''}`}
              onClick={() => onChange({ ...scope, atlas: a.atlas_id, method: a.methods[0]?.name ?? null, networkType: 'all', network: null })}
            >{a.atlas_id}</button>
          ))}
        </div>
      </div>

      {atlas && (
        <div className="sc-scope-row">
          <span className="sc-scope-label">{t('surgicalComparison.matrix')}</span>
          <div className="sc-pills">
            {atlas.methods.map(m => (
              <button
                key={m.name}
                className={`sc-pill${scope.method === m.name ? ' active' : ''}`}
                onClick={() => onChange({ ...scope, method: m.name })}
              >{m.name}</button>
            ))}
          </div>
        </div>
      )}

      {scope.method === 'microstructure' && (
        <div className="sc-scope-row">
          <span className="sc-scope-label">{t('surgicalComparison.scalar')}</span>
          <div className="sc-pills" style={{ alignItems: 'center', gap: 6 }}>
            {scalarsData?.scalars.map(s => (
              <button
                key={s.name}
                className={`sc-pill${scope.scalar === s.name && s.exists ? ' active' : ''}`}
                style={!s.exists ? { opacity: 0.38, cursor: 'not-allowed' } : undefined}
                disabled={!s.exists}
                title={s.exists ? s.label : t('surgicalComparison.notComputed', { label: s.label })}
                onClick={() => { if (s.exists) onChange({ ...scope, scalar: s.name }); }}
              >{s.label}</button>
            ))}
            {scalarsData && !scalarsData.scalars.every(s => s.exists) && scalarsData.can_compute && (
              <button
                className="sc-pill"
                style={{ borderStyle: 'dashed' }}
                disabled={creatingScalars}
                onClick={onCreateScalars}
                title={t('surgicalComparison.computeAllTitle')}
              >
                {creatingScalars
                  ? <><Icon icon="solar:loader-bold" className="spin" width={11} /> {t('surgicalComparison.computing')}</>
                  : <><Icon icon="solar:add-circle-bold" width={11} /> {t('surgicalComparison.create')}</>
                }
              </button>
            )}
          </div>
        </div>
      )}

      {method && (method.networks_7.length > 0 || method.networks_17.length > 0) && (
        <div className="sc-scope-row">
          <span className="sc-scope-label">{t('surgicalComparison.scope')}</span>
          <div className="sc-pills">
            <button
              className={`sc-pill${scope.networkType === 'all' ? ' active' : ''}`}
              onClick={() => onChange({ ...scope, networkType: 'all', network: null })}
            >{t('surgicalComparison.full')}</button>
            <button
              className={`sc-pill${scope.networkType === '7networks' ? ' active' : ''}`}
              disabled={method.networks_7.length === 0}
              onClick={() => onChange({ ...scope, networkType: '7networks', network: method.networks_7[0] ?? null })}
            >7</button>
            <button
              className={`sc-pill${scope.networkType === '17networks' ? ' active' : ''}`}
              disabled={method.networks_17.length === 0}
              onClick={() => onChange({ ...scope, networkType: '17networks', network: method.networks_17[0] ?? null })}
            >17</button>
          </div>
        </div>
      )}

      {scope.networkType !== 'all' && nets.length > 0 && (
        <div className="sc-scope-row sc-scope-row--nets">
          <span className="sc-scope-label">{t('surgicalComparison.network')}</span>
          <div className="sc-net-list">
            {nets.map(n => (
              <button
                key={n}
                className={`sc-net-item${scope.network === n ? ' active' : ''}`}
                onClick={() => onChange({ ...scope, network: n })}
              >{n}</button>
            ))}
          </div>
        </div>
      )}

      <div className="sc-scope-row">
        <span className="sc-scope-label">{t('surgicalComparison.side')}</span>
        <div className="sc-pills">
          {(['both', 'left', 'right'] as const).map(h => (
            <button
              key={h}
              className={`sc-pill${scope.hemisphere === h ? ' active' : ''}`}
              onClick={() => onChange({ ...scope, hemisphere: h })}
            >{t(`surgicalComparison.${h}`)}</button>
          ))}
        </div>
      </div>
    </div>
  );
};

// ── Slot panel ────────────────────────────────────────────────────────────────

const SlotPanel: React.FC<{
  slot: 'a' | 'b';
  plans: ResectionPlan[];
  lesionMasks: LesionMask[];
  selected: MaskRef | null;
  onSelect: (ref: MaskRef | null) => void;
  subject: string;
  scope: ScopeState;
}> = ({ slot, plans, lesionMasks, selected, onSelect, subject, scope }) => {
  const { t } = useTranslation();
  const [tracts, setTracts] = useState<TractImpact[] | null>(null);
  const [tractsLoading, setTractsLoading] = useState(false);
  const [impactError, setImpactError] = useState<string | null>(null);
  const [impactNonce, setImpactNonce] = useState(0);
  const [baseline, setBaseline] = useState<MatrixResp | null>(null);
  const [post, setPost] = useState<MatrixResp | null>(null);
  const [matLoading, setMatLoading] = useState(false);
  const [matError, setMatError] = useState<string | null>(null);

  // Tract impact
  useEffect(() => {
    if (!selected) { setTracts(null); setImpactError(null); return; }
    let cancelled = false;
    setTractsLoading(true);
    setImpactError(null);
    const req = selected.kind === 'plan'
      ? axios.get(`${API}/subjects/${subject}/resection-plans/${encodeURIComponent(selected.name)}/tract-impact`)
      : axios.get(`${API}/subjects/${subject}/mask-tract-impact`, { params: { mask_path: selected.path } });
    req
      .then(r => { if (!cancelled) setTracts(r.data?.tracts ?? []); })
      .catch(err => {
        if (!cancelled) {
          setTracts(null);
          setImpactError(err?.response?.data?.detail ?? t('surgicalComparison.impactFailed'));
        }
      })
      .finally(() => { if (!cancelled) setTractsLoading(false); });
    return () => { cancelled = true; };
  }, [subject, selected, impactNonce]);

  // Connectivity matrices
  useEffect(() => {
    if (!selected || !scope.atlas || !scope.method) { setBaseline(null); setPost(null); return; }
    if (scope.networkType !== 'all' && !scope.network) return;
    let cancelled = false;
    setMatLoading(true);
    setMatError(null);
    const params: Record<string, string> = { atlas: scope.atlas, method: scope.method };
    if (scope.method === 'microstructure') params.scalar = scope.scalar;
    if (scope.networkType !== 'all' && scope.network) {
      params.network_type = scope.networkType;
      params.network_name = scope.network;
    }
    if (scope.hemisphere !== 'both') params.hemisphere = scope.hemisphere;

    const postReq = selected.kind === 'plan'
      ? axios.get(`${API}/subjects/${subject}/resection-plans/${encodeURIComponent(selected.name)}/connectivity/matrix`, { params })
      : axios.get(`${API}/subjects/${subject}/mask-connectivity/matrix`, { params: { ...params, mask_path: selected.path } });

    Promise.all([
      axios.get(`${API}/subjects/${subject}/connectivity/matrix/from-tractogram`, { params }),
      postReq,
    ]).then(([b, p]) => {
      if (!cancelled) { setBaseline(b.data); setPost(p.data); }
    }).catch(err => {
      if (!cancelled) {
        setBaseline(null);
        setPost(null);
        setMatError(err?.response?.data?.detail ?? t('surgicalComparison.deltaUnavailable'));
      }
    }).finally(() => { if (!cancelled) setMatLoading(false); });
    return () => { cancelled = true; };
  }, [subject, selected, scope]);

  const affected = useMemo(
    () => (tracts ?? []).filter(x => x.pct_removed > 0).sort((a, b) => b.pct_removed - a.pct_removed),
    [tracts],
  );

  const hasPlans = plans.length > 0;
  const hasLesions = lesionMasks.length > 0;

  return (
    <div className={`sc-panel sc-panel--${slot}`}>
      <div className="sc-panel__head">
        <span className={`sc-panel__dot sc-panel__dot--${slot}${selected?.kind === 'lesion' ? ' sc-panel__dot--lesion' : ''}`} aria-hidden />
        <span className="sc-panel__letter">{slot.toUpperCase()}</span>
        <span className="sc-plan-select-wrap">
          <select
            className="sc-plan-select"
            value={selected ? `${selected.kind}:${selected.kind === 'plan' ? selected.name : selected.path}` : ''}
            onChange={e => {
              const val = e.target.value;
              if (!val) { onSelect(null); return; }
              const [kind, ...rest] = val.split(':');
              const payload = rest.join(':');
              if (kind === 'plan') {
                onSelect({ kind: 'plan', name: payload });
              } else {
                const mask = lesionMasks.find(m => m.path === payload);
                if (mask) onSelect({ kind: 'lesion', name: mask.name, path: mask.path });
              }
            }}
            aria-label={t('surgicalComparison.slotAria', { slot: slot.toUpperCase() })}
          >
            <option value="">{t('surgicalComparison.selectPlaceholder')}</option>
            {hasPlans ? (
              <optgroup label={t('surgicalComparison.resectionPlans')}>
                {plans.map(p => <option key={p.name} value={`plan:${p.name}`}>{p.name}</option>)}
              </optgroup>
            ) : (
              <option value="" disabled>{t('surgicalComparison.noPlansYet')}</option>
            )}
            {hasLesions && (
              <optgroup label={t('surgicalComparison.lesionMasks')}>
                {lesionMasks.map(m => <option key={m.path} value={`lesion:${m.path}`}>{m.name}</option>)}
              </optgroup>
            )}
          </select>
          <span className="sc-plan-select__chevron" aria-hidden />
        </span>
        {selected?.kind === 'lesion' && (
          <span className="sc-lesion-badge">
            <Icon icon="solar:danger-triangle-bold-duotone" width={11} />
            {t('surgicalComparison.lesionBadge')}
          </span>
        )}
      </div>

      {!selected ? (
        <div className="sc-panel__empty">
          <Icon icon="solar:health-bold-duotone" width={24} className="sc-panel__empty-icon" />
          <p>{t('surgicalComparison.selectPrompt')}</p>
        </div>
      ) : (
        <div className="sc-panel__body">

          {/* Tracts */}
          <section className="sc-sub">
            <h3 className="sc-sub__head">
              {selected.kind === 'lesion' ? t('surgicalComparison.tractsLesion') : t('surgicalComparison.tractsResected')}
            </h3>
            {tractsLoading ? (
              <p className="sc-hint sc-hint--loading"><Icon icon="solar:loader-bold" className="spin" width={13} /> {t('surgicalComparison.computingImpact')}</p>
            ) : impactError ? (
              <div className="sc-err sc-err--callout" role="alert">
                <Icon icon="solar:danger-triangle-bold" width={13} />
                <span>{impactError} {t('surgicalComparison.noImpactData')}</span>
                <button
                  className="sc-retry"
                  onClick={() => { setImpactError(null); setImpactNonce(n => n + 1); }}
                >{t('surgicalComparison.retry')}</button>
              </div>
            ) : affected.length === 0 ? (
              <p className="sc-hint">{tracts === null ? t('surgicalComparison.noTractData') : selected.kind === 'lesion' ? t('surgicalComparison.noStreamlinesLesion') : t('surgicalComparison.noStreamlinesPlan')}</p>
            ) : (
              <div className="sc-tract-list">
                {affected.map(tr => (
                  <div key={tr.name} className="sc-tract-row">
                    <span className="sc-tract-name" title={tr.name}>{tr.name}</span>
                    <div className="sc-tract-track">
                      <div className="sc-tract-fill" style={{ transform: `scaleX(${Math.max(Math.min(100, tr.pct_removed) / 100, 0.02)})` }} />
                    </div>
                    <span className="sc-tract-pct lat-mono">{fmt(tr.pct_removed, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}<span className="sc-tract-unit">%</span></span>
                    <span className="sc-tract-counts lat-mono">
                      {fmt(tr.resected_count, {}, '0')}<span className="sc-tract-sep">/</span>{fmt(tr.original_count, {}, '0')}
                    </span>
                  </div>
                ))}
                <p className="sc-tract-summary">{t('surgicalComparison.bundlesAffected', { count: affected.length })}</p>
              </div>
            )}
          </section>

          {/* Connectivity delta */}
          <section className="sc-sub">
            <h3 className="sc-sub__head">{t('surgicalComparison.disconnectionIndex')}</h3>
            {matLoading ? (
              <p className="sc-hint sc-hint--loading"><Icon icon="solar:loader-bold" className="spin" width={13} /> {t('surgicalComparison.computingDelta')}</p>
            ) : matError ? (
              <p className="sc-err">{matError}</p>
            ) : baseline && post ? (
              <DeltaHeatmap baseline={baseline.matrix} post={post.matrix} labels={baseline.labels} maxSize={280} />
            ) : (
              <p className="sc-hint">{t('surgicalComparison.selectScopeHint')}</p>
            )}
          </section>

        </div>
      )}
    </div>
  );
};

// ── Root ──────────────────────────────────────────────────────────────────────

const SurgicalComparison: React.FC<{ subject: string; lesionMasks?: LesionMask[] }> = ({ subject, lesionMasks = [] }) => {
  const { t } = useTranslation();
  const [loadError, setLoadError] = useState(false);
  const [loadNonce, setLoadNonce] = useState(0);
  const [scalarsError, setScalarsError] = useState(false);
  const [plans, setPlans] = useState<ResectionPlan[]>([]);
  const [atlases, setAtlases] = useState<AtlasInfo[]>([]);
  const [slotA, setSlotA] = useState<MaskRef | null>(null);
  const [slotB, setSlotB] = useState<MaskRef | null>(null);
  const [scope, setScope] = useState<ScopeState>({
    atlas: null, method: null, scalar: 'fa', networkType: 'all', network: null, hemisphere: 'both',
  });
  const [scalarsData, setScalarsData] = useState<MicrostructureScalarsResp | null>(null);
  const [creatingScalars, setCreatingScalars] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    axios.get(`${API}/subjects/${subject}/resection-plans`)
      .then(r => { if (!cancelled) setPlans(r.data ?? []); })
      .catch((e) => {
        console.warn('[SurgicalComparison] failed to load resection plans', e);
        if (!cancelled) setLoadError(true);
      });
    axios.get(`${API}/subjects/${subject}/connectivity/atlases`)
      .then(r => {
        if (!cancelled) {
          const data: AtlasInfo[] = r.data?.atlases ?? [];
          setAtlases(data);
          if (data.length > 0) {
            setScope(s => ({
              ...s,
              atlas: s.atlas ?? data[0].atlas_id,
              method: s.method ?? (data[0].methods[0]?.name ?? null),
            }));
          }
        }
      })
      .catch((e) => {
        console.warn('[SurgicalComparison] failed to load connectivity atlases', e);
        if (!cancelled) setLoadError(true);
      });
    return () => { cancelled = true; };
  }, [subject, loadNonce]);

  useEffect(() => {
    if (scope.method !== 'microstructure') { setScalarsData(null); setScalarsError(false); return; }
    let cancelled = false;
    setScalarsError(false);
    axios.get(`${API}/subjects/${subject}/connectivity/microstructure-scalars`)
      .then(r => { if (!cancelled) setScalarsData(r.data); })
      .catch((e) => {
        console.warn('[SurgicalComparison] failed to load microstructure scalars', e);
        if (!cancelled) setScalarsError(true);
      });
    return () => { cancelled = true; };
  }, [subject, scope.method]);

  const createScalars = async () => {
    setCreatingScalars(true);
    setScalarsError(false);
    try {
      await axios.post(`${API}/subjects/${subject}/connectivity/microstructure-scalars/create`);
      const r = await axios.get(`${API}/subjects/${subject}/connectivity/microstructure-scalars`);
      setScalarsData(r.data);
      const firstAvail = r.data?.scalars?.find((s: ScalarInfo) => s.exists)?.name;
      if (firstAvail) setScope(s => ({ ...s, scalar: firstAvail }));
    } catch (e) {
      console.warn('[SurgicalComparison] creating microstructure scalars failed', e);
      setScalarsError(true);
    }
    finally { setCreatingScalars(false); }
  };

  const hasItems = plans.length > 0 || lesionMasks.length > 0;

  if (!hasItems) {
    return (
      <div className="sc-root-empty">
        <Icon icon="solar:health-bold-duotone" width={18} />
        <span>{loadError ? t('surgicalComparison.loadFailed') : t('surgicalComparison.noItems')}</span>
        {loadError && (
          <button className="sc-retry" onClick={() => setLoadNonce(n => n + 1)}>{t('surgicalComparison.retry')}</button>
        )}
      </div>
    );
  }

  return (
    <div className="sc-root">
      {(loadError || scalarsError) && (
        <div className="sc-err sc-err--callout" role="alert">
          <Icon icon="solar:danger-triangle-bold" width={13} />
          <span>{loadError ? t('surgicalComparison.loadFailed') : t('surgicalComparison.scalarsFailed')}</span>
          {loadError && (
            <button className="sc-retry" onClick={() => setLoadNonce(n => n + 1)}>{t('surgicalComparison.retry')}</button>
          )}
        </div>
      )}
      {atlases.length > 0 && (
        <ScopeBar
          atlases={atlases}
          scope={scope}
          onChange={setScope}
          scalarsData={scalarsData}
          creatingScalars={creatingScalars}
          onCreateScalars={createScalars}
        />
      )}
      <div className="sc-panels">
        <SlotPanel slot="a" plans={plans} lesionMasks={lesionMasks} selected={slotA} onSelect={setSlotA} subject={subject} scope={scope} />
        <div className="sc-panels__divider" aria-hidden />
        <SlotPanel slot="b" plans={plans} lesionMasks={lesionMasks} selected={slotB} onSelect={setSlotB} subject={subject} scope={scope} />
      </div>
    </div>
  );
};

export default SurgicalComparison;
