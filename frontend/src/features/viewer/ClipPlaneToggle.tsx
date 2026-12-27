import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { Popover } from '../../components/ui';
import { useTranslation } from '../../locales/useTranslation';
import { clipDepthAziElev, installClipGuard, type ClipOrientation, type ClipPrefs, type ClipTriple } from './clipPlane';
import './ClipPlaneToggle.css';

const ORIENTATIONS: ClipOrientation[] = ['axial', 'coronal', 'sagittal', 'view'];

/**
 * Toolbar switch for NiiVue's 3D clip plane. Volumes are cut; tracts and glass meshes stay whole.
 * The popover (orientation, depth, flip) opens when the plane is switched on and from the chevron.
 * State lives in renderPrefs (`useClipPrefs`, persisted).
 */
export const ClipPlaneToggle = React.memo(function ClipPlaneToggle(
  { nv, prefs, onChange }: { nv: any | null; prefs: ClipPrefs; onChange: (patch: Partial<ClipPrefs>) => void },
) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null);
  const restoreAll = useRef<boolean | undefined>(undefined);
  const target = useRef<ClipTriple>(clipDepthAziElev(prefs));
  target.current = clipDepthAziElev(prefs);

  // Put the clip-all option back when the toggle unmounts or the viewer changes.
  useEffect(() => () => {
    if (nv?.opts && restoreAll.current !== undefined) nv.opts.isClipAllVolumes = restoreAll.current;
    restoreAll.current = undefined;
  }, [nv]);

  // NiiVue drag-rotates / wheel-steps an active plane; keep it where the prefs say.
  useEffect(() => (nv ? installClipGuard(nv, () => target.current) : undefined), [nv]);

  const [depth, azi, elev] = clipDepthAziElev(prefs);
  const viewAzi = prefs.viewAziElev?.[0];
  const viewElev = prefs.viewAziElev?.[1];
  useEffect(() => {
    if (!nv) return;
    try {
      // Clip overlays (labels, lesions, maps) with the background; meshes and tracts are not volumes and stay whole.
      if (nv.opts) {
        if (prefs.on) {
          if (restoreAll.current === undefined) restoreAll.current = !!nv.opts.isClipAllVolumes;
          nv.opts.isClipAllVolumes = true;
        } else if (restoreAll.current !== undefined) {
          nv.opts.isClipAllVolumes = restoreAll.current;
          restoreAll.current = undefined;
        }
      }
      nv.setClipPlane?.([depth, azi, elev]);
    } catch { /* viewer not ready: re-applied on the next change */ }
  }, [nv, prefs.on, depth, azi, elev, viewAzi, viewElev]);

  if (!nv) return null;
  const label = t('viewer.clip.toggle');
  const pick = (o: ClipOrientation) => {
    if (o === 'view') {
      const sc = nv.scene ?? {};
      onChange({ orientation: o, viewAziElev: [Number(sc.renderAzimuth) || 0, Number(sc.renderElevation) || 0] });
    } else onChange({ orientation: o });
  };
  const toggle = () => {
    onChange({ on: !prefs.on });
    setOpen(!prefs.on);
  };

  return (
    <>
      <div className="glass-toolbar-group view-dock clip-toggle" ref={setAnchorEl}>
        <button
          type="button"
          className={`glass-tool-btn view-dock__btn ${prefs.on ? 'active' : ''}`}
          aria-pressed={prefs.on}
          onClick={toggle}
          data-tooltip={label}
          aria-label={label}
        >
          <Icon icon="solar:scissors-bold" width={16} />
        </button>
        {prefs.on && (
          <button
            type="button"
            className="glass-tool-btn view-dock__btn clip-toggle__more"
            aria-expanded={open}
            onClick={() => setOpen(o => !o)}
            data-tooltip={t('viewer.clip.tip')}
            aria-label={t('viewer.clip.tip')}
          >
            <Icon icon="solar:alt-arrow-down-bold" width={12} />
          </button>
        )}
      </div>
      <Popover open={open && prefs.on} anchorEl={anchorEl} onClose={() => setOpen(false)} width={260} className="clip-pop-host">
        <div className="clip-pop" data-testid="clip-popover">
          <div className="clip-pop__chips" role="radiogroup" aria-label={t('viewer.clip.tip')}>
            {ORIENTATIONS.map(o => (
              <button
                key={o}
                type="button"
                role="radio"
                aria-checked={prefs.orientation === o}
                className={`import-pop__chip${prefs.orientation === o ? ' is-selected' : ''}`}
                onClick={() => pick(o)}
              >
                {t(`viewer.clip.${o}`)}
              </button>
            ))}
          </div>
          <label className="clip-pop__row">
            <span className="clip-pop__label">{t('viewer.clip.depth')}</span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={prefs.depthPct}
              aria-label={t('viewer.clip.depth')}
              onChange={e => onChange({ depthPct: Number(e.target.value) })}
            />
          </label>
          <button
            type="button"
            className={`import-pop__chip clip-pop__flip${prefs.flip ? ' is-selected' : ''}`}
            aria-pressed={prefs.flip}
            onClick={() => onChange({ flip: !prefs.flip })}
          >
            {t('viewer.clip.flip')}
          </button>
        </div>
      </Popover>
      <div className="glass-toolbar-divider" />
    </>
  );
});

export default ClipPlaneToggle;
