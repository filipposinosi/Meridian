import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { getLayerTissue, setLayerModality, setLayerTissuePreset } from './renderPresets';
import {
  applyTissueModifiers,
  getTissuePreset,
  listTissuePresets,
  requestTissueLook,
  resetTissueCustom,
  setTissueCustomStops,
  setTissueMacro,
  type TissueStop,
} from './tissue';
import { refreshCineLayers } from '../../lib/cineProgram';
import { saveTissue } from './tissuePersist';
import { looksZeroBasedCT, percentile, volumeStats, ZERO_BASED_CT_SHIFT, type Modality, type VolumeStats } from './modality';
import { buildHistogram } from './contrastWindows';

export interface TransferFunctionEditorProps {
  nv: any;
  volume: any;
  subject: string;
  path: string;
  onChanged?: () => void;
}

const MODALITIES: Array<[Modality, string]> = [
  ['ct', 'CT'],
  ['t1', 'T1'],
  ['t1c', 'T1c'],
  ['t2', 'T2'],
  ['flair', 'FLAIR'],
];

const W = 280;
const H = 84;
const PADDING_X = 8;
const PADDING_Y = 8;

const swatch = (id: string): string => {
  try {
    const stops = getTissuePreset(id).stops;
    const css = stops.map((s, i) => {
      const m = /^#?([0-9a-f]{6})/i.exec(s.color);
      const v = m ? parseInt(m[1], 16) : 0x888888;
      const a = Math.max(0.25, Math.min(1, s.alpha * 4));
      return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a.toFixed(2)}) ${Math.round((i / Math.max(1, stops.length - 1)) * 100)}%`;
    });
    return `linear-gradient(90deg, ${css.join(', ')})`;
  } catch {
    return 'none';
  }
};

function interpolateColor(hex1: string, hex2: string, t: number): string {
  const parse = (c: string) => {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
    if (!m) return [128, 128, 128];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  };
  const [r1, g1, b1] = parse(hex1);
  const [r2, g2, b2] = parse(hex2);
  const r = Math.round(r1 + (r2 - r1) * t);
  const g = Math.round(g1 + (g2 - g1) * t);
  const b = Math.round(b1 + (b2 - b1) * t);
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0').toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export const TransferFunctionEditor: React.FC<TransferFunctionEditorProps> = ({
  nv,
  volume,
  subject,
  path,
  onChanged,
}) => {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  const bump = useCallback(() => {
    setTick(n => n + 1);
    onChanged?.();
  }, [onChanged]);

  const [selectedStopIdx, setSelectedStopIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{ index: number; startX: number; startY: number } | null>(null);

  const tissue = volume?.id ? getLayerTissue(nv, volume.id) : null;
  const effective: Modality = tissue ? (tissue.modality ?? tissue.detected?.modality ?? 'ct') : 'ct';
  const modName = (m: string) => t(`viewer.tissue.modalityName.${m}`);

  const stats = useMemo<VolumeStats | null>(() => {
    try {
      return volume ? volumeStats(volume) : null;
    } catch {
      return null;
    }
  }, [volume]);

  const activePresetDef = useMemo(() => {
    if (!tissue?.preset) return null;
    try {
      return getTissuePreset(tissue.preset);
    } catch {
      return null;
    }
  }, [tissue?.preset]);

  const unit = tissue?.unit ?? activePresetDef?.unit ?? (effective === 'ct' ? 'hu' : 'percentile');
  const shiftPct = tissue?.shiftPct ?? 0;
  const density = tissue?.density ?? 1;
  const baseStops = useMemo<TissueStop[]>(() => {
    if (tissue?.customStops && tissue.customStops.length >= 2) {
      return tissue.customStops;
    }
    return activePresetDef?.stops ?? [];
  }, [tissue?.customStops, activePresetDef]);

  // The curve that is actually applied (shift + density). One entry per base stop, same order.
  const effectiveStops = useMemo<TissueStop[]>(
    () => (baseStops.length >= 2 ? applyTissueModifiers(baseStops, unit, shiftPct, density) : baseStops),
    [baseStops, unit, shiftPct, density],
  );

  // One domain for histogram, curve and nodes: it covers the preset curve and the shifted one, with a margin
  // so the end nodes are not cut by the edge.
  const [domMin, domMax] = useMemo<[number, number]>(() => {
    if (baseStops.length < 2) return [0, 100];
    const lo = Math.min(baseStops[0].at, effectiveStops[0].at);
    const hi = Math.max(baseStops[baseStops.length - 1].at, effectiveStops[effectiveStops.length - 1].at);
    const [bLo, bHi] = unit === 'percentile' ? [0, 100] : [-1100, 4000];
    return [Math.max(bLo, lo), Math.min(bHi, hi)];
  }, [baseStops, effectiveStops, unit]);
  const span = Math.max(1e-4, domMax - domMin);

  // 96-bin histogram over the domain, in raw voxel values
  const hist = useMemo(() => {
    if (!stats || baseStops.length < 2) return [];
    try {
      if (unit === 'percentile') {
        return buildHistogram(stats, { min: percentile(stats, domMin), max: percentile(stats, domMax) }, 96);
      }
      const shift = (tissue?.detected?.zeroBasedCT || (tissue?.modality === 'ct' && looksZeroBasedCT(stats))) ? ZERO_BASED_CT_SHIFT : 0;
      return buildHistogram(stats, { min: domMin - shift, max: domMax - shift }, 96);
    } catch {
      return [];
    }
  }, [stats, domMin, domMax, baseStops.length, unit, tissue?.detected?.zeroBasedCT, tissue?.modality]);

  const histPath = useMemo(() => {
    const n = hist.length;
    if (!n) return '';
    const innerW = W - 2 * PADDING_X;
    const sm = hist.map((_, i) => (hist[Math.max(0, i - 1)] + 2 * hist[i] + hist[Math.min(n - 1, i + 1)]) / 4);
    const pts = sm.map((v, i) => [PADDING_X + ((i + 0.5) / n) * innerW, H - PADDING_Y - v * (H - 2 * PADDING_Y)] as [number, number]);
    let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
    for (let i = 1; i < pts.length; i++) {
      const mx = (pts[i - 1][0] + pts[i][0]) / 2;
      const my = (pts[i - 1][1] + pts[i][1]) / 2;
      d += ` Q${pts[i - 1][0].toFixed(2)} ${pts[i - 1][1].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
    }
    d += ` L${pts[n - 1][0].toFixed(2)} ${pts[n - 1][1].toFixed(2)} L${W - PADDING_X} ${H - PADDING_Y} L${PADDING_X} ${H - PADDING_Y} Z`;
    return d;
  }, [hist]);

  const uid = useId().replace(/:/g, '');

  const coordAt = useCallback((at: number) => {
    const innerW = W - 2 * PADDING_X;
    const frac = (at - domMin) / span;
    return PADDING_X + Math.max(0, Math.min(1, frac)) * innerW;
  }, [domMin, span]);

  const coordAlpha = useCallback((alpha: number) => {
    const innerH = H - 2 * PADDING_Y;
    return H - PADDING_Y - Math.max(0, Math.min(1, alpha)) * innerH;
  }, []);

  const atFromCoord = useCallback((x: number) => {
    const innerW = W - 2 * PADDING_X;
    const frac = Math.max(0, Math.min(1, (x - PADDING_X) / innerW));
    return domMin + frac * span;
  }, [domMin, span]);

  const alphaFromCoord = useCallback((y: number) => {
    const innerH = H - 2 * PADDING_Y;
    const norm = (H - PADDING_Y - y) / innerH;
    return Math.max(0, Math.min(1, norm));
  }, []);

  /** An opacity on the displayed (density-scaled) curve, as the stored stop opacity. */
  const toBaseAlpha = useCallback((a: number) => Math.min(1, Math.max(0, a / Math.max(density, 1e-3))), [density]);

  // Curve: flat before the first stop and after the last (the transfer function holds the end values there).
  const { polyPoints, lineD } = useMemo(() => {
    if (effectiveStops.length < 2) return { polyPoints: '', lineD: '' };
    const first = effectiveStops[0];
    const last = effectiveStops[effectiveStops.length - 1];
    const pts: Array<[number, number]> = [
      [0, coordAlpha(first.alpha)],
      ...effectiveStops.map(s => [coordAt(s.at), coordAlpha(s.alpha)] as [number, number]),
      [W, coordAlpha(last.alpha)],
    ];
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ');
    const poly = `${pts.map(p => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(' ')} ${W},${H - PADDING_Y} 0,${H - PADDING_Y}`;
    return { polyPoints: poly, lineD: d };
  }, [effectiveStops, coordAt, coordAlpha]);

  const commitStops = (nextStops: TissueStop[]) => {
    if (!volume?.id) return false;
    const ok = setTissueCustomStops(nv, volume.id, nextStops);
    if (!ok) return false;
    refreshCineLayers(nv);
    saveTissue(nv, volume.id, subject, path);
    bump();
    return true;
  };

  // Handle pointer down on control point
  const onPointerDownHandle = (index: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    setSelectedStopIdx(index);
    dragRef.current = { index, startX: e.clientX, startY: e.clientY };
  };

  // Nodes sit on the applied curve; a drag moves them there and stores the stop the modifiers map onto it.
  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragRef.current || !svgRef.current || !volume?.id) return;
    const { index } = dragRef.current;
    if (!baseStops[index] || !effectiveStops[index]) return;
    const r = svgRef.current.getBoundingClientRect();
    // The SVG is stretched (preserveAspectRatio none): client pixels -> viewBox units.
    const x = ((e.clientX - r.left) / Math.max(1, r.width)) * W;
    const y = ((e.clientY - r.top) / Math.max(1, r.height)) * H;

    const step = unit === 'percentile' ? 0.5 : 2;
    const last = baseStops.length - 1;
    let baseAt = baseStops[index].at;
    if (index > 0 && index < last) {
      const effAt = Math.min(effectiveStops[index + 1].at - step, Math.max(effectiveStops[index - 1].at + step, atFromCoord(x)));
      const delta = effectiveStops[index].at - baseStops[index].at;
      baseAt = Math.min(baseStops[index + 1].at - step, Math.max(baseStops[index - 1].at + step, effAt - delta));
      baseAt = Math.round(baseAt * 10) / 10;
    }
    const baseAlpha = Math.round(toBaseAlpha(alphaFromCoord(y)) * 1000) / 1000;
    commitStops(baseStops.map((s, i) => (i === index ? { ...s, at: baseAt, alpha: baseAlpha } : s)));
  };

  const onPointerUp = () => {
    dragRef.current = null;
  };

  // Double click on SVG to insert a stop
  const onSvgDoubleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!svgRef.current || !volume?.id || baseStops.length < 2) return;
    const r = svgRef.current.getBoundingClientRect();
    const x = ((e.clientX - r.left) / Math.max(1, r.width)) * W;
    const y = ((e.clientY - r.top) / Math.max(1, r.height)) * H;
    const clickAt = atFromCoord(x);

    let insertIdx = -1;
    for (let i = 0; i < effectiveStops.length - 1; i++) {
      if (clickAt > effectiveStops[i].at && clickAt < effectiveStops[i + 1].at) {
        insertIdx = i + 1;
        break;
      }
    }
    if (insertIdx === -1) return;

    // Same relative position inside the segment, in stored (unshifted) units.
    const eP = effectiveStops[insertIdx - 1];
    const eN = effectiveStops[insertIdx];
    const tVal = eN.at - eP.at > 1e-5 ? (clickAt - eP.at) / (eN.at - eP.at) : 0.5;
    const prev = baseStops[insertIdx - 1];
    const next = baseStops[insertIdx];
    const at = Math.round((prev.at + tVal * (next.at - prev.at)) * 10) / 10;
    if (!(at > prev.at && at < next.at)) return;

    const newStop: TissueStop = {
      at,
      color: interpolateColor(prev.color, next.color, tVal),
      alpha: Math.round(toBaseAlpha(alphaFromCoord(y)) * 1000) / 1000,
    };
    const nextStops = [...baseStops];
    nextStops.splice(insertIdx, 0, newStop);
    if (commitStops(nextStops)) setSelectedStopIdx(insertIdx);
  };

  // Selected stop controls (shown as applied; edits are mapped back through the modifiers)
  const selectedStop = selectedStopIdx !== null && baseStops[selectedStopIdx] ? baseStops[selectedStopIdx] : null;
  const selectedEff = selectedStopIdx !== null ? effectiveStops[selectedStopIdx] ?? null : null;

  const onColorChange = (hexColor: string) => {
    if (selectedStopIdx === null) return;
    commitStops(baseStops.map((s, i) => (i === selectedStopIdx ? { ...s, color: hexColor.toUpperCase() } : s)));
  };

  const onOpacityChange = (alpha: number) => {
    if (selectedStopIdx === null) return;
    const a = toBaseAlpha(alpha);
    commitStops(baseStops.map((s, i) => (i === selectedStopIdx ? { ...s, alpha: a } : s)));
  };

  const onDeleteSelectedStop = () => {
    if (selectedStopIdx === null || baseStops.length <= 2) return;
    // Don't delete the boundary endpoints
    if (selectedStopIdx === 0 || selectedStopIdx === baseStops.length - 1) return;
    if (commitStops(baseStops.filter((_, i) => i !== selectedStopIdx))) setSelectedStopIdx(Math.max(0, selectedStopIdx - 1));
  };

  const onResetCurve = () => {
    if (!volume?.id) return;
    resetTissueCustom(nv, volume.id);
    refreshCineLayers(nv);
    saveTissue(nv, volume.id, subject, path);
    setSelectedStopIdx(null);
    bump();
  };

  const hasModifications = !!(tissue?.customStops || (tissue?.shiftPct && tissue.shiftPct !== 0) || (tissue?.density && tissue.density !== 1));

  return (
    <div className="tfe" onClick={e => e.stopPropagation()}>
      {/* Preset Chips */}
      <div className="cp-chips" role="group" aria-label={t('viewer.tissue.group')}>
        <button
          type="button"
          className={`cp-chip${!tissue?.preset ? ' is-active' : ''}`}
          aria-pressed={!tissue?.preset}
            onClick={() => {
              if (!volume?.id) return;
              setLayerTissuePreset(nv, volume.id, null);
              refreshCineLayers(nv);
              saveTissue(nv, volume.id, subject, path);
              setSelectedStopIdx(null);
              bump();
            }}
          >
            {t('viewer.tissue.none')}
          </button>
          {listTissuePresets(effective).map(p => (
            <button
              key={p.id}
              type="button"
              className={`cp-chip${tissue?.preset === p.id ? ' is-active' : ''}`}
              aria-pressed={tissue?.preset === p.id}
              onClick={() => {
                if (!volume?.id) return;
                setLayerTissuePreset(nv, volume.id, p.id);
                refreshCineLayers(nv);
                saveTissue(nv, volume.id, subject, path);
                requestTissueLook(nv, p.id, volume.id);
                setSelectedStopIdx(null);
                bump();
              }}
            >
              <span className="cp-swatch" style={{ background: swatch(p.id) }} />
              {t(getTissuePreset(p.id).labelKey)}
            </button>
          ))}
        </div>

        {/* Modality Override Bar */}
        <div className="cp-modrow">
          <span className="cp-sublabel">{t('viewer.tissue.modality')}</span>
          <div className="cp-seg" role="group" aria-label={t('viewer.tissue.modality')}>
            <button
              type="button"
              aria-pressed={!tissue?.modality}
              className={!tissue?.modality ? 'is-active' : ''}
              title={`${t('viewer.tissue.auto')} (${modName(tissue?.detected?.modality ?? 'ct')})`}
              onClick={() => {
                if (!volume?.id) return;
                setLayerModality(nv, volume.id, null);
                refreshCineLayers(nv);
                saveTissue(nv, volume.id, subject, path);
                setSelectedStopIdx(null);
                bump();
              }}
            >
              {t('viewer.tissue.autoShort')}
            </button>
            {MODALITIES.map(([m, code]) => (
              <button
                key={m}
                type="button"
                aria-pressed={tissue?.modality === m}
                className={tissue?.modality === m ? 'is-active' : ''}
                title={modName(m)}
                onClick={() => {
                  if (!volume?.id) return;
                  setLayerModality(nv, volume.id, m);
                  refreshCineLayers(nv);
                  saveTissue(nv, volume.id, subject, path);
                  setSelectedStopIdx(null);
                  bump();
                }}
              >
                {code}
              </button>
            ))}
          </div>
        </div>

        {/* Interactive Transfer Function Curve over Volume Histogram */}
        {tissue?.preset && baseStops.length >= 2 && (
          <div className="tfe-curve-box">
            <div className="tfe-curve-header">
              <span className="cp-sublabel">{t('viewer.tissue.tfCurve')}</span>
              <span className="tfe-curve-hint">{t('viewer.tissue.tfHint')}</span>
            </div>

            <div className="tfe-svg-wrap">
              <svg
                ref={svgRef}
                role="img"
                aria-label={t('common.transferFunctionEditor')}
                className="tfe-svg"
                viewBox={`0 0 ${W} ${H}`}
                preserveAspectRatio="none"
                onDoubleClick={onSvgDoubleClick}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              >
                <defs>
                  <linearGradient id={`tfgrad_${uid}`} x1="0" y1="0" x2="1" y2="0">
                    {effectiveStops.map((s, idx) => {
                      const offsetPct = `${((coordAt(s.at) / W) * 100).toFixed(2)}%`;
                      return (
                        <stop
                          key={idx}
                          offset={offsetPct}
                          stopColor={s.color}
                          stopOpacity={Math.max(0.1, s.alpha * 0.75)}
                        />
                      );
                    })}
                  </linearGradient>
                </defs>

                {/* Histogram backdrop */}
                {histPath && <path className="tfe-hist-area" d={histPath} />}

                {/* Shaded Transfer Function Area */}
                {polyPoints && <polygon className="tfe-tf-area" points={polyPoints} fill={`url(#tfgrad_${uid})`} />}

                {/* Transfer Function Stroke */}
                {lineD && <path className="tfe-tf-line" d={lineD} />}

                {/* Draggable Stop Nodes (rendered from effectiveStops so nodes match the shifted/scaled curve) */}
                {effectiveStops.map((s, idx) => {
                  const cx = coordAt(s.at);
                  const cy = coordAlpha(s.alpha);
                  const isSelected = selectedStopIdx === idx;
                  return (
                    <g key={idx} className={`tfe-node${isSelected ? ' is-selected' : ''}`}>
                      {/* Generous touch/pointer hit target */}
                      <circle
                        cx={cx}
                        cy={cy}
                        r="10"
                        className="tfe-node-hit"
                        onPointerDown={onPointerDownHandle(idx)}
                      />
                      {isSelected && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r="8"
                          className="tfe-node-ring"
                        />
                      )}
                      <circle
                        cx={cx}
                        cy={cy}
                        r="4.5"
                        fill={s.color}
                        className="tfe-node-dot"
                      />
                    </g>
                  );
                })}
              </svg>
            </div>

            {/* Selected Stop Inspector Row */}
            {(selectedStop || hasModifications) && (
              <div className="tfe-node-inspector">
                {selectedStop && selectedEff && selectedStopIdx !== null && (
                  <>
                    <span className="tfe-node-tag">
                      Node {selectedStopIdx + 1}: {unit === 'hu' ? Math.round(selectedEff.at) : Number(selectedEff.at.toFixed(1))} {unit === 'hu' ? 'HU' : '%'}
                    </span>
                    <label className="tfe-color-label" title={t('viewer.tissue.nodeColor')}>
                      <input
                        type="color"
                        className="tfe-color-input"
                        aria-label={t('viewer.tissue.nodeColor')}
                        value={selectedStop.color}
                        onChange={e => onColorChange(e.target.value)}
                      />
                    </label>
                    <label className="tfe-opacity-label">
                      <span className="tfe-opacity-val">{Math.round(selectedEff.alpha * 100)}%</span>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.01"
                        className="glass-slider glass-slider--sm tfe-opacity-slider"
                        aria-label={t('viewer.tissue.nodeOpacity')}
                        value={selectedEff.alpha}
                        onChange={e => onOpacityChange(parseFloat(e.target.value))}
                      />
                    </label>
                    {baseStops.length > 2 && selectedStopIdx > 0 && selectedStopIdx < baseStops.length - 1 && (
                      <button
                        type="button"
                        className="tfe-node-del-btn"
                        title={t('viewer.tissue.deleteNode')}
                        onClick={onDeleteSelectedStop}
                      >
                        <Icon icon="solar:trash-bin-trash-bold-duotone" width={13} height={13} />
                        {t('viewer.tissue.deleteNode')}
                      </button>
                    )}
                  </>
                )}
                {hasModifications && (
                  <button
                    type="button"
                    className="cp-reset tfe-reset-btn"
                    onClick={onResetCurve}
                  >
                    <Icon icon="solar:restart-bold-duotone" width={12} height={12} />
                    {t('viewer.tissue.resetCurve')}
                  </button>
                )}
              </div>
            )}

          {/* Non-Destructive Macro Sliders */}
          <div className="tfe-macro-box">
            <div className="render-picker__row">
              <span className="glass-label">{t('viewer.tissue.shift')}</span>
              <input
                type="range"
                min="-0.5"
                max="0.5"
                step="0.02"
                className="glass-slider glass-slider--sm"
                aria-label={t('viewer.tissue.shift')}
                value={tissue?.shiftPct ?? 0}
                onChange={e => {
                  if (!volume?.id) return;
                  const shiftPct = parseFloat(e.target.value);
                  setTissueMacro(nv, volume.id, { shiftPct });
                  refreshCineLayers(nv);
                  saveTissue(nv, volume.id, subject, path);
                  bump();
                }}
              />
              <output className="render-picker__value">
                {((tissue?.shiftPct ?? 0) >= 0 ? '+' : '') + Math.round((tissue?.shiftPct ?? 0) * 100)}%
              </output>
            </div>
            <div className="render-picker__row">
              <span className="glass-label">{t('viewer.tissue.density')}</span>
              <input
                type="range"
                min="0.2"
                max="2.5"
                step="0.05"
                className="glass-slider glass-slider--sm"
                aria-label={t('viewer.tissue.density')}
                value={tissue?.density ?? 1}
                onChange={e => {
                  if (!volume?.id) return;
                  const density = parseFloat(e.target.value);
                  setTissueMacro(nv, volume.id, { density });
                  refreshCineLayers(nv);
                  saveTissue(nv, volume.id, subject, path);
                  bump();
                }}
              />
              <output className="render-picker__value">
                {(tissue?.density ?? 1).toFixed(2)}x
              </output>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TransferFunctionEditor;
