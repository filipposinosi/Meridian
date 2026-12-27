import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { API_BASE as API } from '../lib/apiBase';
import './TractometryBox.css';
import { formatNumber } from '../lib/format';

type Metric = 'fa' | 'md' | 'ad' | 'rd';

interface TractRef {
  name: string;
  path: string;
}

interface Profile {
  tract: string;
  tract_basename: string;
  metric: string;
  n_points: number;
  n_streamlines: number;
  mean: number[];
  std: number[];
}

interface Props {
  subject: string;
  selectedTracts: TractRef[];
  tractColorMap: Record<string, [number, number, number, number]>;
  hoveredTractPath: string | null;
  onHoverTract?: (path: string | null) => void;
}

const METRICS: { key: Metric; label: string; full: string }[] = [
  { key: 'fa', label: 'FA', full: 'Fractional Anisotropy' },
  { key: 'md', label: 'MD', full: 'Mean Diffusivity' },
  { key: 'ad', label: 'AD', full: 'Axial Diffusivity' },
  { key: 'rd', label: 'RD', full: 'Radial Diffusivity' },
];

const rgbaCss = (c: [number, number, number, number] | undefined, alpha = 1): string => {
  if (!c) {
    // Neutral ink fallback for unknown tracts: muted, theme-aware, reads as
    // "aggregate/other" against the chromatic per-tract pastel bands.
    // color-mix with transparent bakes the alpha in a single composite step.
    return `color-mix(in srgb, var(--text-main) ${Math.round(60 * alpha)}%, transparent)`;
  }
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`;
};

const cleanLabel = (name: string) => name.replace(/\.(tck|trk)$/i, '');

const TractometryBox: React.FC<Props> = ({
  subject,
  selectedTracts,
  tractColorMap,
  hoveredTractPath,
  onHoverTract,
}) => {
  const [metric, setMetric] = useState<Metric>('fa');
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoveredTract, setHoveredTract] = useState<string | null>(null);

  // Fetch profiles for all selected tracts when metric or selection changes
  useEffect(() => {
    let cancelled = false;
    const cacheKey = (path: string) => `${path}::${metric}`;

    const fetchOne = async (tract: TractRef) => {
      const key = cacheKey(tract.path);
      if (profiles[key]) return;
      setLoadingPaths(prev => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        const resp = await axios.get(`${API}/subjects/${subject}/tractometry`, {
          params: { tract: tract.path, metric, n_points: 100 },
        });
        if (cancelled) return;
        setProfiles(prev => ({ ...prev, [key]: resp.data }));
        setErrors(prev => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      } catch (e: any) {
        if (cancelled) return;
        const msg = e?.response?.data?.detail || e?.message || 'Failed to compute tractometry';
        setErrors(prev => ({ ...prev, [key]: msg }));
      } finally {
        if (cancelled) return;
        setLoadingPaths(prev => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    };

    selectedTracts.forEach(fetchOne);
    return () => {
      cancelled = true;
    };
    // We intentionally don't depend on `profiles` to avoid loops; we memoize via cacheKey above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subject, metric, selectedTracts]);

  // Build the list of profiles relevant to current metric and selection
  const visibleProfiles = useMemo(() => {
    const out: { tract: TractRef; profile: Profile }[] = [];
    selectedTracts.forEach(t => {
      const key = `${t.path}::${metric}`;
      const p = profiles[key];
      if (p) out.push({ tract: t, profile: p });
    });
    return out;
  }, [selectedTracts, profiles, metric]);

  // Compute global y-range (mean ± std) across all visible profiles
  const yRange = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;
    visibleProfiles.forEach(({ profile }) => {
      for (let i = 0; i < profile.mean.length; i++) {
        const lo = profile.mean[i] - profile.std[i];
        const hi = profile.mean[i] + profile.std[i];
        if (lo < min) min = lo;
        if (hi > max) max = hi;
      }
    });
    if (!isFinite(min) || !isFinite(max)) {
      return { min: 0, max: 1 };
    }
    if (min === max) {
      return { min: min - 0.01, max: max + 0.01 };
    }
    const pad = (max - min) * 0.05;
    return { min: min - pad, max: max + pad };
  }, [visibleProfiles]);

  // Plot dimensions
  const W = 800;
  const H = 320;
  const PAD_L = 56;
  const PAD_R = 16;
  const PAD_T = 16;
  const PAD_B = 36;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const x = (i: number, n: number) => PAD_L + (i / Math.max(1, n - 1)) * plotW;
  const y = (v: number) => PAD_T + (1 - (v - yRange.min) / (yRange.max - yRange.min)) * plotH;

  const buildLinePath = (vals: number[]) => {
    return vals.map((v, i) => `${i === 0 ? 'M' : 'L'} ${x(i, vals.length)} ${y(v)}`).join(' ');
  };

  const buildBandPath = (means: number[], stds: number[]) => {
    const top = means.map((v, i) => `${x(i, means.length)},${y(v + stds[i])}`).join(' L ');
    const bot = means.map((v, i) => `${x(i, means.length)},${y(v - stds[i])}`).reverse().join(' L ');
    return `M ${top} L ${bot} Z`;
  };

  const niceTicks = (min: number, max: number, target = 5): number[] => {
    if (max === min) return [min];
    const range = max - min;
    const step = Math.pow(10, Math.floor(Math.log10(range / target)));
    const err = (range / target) / step;
    const niceStep = err >= 7.5 ? 10 * step : err >= 3 ? 5 * step : err >= 1.5 ? 2 * step : step;
    const start = Math.ceil(min / niceStep) * niceStep;
    const ticks: number[] = [];
    for (let v = start; v <= max + 1e-9; v += niceStep) ticks.push(Number(v.toFixed(6)));
    return ticks;
  };

  const yTicks = useMemo(() => niceTicks(yRange.min, yRange.max, 5), [yRange]);

  const xTicks = useMemo(() => {
    const n = visibleProfiles.length > 0 ? visibleProfiles[0].profile.n_points : 100;
    return [0, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 1];
  }, [visibleProfiles]);

  const formatTick = (v: number) => {
    return v.toFixed(v < 0.01 ? 4 : 2);
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = e.currentTarget;
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    if (px < PAD_L || px > W - PAD_R) {
      setHoverIdx(null);
      return;
    }
    const frac = (px - PAD_L) / plotW;
    const n = visibleProfiles.length > 0 ? visibleProfiles[0].profile.n_points : 100;
    const idx = Math.max(0, Math.min(n - 1, Math.round(frac * (n - 1))));
    setHoverIdx(idx);
  };

  const anyLoading = loadingPaths.size > 0;

  return (
    <div className="gtm-chart">
      <div className="gtm-chart__toolbar">
        <div role="group" aria-label="Metric" style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          {METRICS.map(m => (
            <button
              key={m.key}
              onClick={() => setMetric(m.key)}
              aria-pressed={metric === m.key}
              title={m.full}
              className={`gtm-chart__metric-btn ${metric === m.key ? 'gtm-chart__metric-btn--active' : ''}`}
            >
              {m.label}
            </button>
          ))}
          {anyLoading && <Icon icon="solar:loader-bold" width={14} className="spin" style={{ color: 'var(--text-dim)' }} />}
        </div>
        <span className="gtm-chart__legend">
          <span className="gtm-chart__swatch gtm-chart__swatch--group" />
          Mean ± std
        </span>
      </div>

      {selectedTracts.length === 0 ? (
        <div style={{ textAlign: 'center', color: 'var(--text-dim)', padding: '2rem 0.5rem', fontSize: '0.85rem' }}>
          <Icon icon="solar:graph-bold" width={32} style={{ opacity: 0.5, display: 'block', margin: '0 auto 0.5rem' }} />
          Select tracts to view their {metric.toUpperCase()} profile along the tract length.
        </div>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="gtm-chart__svg"
            onPointerMove={onPointerMove}
            onPointerLeave={() => setHoverIdx(null)}
            role="img"
            aria-label={`Tractometry profile for ${selectedTracts.length} tract(s)`}
          >
            {/* Grid + Y axis labels */}
            {yTicks.map((t, i) => (
              <g key={`yt-${i}`}>
                <line
                  x1={PAD_L}
                  x2={W - PAD_R}
                  y1={y(t)}
                  y2={y(t)}
                  stroke="rgba(15,23,42,0.06)"
                  strokeWidth={1}
                />
                <text
                  x={PAD_L - 8}
                  y={y(t)}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="gtm-chart__tick"
                >
                  {formatTick(t)}
                </text>
              </g>
            ))}

            {/* X axis labels */}
            {xTicks.map((i) => (
              <g key={`xt-${i}`}>
                <text
                  x={x(i, visibleProfiles[0]?.profile.n_points || 100)}
                  y={H - PAD_B + 18}
                  textAnchor="middle"
                  className="gtm-chart__tick"
                >
                  {Math.round((i / (visibleProfiles[0]?.profile.n_points - 1 || 99)) * 100)}%
                </text>
              </g>
            ))}

            {/* Axis lines */}
            <line x1={PAD_L} y1={H - PAD_B} x2={W - PAD_R} y2={H - PAD_B} stroke="rgba(15,23,42,0.12)" strokeWidth={1} />
            <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={H - PAD_B} stroke="rgba(15,23,42,0.12)" strokeWidth={1} />

            {/* Profiles */}
            {visibleProfiles.map(({ tract, profile }) => {
              const color = tractColorMap[tract.path];
              const isHovered = hoveredTractPath === tract.path || hoveredTract === tract.path;
              const isDimmed = (hoveredTractPath !== null && !isHovered) || (hoveredTract !== null && !isHovered);
              const lineColor = rgbaCss(color, isDimmed ? 0.25 : 1);
              const bandColor = rgbaCss(color, isDimmed ? 0.05 : 0.18);
              return (
                <g
                  key={tract.path}
                  onMouseEnter={() => { onHoverTract?.(tract.path); setHoveredTract(tract.path); }}
                  onMouseLeave={() => { onHoverTract?.(null); setHoveredTract(null); }}
                  style={{ cursor: 'pointer' }}
                >
                  <motion.path
                    d={buildBandPath(profile.mean, profile.std)}
                    fill={bandColor}
                    stroke="none"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: 0.4 }}
                  />
                  <motion.path
                    d={buildLinePath(profile.mean)}
                    fill="none"
                    stroke={lineColor}
                    strokeWidth={isHovered ? 2.5 : 1.4}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    initial={{ pathLength: 0, opacity: 0 }}
                    animate={{ pathLength: 1, opacity: 1 }}
                    transition={{ duration: 0.6, ease: [0.215, 0.61, 0.355, 1] }}
                  />
                </g>
              );
            })}

            {/* Hover indicator */}
            {hoverIdx !== null && visibleProfiles.length > 0 && (
              <g pointerEvents="none">
                <line
                  x1={x(hoverIdx, visibleProfiles[0].profile.n_points)}
                  x2={x(hoverIdx, visibleProfiles[0].profile.n_points)}
                  y1={PAD_T}
                  y2={H - PAD_B}
                  stroke="var(--primary-600)"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  opacity={0.6}
                />
              </g>
            )}

            {/* Axis labels */}
            <text x={PAD_L + plotW / 2} y={H - 6} textAnchor="middle" className="gtm-chart__axis-label">
              Position along tract (proximal → distal)
            </text>
            <text
              x={-(PAD_T + plotH / 2)}
              y={14}
              textAnchor="middle"
              transform="rotate(-90)"
              className="gtm-chart__axis-label"
            >
              {metric.toUpperCase()}
            </text>
          </svg>

          {selectedTracts.map(t => {
            const err = errors[`${t.path}::${metric}`];
            if (!err) return null;
            return (
              <div
                key={`err-${t.path}`}
                role="alert"
                style={{ display: 'flex', gap: '0.375rem', alignItems: 'center', color: 'var(--danger)', fontSize: '0.75rem', padding: '0.25rem 0' }}
              >
                <Icon icon="solar:danger-circle-bold" width={12} />
                <span>{cleanLabel(t.name)}: {err}</span>
              </div>
            );
          })}

          {/* Hover tooltip */}
          {hoverIdx !== null && visibleProfiles.length > 0 && (
            <div className="gtm-chart__tooltip">
              <div className="gtm-chart__tooltip-pos">
                Node {hoverIdx + 1} / {visibleProfiles[0].profile.n_points}
              </div>
              <div className="gtm-chart__tooltip-tracts">
                {visibleProfiles.map(({ tract, profile }) => {
                  const key = `${tract.path}::${metric}`;
                  const err = errors[key];
                  const loading = loadingPaths.has(key);
                  const color = tractColorMap[tract.path];
                  const isHovered = hoveredTractPath === tract.path || hoveredTract === tract.path;
                  return (
                    <div
                      key={tract.path}
                      className="gtm-chart__tooltip-tract"
                      onMouseEnter={() => { onHoverTract?.(tract.path); setHoveredTract(tract.path); }}
                      onMouseLeave={() => { onHoverTract?.(null); setHoveredTract(null); }}
                    >
                      <span className="gtm-chart__swatch" style={{ background: rgbaCss(color, 1) }} />
                      <span className="gtm-chart__tooltip-name">{cleanLabel(tract.name)}</span>
                      {loading && <Icon icon="solar:loader-bold" width={11} className="spin" style={{ color: 'var(--text-dim)' }} />}
                      {err && (
                        <span title={err} style={{ color: 'var(--danger)' }}>
                          <Icon icon="solar:danger-circle-bold" width={12} />
                        </span>
                      )}
                      {!err && !loading && (
                        <span className="gtm-chart__tooltip-val">
                          {formatNumber(profile.mean[hoverIdx], { minimumFractionDigits: 4, maximumFractionDigits: 4 })} ± {formatNumber(profile.std[hoverIdx], { minimumFractionDigits: 4, maximumFractionDigits: 4 })}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default TractometryBox;
