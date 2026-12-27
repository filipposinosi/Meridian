import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import type {
  RegistrationMetric, RegistrationState, RegistrationTransform,
} from './liveRegistration';
import { useRegistrationStates } from './useLiveRegistration';
import type { LiveRegistrationController } from './liveRegistrationController';
import './RegistrationPanel.css';

export interface RegistrationPanelProps {
  states: Record<string, RegistrationState>;
  activeFile: string;
  referenceLabel?: string;
  canRerun?: (path: string) => boolean;
  onStop: (path: string) => void;
  onRerun: (path: string, opts: { transform: RegistrationTransform; metric: RegistrationMetric }) => void;
}

const MIN_LEVEL_SPAN = 40; // iterations reserved per level so the axis does not jump
const W = 280;
const H = 92;
const PAD = { l: 6, r: 6, t: 14, b: 4 };

const TRANSFORMS: RegistrationTransform[] = ['rigid', 'affine'];
const METRICS: RegistrationMetric[] = ['mi', 'ncc', 'ssd'];

const baseName = (p: string) => p.split('/').pop() || p;

// Only layers that ran a live job in this session: cached/fast-path loads have no curve to show.
const hasPanelState = (s?: RegistrationState) =>
  !!s && s.live && (s.status === 'registering' || s.status === 'registered' || s.status === 'failed');

/** Layer the panel describes: the active file if it has a live run, else a running one, else the latest live run. */
export function pickPanelPath(states: Record<string, RegistrationState>, activeFile: string): string | null {
  if (hasPanelState(states[activeFile])) return activeFile;
  const paths = Object.keys(states).filter(p => hasPanelState(states[p]));
  return paths.find(p => states[p].status === 'registering') ?? paths[paths.length - 1] ?? null;
}

/** Number of levels: the `levels` count from the level events, falling back to what has been seen. */
const levelCount = (state: RegistrationState) => Math.max(state.levels || 0, state.curves.length, 1);

/**
 * Shrink factor per level (index 0 = coarsest), read from the `level` events' `shrink`.
 * A level with no event yet is inferred from a known one: each step finer halves the shrink.
 */
function levelShrinks(state: RegistrationState, count: number): number[] {
  const known = state.curves.find(c => c.shrink > 0);
  return Array.from({ length: count }, (_, i) => {
    const c = state.curves.find(k => k.level === i);
    if (c && c.shrink > 0) return c.shrink;
    return known ? Math.max(1, Math.round(known.shrink * 2 ** (known.level - i))) : 0;
  });
}

interface Geometry {
  bands: { x0: number; x1: number; label: string; level: number }[];
  lines: { level: number; d: string; end: [number, number] | null }[];
}

