import React, { useId, useRef, useState } from 'react';
import { useTranslation } from '../../locales/useTranslation';
import { CINE_SLIDERS, type CineBackdrop, type CineSlider } from './renderPrefs';
import { Toggle } from '../../components/ui/Toggle';
import { TransferFunctionEditor } from './TransferFunctionEditor';

export interface RenderPresetPickerProps {
  planningSafe: boolean;
  onPlanningSafeChange: (on: boolean) => void;
  /** The last apply failed: the 3D view may not show the selected look. */
  applyFailed?: boolean;
  /** Why the cinematic look fell back to planning-safe (shown with the failure). */
  fallbackReason?: string | null;
  /** The AO bake failed: the AO / shadow sliders are inert and greyed out. */
  aoFailed?: boolean;
  cineStatus?: any;
  /** GPU progressive path-tracing enabled. */
  progressive?: boolean;
  onProgressiveChange?: (on: boolean) => void;
  /** Current slider values; sliders show only when this and onCineChange are given and not planning-safe. */
  cine?: Record<CineSlider, number>;
  onCineChange?: (patch: Partial<Record<CineSlider, number>>) => void;
  /** Restores every slider to the look's defaults. */
  onCineReset?: () => void;
  /** Visible volume count; more than 4 under a cinematic look shows the layer-cap hint. */
  layerCount?: number;
  /** Render the viewer at the display's pixel ratio (capped at 2); the row shows when onHiDpiChange is given. */
  hiDpi?: boolean;
  onHiDpiChange?: (on: boolean) => void;
  backdrop?: CineBackdrop;
  onBackdropChange?: (b: CineBackdrop) => void;
  lightAngles?: { azimuth: number; elevation: number };
  onLightAnglesChange?: (azimuth: number, elevation: number) => void;
  onLightingPreset?: (patch: Record<string, number>) => void;
  nv?: any;
  volume?: any;
  subject?: string;
  path?: string;
  /** Tissue-capable layers; with more than one the tissue tab offers a switch between them (the edited layer is `path`). */
  tissueLayers?: Array<{ path: string; name: string }>;
  onTissueLayerChange?: (path: string) => void;
}

const DEFAULT_SLIDER: Record<CineSlider, number> = {
  contrast: 1.35,
  ao: 1.2,
  shadow: 0.75,
  subsurface: 0.3,
  specular: 0.3,
  rim: 0,
  boundary: 0,
  peelMm: 0,
  depthCue: 0,
  exposure: 0.85,
};

const LIGHTING_PRESETS = [
  {
    id: 'studio',
    labelKey: 'viewer.renderPicker.lightStudio',
    patch: { lightAzimuth: 35, lightElevation: 40, subsurface: 0.45, shadow: 0.75, ao: 1.1, specular: 0.35, rim: 0.15 },
  },
  {
    id: 'raking',
    labelKey: 'viewer.renderPicker.lightRaking',
    patch: { lightAzimuth: 75, lightElevation: 22, subsurface: 0.30, shadow: 0.90, ao: 1.35, specular: 0.25, rim: 0.10 },
  },
  {
    id: 'orTop',
    labelKey: 'viewer.renderPicker.lightOrTop',
    patch: { lightAzimuth: 0, lightElevation: 72, subsurface: 0.50, shadow: 0.65, ao: 1.0, specular: 0.45, rim: 0.05 },
  },
  {
    id: 'backlit',
    labelKey: 'viewer.renderPicker.lightBacklit',
    patch: { lightAzimuth: 145, lightElevation: 28, subsurface: 0.85, shadow: 0.80, ao: 1.15, specular: 0.40, rim: 0.65 },
  },
];

