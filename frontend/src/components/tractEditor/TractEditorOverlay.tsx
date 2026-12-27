import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { TractEditorApi } from './useTractEditor';
import { normalizeRect } from './screenSpace';
import { PaneInfo } from './projection';
import { useTranslation } from '../../locales/useTranslation';
import './TractEditor.css';

interface Props {
  api: TractEditorApi;
  /** The Niivue <canvas> element — used to size & position our overlays. */
  niivueCanvas: HTMLCanvasElement | null;
  /** Optional callback for export button - if provided, overrides default exportEdited behavior */
  onExport?: () => void;
  /**
   * When true the floating bottom bar is not rendered here — the host embeds
   * <TractEditorTools> inside its own anchored toolbox (e.g. below a toolbar icon).
   */
  hideBar?: boolean;
}

/** Get the offset of `child` relative to `ancestor` in CSS pixels. */
function getOffsetWithin(child: HTMLElement, ancestor: HTMLElement): { left: number; top: number; width: number; height: number } {
  const cr = child.getBoundingClientRect();
  const ar = ancestor.getBoundingClientRect();
  return { left: cr.left - ar.left, top: cr.top - ar.top, width: cr.width, height: cr.height };
}

const PANE_LABEL: Record<number, string> = {
  0: 'axial', 1: 'coronal', 2: 'sagittal', 4: '3D',
};

function paneKey(p: PaneInfo): string {
  return `${p.axCorSag}:${Math.round(p.rect.left)}:${Math.round(p.rect.top)}:${Math.round(p.rect.width)}:${Math.round(p.rect.height)}`;
}
function samePanes(a: PaneInfo[], b: PaneInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (paneKey(a[i]) !== paneKey(b[i])) return false;
  }
  return true;
}

/**
 * The tract-editor control set (primitive pickers, counts, history, export).
 * Rendered inside the floating bottom bar by this overlay, or embedded in an
 * external toolbox via `hideBar` on the overlay.
 */
export const TractEditorTools: React.FC<{ api: TractEditorApi; onExport?: () => void }> = ({ api, onExport }) => {
  // Total counts across all loaded tracts.
  let totalAll = 0, deletedAll = 0, previewAll = 0;
  Object.values(api.counts).forEach(c => { totalAll += c.total; deletedAll += c.deleted; previewAll += c.preview; });
  const remainingAll = totalAll - deletedAll;

  return (
    <>
      <div className='te-group' role='group' aria-label='Primitive'>
        <button
          className={`te-btn ${api.primitiveType === 'box' ? 'active' : ''}`}
          onClick={() => api.setPrimitiveType('box')}
          aria-pressed={api.primitiveType === 'box'}
          aria-label='Box selection (B)'
          title='Box selection (B)'
        ><Icon icon='solar:crop-bold-duotone' width={18} /></button>
        <button
          className={`te-btn ${api.primitiveType === 'line' ? 'active' : ''}`}
          onClick={() => api.setPrimitiveType('line')}
          aria-pressed={api.primitiveType === 'line'}
          aria-label='Lasso selection (L)'
          title='Lasso selection (L)'
        ><Icon icon='solar:pen-new-square-bold-duotone' width={18} /></button>
      </div>

      {api.primitiveType === 'line' && (
        <label className='te-slider' title='Tube radius (pixels)'>
          <Icon icon='solar:ruler-bold-duotone' width={14} />
          <input
            type='range' min={2} max={60} step={1}
            value={api.lineRadius}
            onChange={e => api.setLineRadius(parseInt(e.target.value, 10))}
          />
          <span>{api.lineRadius}px</span>
        </label>
      )}

      <div className='te-counts' title='Total / preview-selected / remaining'>
        <span>{totalAll}</span>
        <Icon icon='solar:alt-arrow-right-linear' width={12} />
        <span className='te-preview'>{previewAll}</span>
        <Icon icon='solar:alt-arrow-right-linear' width={12} />
        <span className='te-remain'>{remainingAll}</span>
      </div>

      <div className='te-group'>
        <button className='te-btn' onClick={api.cancelPrimitive} title='Cancel selection (Esc)'>
          <Icon icon='solar:close-circle-bold-duotone' width={18} />
        </button>
        <button className='te-btn' onClick={api.undo} disabled={!api.canUndo} title='Undo'>
          <Icon icon='solar:undo-left-bold-duotone' width={18} />
        </button>
        <button className='te-btn' onClick={api.redo} disabled={!api.canRedo} title='Redo'>
          <Icon icon='solar:undo-right-bold-duotone' width={18} />
        </button>
        <button className='te-btn' onClick={api.resetAll} title='Reset all deletions'>
          <Icon icon='solar:restart-bold-duotone' width={18} />
        </button>
        <button className='te-btn te-export' onClick={onExport || api.exportEdited} title='Export edited tractogram (.tck)'>
          <Icon icon='solar:download-bold-duotone' width={18} />
        </button>
      </div>
    </>
  );
};

/**
 * Transparent overlay layer that mirrors Niivue's panes (axial / coronal /
 * sagittal / 3D). One small canvas per pane captures pointer events and draws
 * the active primitive in pane-local CSS pixels. Selection is computed by
 * `useTractEditor` using the matching per-pane projection.
 */
