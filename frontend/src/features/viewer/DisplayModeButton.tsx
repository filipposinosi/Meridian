import React from 'react';
import { useTranslation } from 'react-i18next';
import { Tooltip } from '../../components/animations/Tooltip';
import type { DisplayMode } from './layerDisplayMode';

interface Props {
  mode: DisplayMode;
  onCycle: () => void;
  /** CSS background of the colour dot (colour or gradient). */
  swatch: string;
  /** Solid colour used for the outline in ghost/hidden states. */
  outline: string;
  className: string;
  style?: React.CSSProperties;
  /** Index rows: no tooltip, not a tab stop (Space on the row cycles it), native title instead. */
  bare?: boolean;
}

// One control per row: solid (filled dot) -> ghost (dashed ring, faint fill) -> hidden (hollow ring).
// The shape carries the state; colour is only the layer's own swatch.
export const DisplayModeButton = React.memo(function DisplayModeButton({ mode, onCycle, swatch, outline, className, style, bare }: Props) {
  const { t } = useTranslation();
  const label = t(`subjectRecap.displayMode.${mode}`);
  const dot: React.CSSProperties =
    mode === 'solid' ? { background: swatch }
    : mode === 'ghost' ? { background: swatch.includes('gradient') ? 'transparent' : `color-mix(in srgb, ${swatch} 35%, transparent)`, border: `1.5px dashed ${outline}`, boxSizing: 'border-box' }
    : { background: 'transparent', border: `1.5px solid ${outline}`, boxSizing: 'border-box' };
  const button = (
    <button
      type="button"
      className={className}
      data-mode={mode}
      aria-label={label}
      title={bare ? label : undefined}
      tabIndex={bare ? -1 : undefined}
      onClick={(e) => { e.stopPropagation(); onCycle(); }}
    >
      <span className="recap-dot" style={{ ...style, ...dot }} />
    </button>
  );
  return bare ? button : <Tooltip content={label} position="top">{button}</Tooltip>;
});
