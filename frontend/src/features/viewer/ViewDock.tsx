import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import { animateView, startAutoRotate, VIEW_PRESETS, type ViewAngles, type ViewPresetId } from './cameraViews';

export interface ViewDockProps {
  /** The NiiVue instance; null until the viewer exists. */
  nv: any | null;
  /** The default 3D view captured after NiiVue init. Stable identity (Reset target). */
  getHomeView: () => ViewAngles | null;
}

const PRESET_IDS: ViewPresetId[] = ['left', 'right', 'top', 'bottom', 'front', 'back'];
// Anatomical axis letters (S superior, I inferior, A anterior, P posterior) read the same in every locale;
// the words live in the tooltip and aria label.
const GLYPH: Record<ViewPresetId, string> = { left: 'L', right: 'R', top: 'S', bottom: 'I', front: 'A', back: 'P' };

/**
 * Standard 3D views and auto-rotate, rendered inside the bottom command bar. Clicking a view or
 * Reset stops the spin; a pointerdown on the 3D canvas stops it too.
 */
export const ViewDock = React.memo(function ViewDock({ nv, getHomeView }: ViewDockProps) {
  const { t } = useTranslation();
  const [rotating, setRotating] = useState(false);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const tweenRef = useRef<(() => void) | null>(null);

  const onCanvasStop = useCallback(() => {
    stopRef.current = null;
    setRotating(false);
  }, []);

  const stopRotation = useCallback(() => {
    stopRef.current?.();
    stopRef.current = null;
    setRotating(false);
  }, []);

  // Stop the spin and any tween when the viewer changes or the dock unmounts. A changed viewer also clears
  // the pressed state, so aria-pressed never outlives the spin it describes.
  useEffect(() => {
    setRotating(false);
    return () => {
      stopRef.current?.();
      stopRef.current = null;
      tweenRef.current?.();
      tweenRef.current = null;
    };
  }, [nv]);

  // The six view letters live in one popover so the bar stays narrow next to the index panel and inspector.
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); triggerRef.current?.focus(); } };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const go = (target: ViewAngles) => {
    if (!nv) return;
    stopRotation();
    tweenRef.current = animateView(nv, target);
  };

  const toggleRotate = () => {
    if (stopRef.current) {
      stopRotation();
      return;
    }
    if (!nv) return;
    tweenRef.current?.();
    stopRef.current = startAutoRotate(nv, undefined, onCanvasStop);
    setRotating(true);
  };

  return (
    <div ref={rootRef} className="glass-toolbar-group view-dock" role="group" aria-label={t('viewer.viewDock.group')}>
      <button
        ref={triggerRef}
        type="button"
        className={`glass-tool-btn view-dock__btn ${open ? 'active' : ''}`}
        disabled={!nv}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen(o => !o)}
        data-tooltip={open ? undefined : t('viewer.viewDock.views')}
        aria-label={t('viewer.viewDock.views')}
      >
        <Icon icon="solar:compass-bold" width={16} />
      </button>
      {open && (
        <div className="view-dock__pop" role="group" aria-label={t('viewer.viewDock.views')}>
          {PRESET_IDS.map(id => {
            const label = t(`viewer.viewDock.${id}`);
            return (
              <button
                key={id}
                type="button"
                className="glass-tool-btn view-dock__btn"
                onClick={() => { go(VIEW_PRESETS[id]); setOpen(false); }}
                data-tooltip={label}
                aria-label={label}
              >
                {GLYPH[id]}
              </button>
            );
          })}
        </div>
      )}
      <button
        type="button"
        className="glass-tool-btn view-dock__btn"
        disabled={!nv}
        onClick={() => {
          const home = getHomeView();
          if (home) go(home);
        }}
        data-tooltip={t('viewer.viewDock.reset')}
        aria-label={t('viewer.viewDock.reset')}
      >
        <Icon icon="solar:restart-bold" width={16} />
      </button>
      <button
        type="button"
        className={`glass-tool-btn view-dock__btn ${rotating ? 'active' : ''}`}
        disabled={!nv}
        onClick={toggleRotate}
        aria-pressed={rotating}
        data-tooltip={t('viewer.viewDock.autoRotate')}
        aria-label={t('viewer.viewDock.autoRotate')}
      >
        <Icon icon="solar:refresh-bold" width={16} />
      </button>
    </div>
  );
});
