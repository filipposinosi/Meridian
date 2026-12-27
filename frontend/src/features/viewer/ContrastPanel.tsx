import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { detectModality, volumeStats, type Modality, type VolumeStats } from './modality';
import {
  activePreset, buildHistogram, displayShift, formatValue, fromFraction, levelWidth, presetDetail, presetsFor, presetWindow, ticksFor, toFraction,
  windowFromLevelWidth,
} from './contrastWindows';
import { canLayerHaveTissue, getLayerTissue } from './renderPresets';
import * as tissueMod from './tissue';
import * as cineMod from '../../lib/cineProgram';
import { TransferFunctionEditor } from './TransferFunctionEditor';
import './ContrastPanel.css';

export interface ContrastPanelProps {
  nv: any;
  volume: any;
  path: string;
  subject: string;
  name: string;
  /** Window as fractions of range. */
  low: number;
  high: number;
  range: { min: number; max: number };
  onWindow: (low: number, high: number) => void;
  onReset: () => void;
  planningSafe: boolean;
  tissueEnabled: boolean;
}

const MODALITIES: Array<[Modality, string]> = [['ct', 'CT'], ['t1', 'T1'], ['t1c', 'T1c'], ['t2', 'T2'], ['flair', 'FLAIR']];
const MIN_GAP = 0.01;
const W = 276, H = 72;
const HIST_BINS = 128;

/** Numeric field that commits on Enter / blur and re-syncs when the value changes elsewhere. */
const NumField: React.FC<{ value: number; label: string; onCommit: (v: number) => void }> = ({ value, label, onCommit }) => {
  const [text, setText] = useState(formatValue(value));
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) setText(formatValue(value)); }, [value]);
  const commit = () => {
    editing.current = false;
    const v = parseFloat(text);
    if (Number.isFinite(v)) onCommit(v); else setText(formatValue(value));
  };
  return (
    <input
      className="cp-num"
      type="text"
      inputMode="decimal"
      aria-label={label}
      value={text}
      onFocus={e => { editing.current = true; e.currentTarget.select(); }}
      onChange={e => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') { commit(); (e.currentTarget as HTMLInputElement).blur(); }
        else if (e.key === 'Escape') { editing.current = false; setText(formatValue(value)); (e.currentTarget as HTMLInputElement).blur(); }
      }}
    />
  );
};