/** 3D render look: Planning-safe switch + the full cinematic studio controls. */
export const RenderPresetPicker: React.FC<RenderPresetPickerProps> = ({
  planningSafe,
  onPlanningSafeChange,
  applyFailed = false,
  fallbackReason = null,
  aoFailed = false,
  cineStatus,
  progressive,
  onProgressiveChange,
  cine,
  onCineChange,
  onCineReset,
  layerCount = 0,
  hiDpi = true,
  onHiDpiChange,
  backdrop = 'obsidian',
  onBackdropChange,
  lightAngles,
  onLightAnglesChange,
  onLightingPreset,
  nv,
  volume,
  subject,
  path,
  tissueLayers,
  onTissueLayerChange,
}) => {
  const { t } = useTranslation();
  const hintId = useId();
  const sphereId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<'studio' | 'tissue'>('studio');
  const sphereDraggingRef = useRef(false);

  const hasTissueTab = !!(nv && volume && subject && path);
  const layerSelectId = useId();
  const editedName = tissueLayers?.find(l => l.path === path)?.name ?? path?.split('/').pop() ?? '';

  const showGpuStatus = !planningSafe && (progressive ?? true) && !!cineStatus && ((cineStatus.maxSamples ?? 0) > 1 || cineStatus.state === 'active');
  const maxSpp = cineStatus?.maxSamples ?? 12;
  const curSpp = cineStatus?.sample ?? 1;
  const isConverged = !!cineStatus?.converged || curSpp >= maxSpp;

  // Light sphere calculation
  const azRad = ((lightAngles?.azimuth ?? 35) * Math.PI) / 180;
  const elRad = ((lightAngles?.elevation ?? 40) * Math.PI) / 180;
  const lx = Math.cos(elRad) * Math.sin(azRad);
  const ly = Math.sin(elRad);
  const dotX = 24 + lx * 20;
  const dotY = 24 - ly * 20;

  const updateSphereAngle = (clientX: number, clientY: number, target: HTMLElement) => {
    const rect = target.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const R = 20;
    let dx = (px - 24) / R;
    let dy = -(py - 24) / R;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d > 1) {
      dx /= d;
      dy /= d;
    }
    const dz = Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy));
    const elevation = Math.round(Math.asin(dy) * (180 / Math.PI));
    const azimuth = Math.round(Math.atan2(dx, dz) * (180 / Math.PI));
    onLightAnglesChange?.(azimuth, elevation);
  };

  const onSpherePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    sphereDraggingRef.current = true;
    updateSphereAngle(e.clientX, e.clientY, e.currentTarget);
  };

  const onSpherePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sphereDraggingRef.current) return;
    updateSphereAngle(e.clientX, e.clientY, e.currentTarget);
  };

  const onSpherePointerUp = () => {
    sphereDraggingRef.current = false;
  };

  const handleLightingPresetClick = (preset: typeof LIGHTING_PRESETS[number]) => {
    onLightingPreset?.(preset.patch);
    onLightAnglesChange?.(preset.patch.lightAzimuth, preset.patch.lightElevation);
    onCineChange?.({
      subsurface: preset.patch.subsurface,
      shadow: preset.patch.shadow,
      ao: preset.patch.ao,
      specular: preset.patch.specular,
      rim: preset.patch.rim,
    });
  };

  return (
    <div className="render-picker" role="group" aria-label={t('viewer.renderPicker.group')}>
      {/* Top Switches */}
      <div className="render-picker__row">
        <span className="glass-label">{t('viewer.renderPicker.planningSafe')}</span>
        <Toggle
          checked={planningSafe}
          onChange={onPlanningSafeChange}
          ariaLabel={t('viewer.renderPicker.planningSafe')}
          ariaDescribedBy={hintId}
        />
      </div>

      {onHiDpiChange && (
        <div className="render-picker__row">
          <span className="glass-label">{t('viewer.renderPicker.hiDpi')}</span>
          <Toggle
            checked={hiDpi}
            onChange={onHiDpiChange}
            ariaLabel={t('viewer.renderPicker.hiDpi')}
            ariaDescribedBy={hintId + 'd'}
          />
        </div>
      )}

      {!planningSafe && onProgressiveChange && (
        <div className="render-picker__row" title={t('viewer.renderPicker.gpuPathTracingHint')}>
          <span className="glass-label">{t('viewer.renderPicker.gpuPathTracing')}</span>
          <Toggle
            checked={!!progressive}
            onChange={onProgressiveChange}
            ariaLabel={t('viewer.renderPicker.gpuPathTracing')}
          />
        </div>
      )}

      {/* Tabs if volume/tissue is available */}
      {!planningSafe && hasTissueTab && (
        <div className="render-picker__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'studio'}
            className={`render-picker__tab${activeTab === 'studio' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('studio')}
          >
            {t('viewer.renderPicker.tabStudio')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tissue'}
            className={`render-picker__tab${activeTab === 'tissue' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('tissue')}
          >
            {t('viewer.renderPicker.tabTissue')}
          </button>
        </div>
      )}

      {/* GPU Path-Tracing Progressive Convergence Status */}
      {showGpuStatus && (
        <div className="render-picker__gpu-status" role="status" aria-label="GPU progressive path-tracing">
          <div className="render-picker__gpu-info">
            <span className="render-picker__gpu-label">
              GPU · {curSpp}/{maxSpp} SPP
            </span>
            <span className={isConverged ? 'render-picker__gpu-converged' : 'render-picker__gpu-label'}>
              {isConverged ? t('viewer.renderPicker.gpuConverged') : t('viewer.renderPicker.gpuRefining')}
            </span>
          </div>
          <div className="render-picker__gpu-track">
            <div
              className="render-picker__gpu-fill"
              style={{
                transform: `scaleX(${Math.min(100, Math.round((curSpp / maxSpp) * 100)) / 100})`,
              }}
            />
          </div>
        </div>
      )}

      {/* Tissue Tab View */}
      {!planningSafe && hasTissueTab && (
        <div
          className="render-picker__tissue-pane"
          style={{ display: activeTab === 'tissue' ? 'flex' : 'none' }}
        >
          {tissueLayers && tissueLayers.length > 1 && onTissueLayerChange ? (
            <div className="render-picker__row">
              <label className="glass-label" htmlFor={layerSelectId}>{t('viewer.renderPicker.tissueLayer')}</label>
              <select id={layerSelectId} className="render-picker__select" value={path} onChange={e => onTissueLayerChange(e.target.value)}>
                {tissueLayers.map(l => <option key={l.path} value={l.path}>{l.name}</option>)}
              </select>
            </div>
          ) : (
            <div className="render-picker__row">
              <span className="glass-label">{t('viewer.renderPicker.tissueLayer')}</span>
              <span className="render-picker__value render-picker__layer-name" title={editedName}>{editedName}</span>
            </div>
          )}
          <TransferFunctionEditor key={volume.id} nv={nv} volume={volume} subject={subject} path={path} />
        </div>
      )}

      {/* Studio Optics & Lighting View */}
      <div
        className="render-picker__studio-pane"
        style={{ display: !hasTissueTab || activeTab === 'studio' ? 'contents' : 'none' }}
      >
          <span className="render-picker__hint">{t('viewer.renderPicker.globalHint')}</span>
          {/* 3D Backdrop Selector */}
          {!planningSafe && onBackdropChange && (
            <div className="render-picker__row">
              <span className="glass-label">{t('viewer.renderPicker.backdrop')}</span>
              <div className="cp-seg" role="group" aria-label={t('viewer.renderPicker.backdrop')}>
                <button
                  type="button"
                  aria-pressed={backdrop === 'obsidian'}
                  className={backdrop === 'obsidian' ? 'is-active' : ''}
                  onClick={() => onBackdropChange('obsidian')}
                >
                  {t('viewer.renderPicker.backdropObsidian')}
                </button>
                <button
                  type="button"
                  aria-pressed={backdrop === 'slate'}
                  className={backdrop === 'slate' ? 'is-active' : ''}
                  onClick={() => onBackdropChange('slate')}
                >
                  {t('viewer.renderPicker.backdropSlate')}
                </button>
                <button
                  type="button"
                  aria-pressed={backdrop === 'theme'}
                  className={backdrop === 'theme' ? 'is-active' : ''}
                  onClick={() => onBackdropChange('theme')}
                >
                  {t('viewer.renderPicker.backdropTheme')}
                </button>
              </div>
            </div>
          )}

          {/* 2D Light Sphere & Surgical Lighting Presets */}
          {!planningSafe && lightAngles && onLightAnglesChange && (
            <div className="render-picker__lighting">
              <div className="render-picker__lighting-header">
                <span className="glass-label">{t('viewer.renderPicker.lightingHeading')}</span>
                <span className="render-picker__value render-picker__angle-value">
                  {`${lightAngles.azimuth > 0 ? '+' : ''}${lightAngles.azimuth}°, ${lightAngles.elevation > 0 ? '+' : ''}${lightAngles.elevation}°`}
                </span>
              </div>
              <div className="render-picker__lighting-body">
                <div
                  className="render-picker__sphere-wrap"
                  title={t('viewer.renderPicker.lightDirection')}
                  role="application"
                  aria-label={t('viewer.renderPicker.lightDirection')}
                  onPointerDown={onSpherePointerDown}
                  onPointerMove={onSpherePointerMove}
                  onPointerUp={onSpherePointerUp}
                  onPointerCancel={onSpherePointerUp}
                >
                  <svg width="48" height="48" viewBox="0 0 48 48" className="render-picker__sphere-svg">
                    <defs>
                      <radialGradient
                        id={`sphereGrad_${sphereId}`}
                        cx={`${Math.max(10, Math.min(90, (dotX / 48) * 100))}%`}
                        cy={`${Math.max(10, Math.min(90, (dotY / 48) * 100))}%`}
                        r="65%"
                      >
                        <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
                        <stop offset="25%" stopColor="#cbd5e1" stopOpacity="0.75" />
                        <stop offset="70%" stopColor="#334155" stopOpacity="0.85" />
                        <stop offset="100%" stopColor="#0f172a" stopOpacity="0.95" />
                      </radialGradient>
                    </defs>
                    <circle
                      cx="24"
                      cy="24"
                      r="21"
                      fill={`url(#sphereGrad_${sphereId})`}
                      stroke="rgba(255,255,255,0.22)"
                      strokeWidth="1.5"
                    />
                    <circle cx={dotX} cy={dotY} r="3.5" fill="#ffffff" />
                  </svg>
                </div>
                <div className="render-picker__presets-grid">
                  {LIGHTING_PRESETS.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className="render-picker__preset-chip"
                      onClick={() => handleLightingPresetClick(p)}
                    >
                      {t(p.labelKey)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Sliders */}
          {cine && onCineChange && !planningSafe && (Object.keys(CINE_SLIDERS) as CineSlider[]).map(k => {
            const inert = aoFailed && (k === 'ao' || k === 'shadow');
            const val = cine[k] ?? DEFAULT_SLIDER[k];
            const step = k === 'peelMm' ? '0.5' : '0.05';
            return (
              <label key={k} className={`render-picker__row${inert ? ' render-picker__row--muted' : ''}`}>
                <span className="glass-label">{t(`viewer.renderPicker.${k}`)}</span>
                <input
                  type="range"
                  min={CINE_SLIDERS[k][0]}
                  max={CINE_SLIDERS[k][1]}
                  step={step}
                  value={val}
                  disabled={inert}
                  aria-label={t(`viewer.renderPicker.${k}`)}
                  onChange={e => onCineChange({ [k]: parseFloat(e.target.value) })}
                  className="glass-slider glass-slider--sm"
                />
                <output className="render-picker__value">{val.toFixed(2)}</output>
              </label>
            );
          })}

          {cine && onCineChange && onCineReset && !planningSafe && (
            <button type="button" className="render-picker__reset" onClick={onCineReset}>
              {t('viewer.renderPicker.reset')}
            </button>
          )}
      </div>

      <span id={hintId} className="render-picker__hint">
        {t('viewer.renderPicker.planningSafeTip')}
      </span>
      {onHiDpiChange && (
        <span id={hintId + 'd'} className="render-picker__hint">
          {t('viewer.renderPicker.hiDpiTip')}
        </span>
      )}
      {!planningSafe && layerCount > 4 && (
        <span className="render-picker__hint">{t('viewer.renderPicker.layerCapHint')}</span>
      )}
      {applyFailed && (
        <span className="render-picker__error" role="alert">
          {t('viewer.renderPicker.applyFailed')}
          {fallbackReason ? ` (${fallbackReason})` : ''}
        </span>
      )}
    </div>
  );
};

export default RenderPresetPicker;
