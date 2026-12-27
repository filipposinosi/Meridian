import React, { useEffect } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';

/**
 * One switch for the focus guides: the 3D slice planes and the per-axis 2D crosshair, both drawn
 * by SlicePlanesOverlay in the plane colours. NiiVue's own single-colour crosshair is kept off.
 * State lives in renderPrefs (`slicePlanes`, persisted).
 */
export const CrosshairToggle = React.memo(function CrosshairToggle(
  { nv, on, onChange }: { nv: any | null; on: boolean; onChange: (on: boolean) => void },
) {
  const { t } = useTranslation();

  useEffect(() => {
    try { nv?.setCrosshairWidth?.(0); nv?.setCrosshairColor?.([0, 0, 0, 0]); } catch { /* best-effort */ }
  }, [nv]);

  if (!nv) return null;
  const label = t('viewer.crosshair.toggle');
  return (
    <>
      <div className="glass-toolbar-group view-dock">
        <button
          type="button"
          className={`glass-tool-btn view-dock__btn ${on ? 'active' : ''}`}
          aria-pressed={on}
          onClick={() => onChange(!on)}
          data-tooltip={label}
          aria-label={label}
        >
          <Icon icon="solar:target-bold" width={16} />
        </button>
      </div>
      <div className="glass-toolbar-divider" />
    </>
  );
});

export default CrosshairToggle;
