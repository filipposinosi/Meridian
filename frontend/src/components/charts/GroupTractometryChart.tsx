import React, { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import type { GroupTractometryResult } from '../CrossSubjectTractometry';
import './GroupTractometryChart.css';
import { formatNumber } from '../../lib/format';
import { useTranslation } from '../../locales/useTranslation';

interface Props {
  result: GroupTractometryResult;
  height?: number;
}

// Stable HSL-based color per subject ID
const colorFor = (id: string) => {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 65%, 55%)`;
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

export const GroupTractometryChart: React.FC<Props> = ({ result, height = 320 }) => {
  const { t } = useTranslation();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoveredSubject, setHoveredSubject] = useState<string | null>(null);
  const [showSubjects, setShowSubjects] = useState(true);

  const W = 800;
  const H = height;
  const PAD_L = 56;
  const PAD_R = 16;
  const PAD_T = 16;
  const PAD_B = 36;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const { yMin, yMax, x, ribbon, groupPath, subjectPaths } = useMemo(() => {
    const n = result.n_points;
    const x = (i: number) => PAD_L + (i / Math.max(1, n - 1)) * plotW;

    const upper = result.group_mean.map((m, i) => m + (result.group_std[i] ?? 0));
    const lower = result.group_mean.map((m, i) => m - (result.group_std[i] ?? 0));

    let yMin = Infinity;
    let yMax = -Infinity;
    for (const v of [...upper, ...lower, ...result.group_mean]) {
      if (Number.isFinite(v)) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
    for (const s of result.subjects) {
      for (const v of s.mean) {
        if (Number.isFinite(v)) {
          if (v < yMin) yMin = v;
          if (v > yMax) yMax = v;
        }
      }
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
      yMin = 0;
      yMax = 1;
    }
    if (yMin === yMax) {
      yMin -= 0.5;
      yMax += 0.5;
    }
    // 10% headroom
    const pad = (yMax - yMin) * 0.08;
    yMin -= pad;
    yMax += pad;

    const y = (v: number) => PAD_T + (1 - (v - yMin) / (yMax - yMin)) * plotH;

    // Ribbon (mean ± std)
    const ribbonTop = upper.map((v, i) => `${x(i)},${y(v)}`).join(' L ');
    const ribbonBot = lower.map((v, i) => `${x(i)},${y(v)}`).reverse().join(' L ');
    const ribbon = `M ${ribbonTop} L ${ribbonBot} Z`;

    const groupPath = result.group_mean.map((v, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(v)}`).join(' ');

    const subjectPaths = result.subjects.map((s) => ({
      id: s.subject_id,
      color: colorFor(s.subject_id),
      d: s.mean.map((v, i) => `${i === 0 ? 'M' : 'L'} ${x(i)} ${y(v)}`).join(' '),
    }));

    return { yMin, yMax, x, ribbon, groupPath, subjectPaths };
  }, [result, plotW, plotH]);

  const yTicks = useMemo(() => niceTicks(yMin, yMax, 5), [yMin, yMax]);
  const xTicks = useMemo(() => {
    const n = result.n_points;
    return [0, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 1];
  }, [result.n_points]);

  const toX = (i: number) => PAD_L + (i / Math.max(1, result.n_points - 1)) * plotW;
  const toY = (v: number) => PAD_T + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = e.currentTarget;
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    if (px < PAD_L || px > W - PAD_R) {
      setHoverIdx(null);
      return;
    }
    const frac = (px - PAD_L) / plotW;
    const idx = Math.max(0, Math.min(result.n_points - 1, Math.round(frac * (result.n_points - 1))));
    setHoverIdx(idx);
  };

  return (
    <div className="gtm-chart">
      <div className="gtm-chart__toolbar">
        <label className="gtm-chart__toggle">
          <input
            type="checkbox"
            checked={showSubjects}
            onChange={(e) => setShowSubjects(e.target.checked)}
          />
          <span>{t('bundleProfile.showSubjects')}</span>
        </label>
        <span className="gtm-chart__legend">
          <span className="gtm-chart__swatch gtm-chart__swatch--group" />
          Group mean ± std
        </span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="gtm-chart__svg"
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHoverIdx(null)}
        role="img"
        aria-label={`Group tractometry profile for ${result.tract_name}`}
      >
        {/* Grid + Y axis labels */}
        {yTicks.map((t, i) => (
          <g key={`yt-${i}`}>
            <line
              x1={PAD_L}
              x2={W - PAD_R}
              y1={toY(t)}
              y2={toY(t)}
              stroke="var(--border-hairline)"
              strokeWidth={1}
            />
            <text
              x={PAD_L - 8}
              y={toY(t)}
              textAnchor="end"
              dominantBaseline="middle"
              className="gtm-chart__tick"
            >
              {t.toFixed(t < 0.01 ? 4 : 2)}
            </text>
          </g>
        ))}

        {/* X axis labels */}
        {xTicks.map((i) => (
          <g key={`xt-${i}`}>
            <text
              x={toX(i)}
              y={H - PAD_B + 18}
              textAnchor="middle"
              className="gtm-chart__tick"
            >
              {Math.round((i / Math.max(1, result.n_points - 1)) * 100)}%
            </text>
          </g>
        ))}

        {/* Axis lines */}
        <line x1={PAD_L} y1={H - PAD_B} x2={W - PAD_R} y2={H - PAD_B} stroke="var(--border-hairline)" strokeWidth={1} />
        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={H - PAD_B} stroke="var(--border-hairline)" strokeWidth={1} />

        {/* Group std ribbon */}
        <motion.path
          d={ribbon}
          fill="rgba(21, 23, 28, 0.10)"
          stroke="none"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.4 }}
        />

        {/* Individual subject curves */}
        {showSubjects && subjectPaths.map((s) => (
          <motion.path
            key={s.id}
            d={s.d}
            fill="none"
            stroke={s.color}
            strokeWidth={hoveredSubject === s.id ? 2.5 : 1.4}
            strokeOpacity={hoveredSubject && hoveredSubject !== s.id ? 0.25 : 0.7}
            strokeLinejoin="round"
            strokeLinecap="round"
            initial={{ pathLength: 0, opacity: 0 }}
            animate={{ pathLength: 1, opacity: 1 }}
            transition={{ duration: 0.6, ease: [0.215, 0.61, 0.355, 1] }}
            style={{ cursor: 'pointer' }}
          />
        ))}

        {/* Group mean curve (drawn last to be on top) */}
        <motion.path
          d={groupPath}
          fill="none"
          stroke="var(--text-main)"
          strokeWidth={2.6}
          strokeLinejoin="round"
          strokeLinecap="round"
          initial={{ pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: 0.7, ease: [0.215, 0.61, 0.355, 1] }}
        />

        {/* Hover indicator */}
        {hoverIdx !== null && (
          <g pointerEvents="none">
            <line
              x1={toX(hoverIdx)}
              x2={toX(hoverIdx)}
              y1={PAD_T}
              y2={H - PAD_B}
              stroke="var(--primary-600)"
              strokeWidth={1}
              strokeDasharray="3 3"
              opacity={0.6}
            />
            <circle
              cx={toX(hoverIdx)}
              cy={toY(result.group_mean[hoverIdx])}
              r={5}
              fill="var(--primary-600)"
              stroke="var(--bg-panel)"
              strokeWidth={2}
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
          {result.metric.toUpperCase()}
        </text>
      </svg>

      {/* Hover tooltip */}
      {hoverIdx !== null && (
        <div className="gtm-chart__tooltip">
          <div className="gtm-chart__tooltip-pos">
            Node {hoverIdx + 1} / {result.n_points}
          </div>
          <div className="gtm-chart__tooltip-group">
            <span className="gtm-chart__swatch gtm-chart__swatch--group" />
            <strong>{formatNumber(result.group_mean[hoverIdx], { minimumFractionDigits: 4, maximumFractionDigits: 4 })}</strong>
            <span className="gtm-chart__tooltip-band">
              ± {formatNumber(result.group_std[hoverIdx], { minimumFractionDigits: 4, maximumFractionDigits: 4 })}
            </span>
          </div>
          {showSubjects && (
            <div className="gtm-chart__tooltip-subjects">
              {result.subjects.map((s) => (
                <div
                  key={s.subject_id}
                  className="gtm-chart__tooltip-subject"
                  onMouseEnter={() => setHoveredSubject(s.subject_id)}
                  onMouseLeave={() => setHoveredSubject(null)}
                >
                  <span className="gtm-chart__swatch" style={{ background: colorFor(s.subject_id) }} />
                  <span className="gtm-chart__tooltip-name">{s.subject_id}</span>
                  <span className="gtm-chart__tooltip-val">{formatNumber(s.mean[hoverIdx], { minimumFractionDigits: 4, maximumFractionDigits: 4 })}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default GroupTractometryChart;
