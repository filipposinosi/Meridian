import React from 'react';
import './states.css';

interface LoadingStateProps {
  message?: string;
  size?: 'sm' | 'md' | 'lg';
  /** `ripple`: a voxel grid pulsing outward from its centre, for the viewer stage. */
  variant?: 'spinner' | 'ripple';
}

const GRID = 9;
/** Distance of each cell from the grid centre: it sets the cell's delay, so the pulse travels outward. */
const RIPPLE_CELLS = Array.from({ length: GRID * GRID }, (_, i) =>
  Math.hypot((i % GRID) - (GRID - 1) / 2, Math.floor(i / GRID) - (GRID - 1) / 2));

export const LoadingState: React.FC<LoadingStateProps> = ({
  message,
  size = 'md',
  variant = 'spinner',
}) => (
  <div className={`loading-state ${variant === 'ripple' ? 'loading-state--ripple' : ''}`} role={variant === 'ripple' ? 'status' : undefined}>
    {variant === 'ripple' ? (
      <div className="grid-ripple" aria-hidden="true">
        {RIPPLE_CELLS.map((d, i) => <span key={i} style={{ '--d': d.toFixed(2) } as React.CSSProperties} />)}
      </div>
    ) : (
      <div className={`loading-state__spinner ${size !== 'md' ? `loading-state__spinner--${size}` : ''}`} />
    )}
    {message && <p className="loading-state__message">{message}</p>}
  </div>
);

export default LoadingState;