const TractEditorOverlay: React.FC<Props> = ({ api, niivueCanvas, onExport, hideBar }) => {
  const { t } = useTranslation();
  const [panes, setPanes] = useState<PaneInfo[]>([]);
  const canvasRefs = useRef<Map<string, HTMLCanvasElement>>(new Map());
  const [canvasOffset, setCanvasOffset] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // Poll Niivue's `screenSlices` while edit mode is on. Niivue computes them on
  // each draw, so we re-read on RAF to stay synced with any layout change.
  useEffect(() => {
    if (!api.editMode) { setPanes([]); setCanvasOffset(null); return; }
    let alive = true;
    const tick = () => {
      if (!alive) return;
      const next = api.getAllPanes();
      setPanes(prev => samePanes(prev, next) ? prev : next);
      // Track the Niivue canvas position within its direct parent element.
      // parentElement is always available (unlike offsetParent which can be null
      // when overflow:hidden or position:fixed is in the ancestor chain).
      if (niivueCanvas && niivueCanvas.parentElement) {
        const off = getOffsetWithin(niivueCanvas, niivueCanvas.parentElement);
        setCanvasOffset(prev =>
          prev && prev.left === off.left && prev.top === off.top && prev.width === off.width && prev.height === off.height
            ? prev : off
        );
      }
      requestAnimationFrame(tick);
    };
    tick();
    return () => { alive = false; };
  }, [api.editMode, api, niivueCanvas]);

  // Resize the drawing buffer of every pane canvas to its rect * DPR and redraw.
  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    for (const p of panes) {
      const c = canvasRefs.current.get(paneKey(p));
      if (!c) continue;
      const w = Math.max(1, Math.floor(p.rect.width  * dpr));
      const h = Math.max(1, Math.floor(p.rect.height * dpr));
      if (c.width !== w)  c.width  = w;
      if (c.height !== h) c.height = h;
    }
    drawAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panes]);

  /** Draw the active primitive on the pane it belongs to; clear all others. */
  const drawAll = () => {
    const dpr = window.devicePixelRatio || 1;
    const active = api.activePane;
    for (const p of panes) {
      const c = canvasRefs.current.get(paneKey(p));
      if (!c) continue;
      const ctx = c.getContext('2d');
      if (!ctx) continue;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, c.width / dpr, c.height / dpr);
      if (!api.editMode) continue;
      if (!active || paneKey(active) !== paneKey(p)) continue;
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(255, 64, 64, 0.95)';
      ctx.fillStyle   = 'rgba(255, 64, 64, 0.12)';
      ctx.lineWidth = 1.5;
      if (api.activeRect) {
        const r = normalizeRect(api.activeRect);
        ctx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
        ctx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
      } else if (api.activeLine) {
        const l = api.activeLine;
        ctx.beginPath();
        ctx.moveTo(l.x0, l.y0); ctx.lineTo(l.x1, l.y1);
        ctx.lineWidth = Math.max(2, l.radius * 2);
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(255, 64, 64, 0.35)';
        ctx.stroke();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255, 64, 64, 0.95)';
        ctx.beginPath();
        ctx.moveTo(l.x0, l.y0); ctx.lineTo(l.x1, l.y1);
        ctx.stroke();
      }
    }
  };

  // Redraw primitive whenever state changes.
  useEffect(() => { drawAll(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ },
    [api.editMode, api.activeRect, api.activeLine, api.activePane, panes]);

  // Pointer handlers — pane-local CSS pixels. Each canvas knows its pane.
  const localXY = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onDown = (pane: PaneInfo) => (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!api.editMode || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    const { x, y } = localXY(e);
    api.beginDraw(pane, x, y);
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!api.editMode) return;
    const { x, y } = localXY(e);
    api.updateDraw(x, y);
  };
  const onUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!api.editMode) return;
    try { (e.currentTarget as HTMLCanvasElement).releasePointerCapture(e.pointerId); } catch {}
    api.endDraw();
  };

  // Keyboard shortcuts (active while edit mode is on).
  useEffect(() => {
    if (!api.editMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape')           { api.cancelPrimitive(); e.preventDefault(); }
      else if (e.key === 'b' || e.key === 'B') api.setPrimitiveType('box');
      else if (e.key === 'l' || e.key === 'L') api.setPrimitiveType('line');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [api]);

  if (!niivueCanvas) return null;

  // The pane rects from Niivue are relative to the canvas origin.
  // We wrap all pane canvases in a div positioned exactly over the Niivue canvas
  // within the container, so left/top pane offsets are correctly canvas-relative.
  const off = canvasOffset;
  return (
    <>
      {api.editMode && (
        <div
          style={{
            position: 'absolute',
            left:   off ? `${off.left}px` : 0,
            top:    off ? `${off.top}px`  : 0,
            width:  off ? `${off.width}px`  : '100%',
            height: off ? `${off.height}px` : '100%',
            pointerEvents: 'none',
          }}
        >
          {panes.map(p => {
            const k = paneKey(p);
            return (
              <canvas
                key={k}
                role="img"
                aria-label={t('common.tractEditorCanvas')}
                data-pane={PANE_LABEL[p.axCorSag] ?? 'unknown'}
                ref={node => {
                  if (node) canvasRefs.current.set(k, node);
                  else      canvasRefs.current.delete(k);
                }}
                className='tract-editor-overlay active'
                style={{
                  left:   `${p.rect.left}px`,
                  top:    `${p.rect.top}px`,
                  width:  `${p.rect.width}px`,
                  height: `${p.rect.height}px`,
                }}
                onPointerDown={onDown(p)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
              />
            );
          })}
        </div>
      )}
      {api.editMode && !hideBar && (
        <div className='tract-editor-bar'>
          <TractEditorTools api={api} onExport={onExport} />
        </div>
      )}
    </>
  );
};

export default TractEditorOverlay;