export const ContrastPanel: React.FC<ContrastPanelProps> = ({
  nv, volume, path, subject, name, low, high, range, onWindow, onReset, planningSafe, tissueEnabled,
}) => {
  const { t } = useTranslation();
  const [, bump] = useState(0);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const info = useMemo(() => { try { return detectModality(volume); } catch { return null; } }, [volume]);
  const modality: Modality = info?.modality ?? 'mri';
  const stats = useMemo<VolumeStats | null>(() => { try { return modality === 'label' ? null : volumeStats(volume); } catch { return null; } }, [volume, modality]);
  const shift = displayShift(!!info?.zeroBasedCT);
  const presets = useMemo(() => presetsFor(modality, name), [modality, name]);
  const hist = useMemo(() => (stats ? buildHistogram(stats, range, HIST_BINS) : []), [stats, range.min, range.max]);
  const ticks = useMemo(() => ticksFor(modality, range, shift, stats), [modality, range.min, range.max, shift, stats]);
  const active = activePreset(presets, low, high, range, shift, stats);

  const lo = fromFraction(low, range);
  const hi = fromFraction(high, range);
  const { level, width } = levelWidth({ lo: lo + shift, hi: hi + shift });
  const dMin = range.min + shift, dMax = range.max + shift;
  const span = Math.max(range.max - range.min, 1e-9);
  const integerish = !!stats?.integer || span > 200;
  const step = integerish ? 1 : span / 1000;
  const unit = modality === 'ct' ? t('viewer.contrast.unitHu') : '';
  const isLabel = modality === 'label';

  const applyWindow = useCallback((newLow: number, newHigh: number) => {
    onWindow(newLow, newHigh);
    if (nv && volume?.id !== undefined) {
      try {
        (tissueMod as Record<string, any>)['setTissueContrastWindow']?.(nv, volume.id, { low: newLow, high: newHigh });
        (cineMod as any).refreshCineLayers?.(nv);
      } catch { /* best-effort */ }
    }
  }, [onWindow, nv, volume]);

  const setRaw = useCallback((rawLo: number, rawHi: number) => {
    const a = toFraction(rawLo, range), b = toFraction(rawHi, range);
    const l = Math.min(a, 1 - MIN_GAP), h = Math.max(b, l + MIN_GAP);
    applyWindow(Math.max(0, l), Math.min(1, h));
  }, [applyWindow, range.min, range.max]);

  const applyPreset = useCallback((i: number) => {
    const p = presets[i];
    if (!p) return;
    const w = presetWindow(p, range, shift, stats);
    setRaw(w.lo, w.hi);
  }, [presets, range.min, range.max, shift, stats, setRaw]);

  // Number keys 1..n apply presets while the panel is mounted (ignored while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      const n = parseInt(e.key, 10);
      if (n >= 1 && n <= presets.length) { e.preventDefault(); applyPreset(n - 1); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [presets, applyPreset]);

  // Pointer drag on the histogram: low handle, high handle, or the window body (moves the level).
  const drag = useRef<{ kind: 'low' | 'high' | 'body'; startX: number; lo: number; hi: number } | null>(null);
  const fracAt = (clientX: number): number => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || r.width === 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };
  const onDown = (kind: 'low' | 'high' | 'body') => (e: React.PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    drag.current = { kind, startX: e.clientX, lo: low, hi: high };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === 'low') { const f = Math.min(fracAt(e.clientX), d.hi - MIN_GAP); applyWindow(Math.max(0, f), d.hi); }
    else if (d.kind === 'high') { const f = Math.max(fracAt(e.clientX), d.lo + MIN_GAP); applyWindow(d.lo, Math.min(1, f)); }
    else {
      const r = svgRef.current?.getBoundingClientRect();
      const dx = r && r.width ? (e.clientX - d.startX) / r.width : 0;
      const w = d.hi - d.lo;
      const l = Math.min(1 - w, Math.max(0, d.lo + dx));
      applyWindow(l, l + w);
    }
  };
  const onUp = () => { drag.current = null; };
  const onHandleKey = (kind: 'low' | 'high') => (e: React.KeyboardEvent) => {
    const dir = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    const d = dir * (e.shiftKey ? 0.05 : 0.005);
    if (kind === 'low') applyWindow(Math.min(Math.max(0, low + d), high - MIN_GAP), high);
    else applyWindow(low, Math.max(Math.min(1, high + d), low + MIN_GAP));
  };

  const setLevel = (v: number) => { const w = windowFromLevelWidth(v - shift, hi - lo, { lo: range.min, hi: range.max }, span * MIN_GAP); setRaw(w.lo, w.hi); };
  const setWidth = (v: number) => { const w = windowFromLevelWidth((lo + hi) / 2, v, { lo: range.min, hi: range.max }, span * MIN_GAP); setRaw(w.lo, w.hi); };

  const handleReset = () => {
    if (nv && volume?.id !== undefined) {
      try {
        (tissueMod as Record<string, any>)['setTissueContrastWindow']?.(nv, volume.id, null);
        (cineMod as any).refreshCineLayers?.(nv);
      } catch { /* best-effort */ }
    }
    onReset();
  };

  const inverted = !!volume?.colormapInvert;
  const toggleInvert = () => {
    volume.colormapInvert = !volume.colormapInvert;
    try { nv?.updateGLVolume?.(); } catch { /* best-effort */ }
    try { nv?.drawScene?.(); } catch { /* best-effort */ }
    try { (cineMod as any).refreshCineLayers?.(nv); } catch { /* best-effort */ }
    bump(n => n + 1);
  };

  // --- 3D tissue ---
  const tissue = !planningSafe && tissueEnabled && !isLabel && canLayerHaveTissue(nv, volume) ? getLayerTissue(nv, volume.id) : null;
  const modName = (m: string) => t(`viewer.tissue.modalityName.${m}`);

  const x = (f: number) => f * W;
  const pct = (v: number, lo_: number, hi_: number) => `${Math.max(0, Math.min(100, ((v - lo_) / Math.max(hi_ - lo_, 1e-9)) * 100)).toFixed(2)}%`;
  const { curve, line: curveLine } = useMemo(() => {
    const n = hist.length;
    if (!n) return { curve: '', line: '' };
    const sm = hist.map((_, i) => (hist[Math.max(0, i - 1)] + 2 * hist[i] + hist[Math.min(n - 1, i + 1)]) / 4);
    const pts = sm.map((v, i) => [((i + 0.5) / n) * W, H - 3 - v * (H - 10)] as [number, number]);
    let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
    for (let i = 1; i < pts.length; i++) {
      const mx = (pts[i - 1][0] + pts[i][0]) / 2, my = (pts[i - 1][1] + pts[i][1]) / 2;
      d += ` Q${pts[i - 1][0].toFixed(2)} ${pts[i - 1][1].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
    }
    d += ` L${pts[n - 1][0].toFixed(2)} ${pts[n - 1][1].toFixed(2)}`;
    return { curve: `${d} L${pts[n - 1][0].toFixed(2)} ${H} L${pts[0][0].toFixed(2)} ${H} Z`, line: d };
  }, [hist]);
  const uid = useId().replace(/:/g, '');
  const tickLabel = (tk: { labelKey: string; value: number }, i: number): string => (modality === 'ct' ? t(tk.labelKey) : formatValue(tk.value));
  const visibleTicks = ticks.filter(tk => modality === 'ct' || !tk.labelKey.endsWith('median') || (tk.at > 0.2 && tk.at < 0.8));
  const handle = (kind: 'low' | 'high', f: number, val: number) => (
    <g key={kind}>
      <rect
        className="cp-hit" x={x(f) - 6} y={0} width={12} height={H}
        onPointerDown={onDown(kind)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      />
      <rect className="cp-handle" x={x(f) - 0.75} y={0} width={1.5} height={H} />
      <rect className="cp-grip" x={x(f) - 4} y={H / 2 - 7} width={8} height={14} rx={3} />
      <rect
        className="cp-focus" x={x(f) - 6} y={0} width={12} height={H} rx={3}
        role="slider" tabIndex={0}
        aria-label={t(kind === 'low' ? 'viewer.contrast.windowLow' : 'viewer.contrast.windowHigh')}
        aria-valuemin={dMin} aria-valuemax={dMax} aria-valuenow={val}
        onKeyDown={onHandleKey(kind)}
        onPointerDown={onDown(kind)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      />
    </g>
  );

  return (
    <div className="cp" onClick={e => e.stopPropagation()}>
      <div className="cp-head">
        <span className="cp-name" title={name}>{name}</span>
        <span className="cp-chip-mod">{modName(modality)}{info?.source === 'name' || info?.source === 'intensity' ? ` · ${t('viewer.contrast.auto')}` : ''}</span>
      </div>

      <div className="cp-sec">
        <div className="cp-h">{t('viewer.contrast.heading')}</div>
        {isLabel ? (
          <p className="cp-hint">{t('viewer.contrast.labelHint')}</p>
        ) : (
          <>
            <div className="cp-chips" role="group" aria-label={t('viewer.contrast.heading')}>
              {presets.map((p, i) => (
                <button key={p.id} type="button" className={`cp-chip${active === p.id ? ' is-active' : ''}`} aria-pressed={active === p.id} title={presetDetail(p) || undefined} onClick={() => applyPreset(i)}>
                  {t(p.labelKey)}<kbd className="cp-key">{i + 1}</kbd>
                </button>
              ))}
            </div>

            <div className="cp-hist">
              <svg ref={svgRef} className="cp-svg" viewBox={`0 0 ${W} ${H}`} role="group" aria-label={t('viewer.contrast.histogram')} preserveAspectRatio="none">
                <defs>
                  <clipPath id={`cpw${uid}`}><rect x={x(low)} y={0} width={Math.max(0, x(high) - x(low))} height={H} /></clipPath>
                  <linearGradient id={`cpg${uid}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" className="cp-grad-a" /><stop offset="1" className="cp-grad-b" />
                  </linearGradient>
                </defs>
                {visibleTicks.map(tk => <line key={tk.labelKey} className="cp-grid" x1={x(tk.at)} x2={x(tk.at)} y1={0} y2={H} />)}
                {curve && <path className="cp-area" d={curve} />}
                {curve && <path className="cp-area-in" d={curve} clipPath={`url(#cpw${uid})`} />}
                {curveLine && <path className="cp-curve" d={curveLine} />}
                <polygon className="cp-ramp-fill" fill={`url(#cpg${uid})`} points={`${x(low)},${H} ${x(high)},1 ${x(high)},${H}`} />
                <rect className="cp-body" x={x(low)} y={0} width={Math.max(0, x(high) - x(low))} height={H}
                  onPointerDown={onDown('body')} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} />
                <line className="cp-ramp" x1={x(low)} y1={H - 1} x2={x(high)} y2={1} />
                {handle('low', low, lo + shift)}
                {handle('high', high, hi + shift)}
              </svg>
              <div className="cp-ticks" aria-hidden="true">
                {visibleTicks.map((tk, i) => (
                  <span key={tk.labelKey} className={`cp-tick${tk.labelKey.endsWith('median') ? ' is-sub' : ''}`}
                    style={{ left: `${tk.at * 100}%`, transform: `translateX(${tk.at < 0.12 ? '0' : tk.at > 0.88 ? '-100%' : '-50%'})` }}>{tickLabel(tk, i)}</span>
                ))}
              </div>
            </div>

            <div className="cp-row">
              <label htmlFor="cp-level">{t('viewer.contrast.level')}</label>
              <NumField value={level} label={t('viewer.contrast.level')} onCommit={setLevel} />
              {unit && <span className="cp-unit">{unit}</span>}
            </div>
            <input id="cp-level" className="cp-range" style={{ '--p': pct(level, dMin, dMax) } as React.CSSProperties} type="range" min={dMin} max={dMax} step={step} value={Math.min(dMax, Math.max(dMin, level))}
              aria-label={t('viewer.contrast.level')} onChange={e => setLevel(parseFloat(e.target.value))} />
            <div className="cp-row">
              <label htmlFor="cp-width">{t('viewer.contrast.width')}</label>
              <NumField value={width} label={t('viewer.contrast.width')} onCommit={setWidth} />
              {unit && <span className="cp-unit">{unit}</span>}
            </div>
            <input id="cp-width" className="cp-range" style={{ '--p': pct(width, Math.min(step, span * MIN_GAP), span) } as React.CSSProperties} type="range" min={Math.min(step, span * MIN_GAP)} max={span} step={step} value={Math.min(span, Math.max(0, width))}
              aria-label={t('viewer.contrast.width')} onChange={e => setWidth(parseFloat(e.target.value))} />
          </>
        )}

        <div className="cp-row cp-row--tools">
          <button type="button" role="switch" aria-checked={inverted} className={`cp-switch${inverted ? ' is-on' : ''}`} onClick={toggleInvert}>
            <span className="cp-switch-track"><span className="cp-switch-thumb" /></span>
            {t('viewer.contrast.invert')}
          </button>
          <button type="button" className="cp-reset" onClick={handleReset}><Icon icon="solar:restart-bold-duotone" width={14} height={14} aria-hidden />{t('viewer.contrast.reset')}</button>
        </div>
      </div>

      {tissue && (
        <div className="cp-sec">
          <div className="cp-h" title={t('viewer.tissue.hint')}>{t('viewer.contrast.tissueHeading')}</div>
          <TransferFunctionEditor nv={nv} volume={volume} subject={subject} path={path} />
        </div>
      )}
    </div>
  );
};

export default ContrastPanel;