function buildGeometry(state: RegistrationState): Geometry {
  const levels = levelCount(state);
  const shrinks = levelShrinks(state, levels);
  const spans: number[] = [];
  for (let i = 0; i < levels; i++) {
    const c = state.curves.find(k => k.level === i);
    const maxIter = c && c.points.length ? Math.max(...c.points.map(p => p[0])) : 0;
    spans.push(Math.max(maxIter, MIN_LEVEL_SPAN));
  }
  const total = spans.reduce((a, b) => a + b, 0);
  const innerW = W - PAD.l - PAD.r;
  const offsets: number[] = [];
  spans.reduce((acc, s, i) => { offsets[i] = acc; return acc + s; }, 0);
  const all = state.curves.flatMap(c => c.points.map(p => p[1]));
  const lo = all.length ? Math.min(...all) : 0;
  const hi = all.length ? Math.max(...all) : 1;
  const range = hi - lo || 1;
  const innerH = H - PAD.t - PAD.b;
  const px = (lvl: number, it: number) => PAD.l + ((offsets[lvl] + it) / total) * innerW;
  const py = (m: number) => PAD.t + (1 - (m - lo) / range) * innerH;

  const bands = spans.map((s, i) => ({
    x0: PAD.l + (offsets[i] / total) * innerW,
    x1: PAD.l + ((offsets[i] + s) / total) * innerW,
    label: shrinks[i] ? `${shrinks[i]}×` : '',
    level: i,
  }));
  const lines = state.curves.map(c => {
    const pts = c.points.map(([it, m]) => [px(c.level, it), py(m)] as [number, number]);
    const d = pts.map(([x, y], j) => `${j ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
    return { level: c.level, d, end: pts.length ? pts[pts.length - 1] : null };
  });
  return { bands, lines };
}

export function RegistrationPanel({ states, activeFile, referenceLabel, canRerun, onStop, onRerun }: RegistrationPanelProps) {
  const { t } = useTranslation();
  const path = pickPanelPath(states, activeFile);
  const state = path ? states[path] : undefined;

  const [dismissed, setDismissed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [transform, setTransform] = useState<RegistrationTransform>('affine');
  const [metric, setMetric] = useState<RegistrationMetric>('mi');

  // Auto-open whenever a registration starts; a dismissal lasts until the next start.
  const prevRunning = useRef<Set<string>>(new Set());
  useEffect(() => {
    const running = new Set(Object.keys(states).filter(p => states[p].status === 'registering'));
    let started = false;
    running.forEach(p => { if (!prevRunning.current.has(p)) started = true; });
    prevRunning.current = running;
    if (started) { setDismissed(false); setCollapsed(false); }
  }, [states]);

  // Follow the options of the layer being shown.
  const stateTransform = state?.transform;
  const stateMetric = state?.metric;
  useEffect(() => {
    if (stateTransform) setTransform(stateTransform);
    if (stateMetric) setMetric(stateMetric);
  }, [path, stateTransform, stateMetric]);

  const geo = useMemo(() => (state ? buildGeometry(state) : null), [state]);

  if (!path || !state || !geo || dismissed) return null;

  const running = state.status === 'registering';
  const stopped = state.status === 'failed' && !state.error;
  const failed = state.status === 'failed' && !!state.error;
  const statusLabel = running
    ? (state.stage === 'skullstrip' ? t('subjectRecap.liveReg.stageSkullstrip', { defaultValue: 'Skull-stripping' })
      : state.stage === 'init' && state.curves.length === 0 ? t('subjectRecap.liveReg.stageInit', { defaultValue: 'Initialising' })
      : t('subjectRecap.liveReg.registering', { defaultValue: 'Registering…' }))
    : failed ? t('subjectRecap.liveReg.failedShort', { defaultValue: 'Failed' })
    : stopped ? t('subjectRecap.liveReg.stopped', { defaultValue: 'Stopped' })
    : t('subjectRecap.liveReg.registeredShort', { defaultValue: 'Registered' });
  const statusKind = running ? 'running' : failed ? 'failed' : stopped ? 'stopped' : 'done';

  const currentLevel = state.curves.length ? state.level : -1;
  // A plateau tick marks a level that converged: levels behind the live one, or every level once registered.
  const converged = (lvl: number) => (running ? lvl < currentLevel : state.status === 'registered');
  const metricText = state.lastMetric == null ? '--' : state.lastMetric.toFixed(4);
  const levels = levelCount(state);
  // Before the first level event there is nothing to draw: no empty band, no "0/1".
  const awaitingLevels = !state.levels && state.curves.length === 0;
  const levelText = awaitingLevels ? '--' : running && currentLevel >= 0
    ? `${currentLevel + 1}/${levels}`
    : `${state.curves.length}/${levels}`;

  const tLabel = (k: RegistrationTransform) =>
    k === 'rigid' ? t('subjectRecap.liveReg.rigid', { defaultValue: 'Rigid' }) : t('subjectRecap.liveReg.affine', { defaultValue: 'Affine' });
  const mLabel = (k: RegistrationMetric) =>
    k === 'mi' ? t('subjectRecap.liveReg.mi', { defaultValue: 'Mutual information' })
    : k === 'ncc' ? t('subjectRecap.liveReg.ncc', { defaultValue: 'Normalised correlation' })
    : t('subjectRecap.liveReg.ssd', { defaultValue: 'Sum of squared differences' });

  return (
    <section className={`reg-panel${collapsed ? ' is-collapsed' : ''}`} aria-label={t('subjectRecap.liveReg.panelTitle', { defaultValue: 'Registration' })} data-testid="reg-panel">
      <header className="reg-panel__head">
        <button
          type="button" className="reg-panel__icon-btn"
          onClick={() => setCollapsed(c => !c)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('subjectRecap.liveReg.expand', { defaultValue: 'Expand registration panel' }) : t('subjectRecap.liveReg.collapse', { defaultValue: 'Collapse registration panel' })}
        >
          <Icon icon={collapsed ? 'solar:alt-arrow-right-linear' : 'solar:alt-arrow-down-linear'} width={12} />
        </button>
        <span className="reg-panel__files" title={`${path} → ${referenceLabel ?? ''}`}>
          <span>{baseName(path)}</span>
          <span className="reg-panel__arrow" aria-hidden="true">→</span>
          <span>{referenceLabel ? baseName(referenceLabel) : t('subjectRecap.liveReg.reference', { defaultValue: 'reference' })}</span>
        </span>
        <span className={`reg-panel__status is-${statusKind}`} data-testid="reg-status" title={state.error ?? undefined}>{statusLabel}</span>
        <button
          type="button" className="reg-panel__icon-btn"
          onClick={() => setDismissed(true)}
          aria-label={t('subjectRecap.liveReg.dismiss', { defaultValue: 'Dismiss registration panel' })}
        >
          <Icon icon="solar:close-circle-linear" width={12} />
        </button>
      </header>

      {!collapsed && (
        <div className="reg-panel__body">
          {awaitingLevels ? (
            <div className="reg-chart reg-chart--pending" data-testid="reg-pending" role="status">
              {t('subjectRecap.liveReg.stageInit', { defaultValue: 'Initialising' })}…
            </div>
          ) : (
          <svg
            className="reg-chart" viewBox={`0 0 ${W} ${H}`} role="img" data-testid="reg-chart"
            aria-label={t('subjectRecap.liveReg.chartLabel', { defaultValue: 'Registration metric per iteration' })}
          >
            <line className="reg-chart__axis" x1={PAD.l} x2={W - PAD.r} y1={H - PAD.b} y2={H - PAD.b} />
            {geo.bands.map((b, i) => (
              <g key={b.level} data-testid="reg-band">
                {i > 0 && <line className="reg-chart__rule" x1={b.x0} x2={b.x0} y1={PAD.t - 8} y2={H - PAD.b} />}
                <text className="reg-chart__tick" x={b.x0 + 3} y={PAD.t - 3}>{b.label}</text>
              </g>
            ))}
            {geo.lines.map(l => {
              const live = running && l.level === currentLevel;
              return (
                <g key={l.level}>
                  <path
                    className={`reg-chart__line ${live ? 'is-live' : 'is-done'}`}
                    d={l.d} data-testid="reg-line" data-level={l.level} data-live={live ? 'true' : 'false'}
                  />
                  {live && l.end && <circle className="reg-chart__head" cx={l.end[0]} cy={l.end[1]} r={2.5} data-testid="reg-head" />}
                  {converged(l.level) && l.end && (
                    <line className="reg-chart__plateau" x1={l.end[0]} x2={l.end[0]} y1={l.end[1] - 4} y2={l.end[1] + 4} data-testid="reg-plateau" />
                  )}
                </g>
              );
            })}
          </svg>
          )}

          <dl className="reg-readouts">
            <div><dt>{t('subjectRecap.liveReg.level', { defaultValue: 'Level' })}</dt><dd data-testid="reg-level">{levelText}</dd></div>
            <div><dt>{t('subjectRecap.liveReg.iteration', { defaultValue: 'Iter' })}</dt><dd data-testid="reg-iter">{state.curves.length ? state.iteration : '--'}</dd></div>
            <div><dt>{t('subjectRecap.liveReg.metricValue', { defaultValue: 'Metric' })}</dt><dd data-testid="reg-metric">{metricText}</dd></div>
          </dl>

          <div className="reg-controls">
            <div className="reg-seg" role="radiogroup" aria-label={t('subjectRecap.liveReg.transform', { defaultValue: 'Transform' })}>
              {TRANSFORMS.map(k => (
                <button key={k} type="button" role="radio" aria-checked={transform === k}
                  className={transform === k ? 'is-on' : ''} onClick={() => setTransform(k)}>{tLabel(k)}</button>
              ))}
            </div>
            <div className="reg-seg" role="radiogroup" aria-label={t('subjectRecap.liveReg.metric', { defaultValue: 'Metric' })}>
              {METRICS.map(k => (
                <button key={k} type="button" role="radio" aria-checked={metric === k} title={mLabel(k)}
                  aria-label={mLabel(k)} className={metric === k ? 'is-on' : ''} onClick={() => setMetric(k)}>{k.toUpperCase()}</button>
              ))}
            </div>
            <div className="reg-actions">
              {running && (
                <button type="button" className="reg-btn" onClick={() => onStop(path)}>
                  {t('subjectRecap.liveReg.stop', { defaultValue: 'Stop' })}
                </button>
              )}
              <button type="button" className="reg-btn reg-btn--primary" disabled={canRerun ? !canRerun(path) : false} onClick={() => onRerun(path, { transform, metric })}>
                {t('subjectRecap.liveReg.rerun', { defaultValue: 'Re-run' })}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** Panel wired to the controller's per-frame store, so only it (not the host) re-renders per iteration. */
export function ConnectedRegistrationPanel({ controller, ...rest }: Omit<RegistrationPanelProps, 'states'> & { controller: LiveRegistrationController }) {
  const states = useRegistrationStates(controller);
  return <RegistrationPanel states={states} {...rest} />;
}
