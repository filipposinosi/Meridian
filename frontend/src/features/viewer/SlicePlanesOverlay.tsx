import React, { useEffect, useRef } from 'react';
import { find3DPane, getMvpFor3DPane } from '../../components/resection/niivueAdapter';
import { SLICE_PLANE_COLORS, SLICE_PLANE_CSS_VARS, computeSlicePlanes, tileCrossLines, type SlicePlaneAxis, type V3 } from './slicePlanes3D';

const FILL_ALPHA = 0.08;
const LINE_WIDTH = 1.5;

/** Volume bounding box in mm: frac2mm of the 8 unit-cube corners (matches the rendered cube, also for oblique grids). */
function volumeBox(nv: any): { min: V3; max: V3 } | null {
  if (!nv?.volumes?.length || typeof nv.frac2mm !== 'function') return null;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const m = nv.frac2mm([i & 1, (i >> 1) & 1, (i >> 2) & 1]);
    for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], m[k]); mx[k] = Math.max(mx[k], m[k]); }
  }
  return mn.every(Number.isFinite) && mx.every(Number.isFinite) ? { min: mn as unknown as V3, max: mx as unknown as V3 } : null;
}

function color(el: HTMLElement, axis: SlicePlaneAxis): string {
  return getComputedStyle(el).getPropertyValue(SLICE_PLANE_CSS_VARS[axis]).trim() || SLICE_PLANE_COLORS[axis];
}

function hexToRgba(hex: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

export interface SlicePlanesOverlayProps {
  /** NiiVue instance (state, so the overlay re-arms when the viewer is rebuilt). */
  nv: any;
  /** Planes through the 3D render. */
  enabled: boolean;
  /** Per-axis focus crosshair in the 2D tiles (same colours as the planes). */
  crosshair?: boolean;
}

/**
 * Translucent axial / coronal / sagittal planes through the 3D render at the crosshair, and the
 * per-axis focus crosshair in the 2D tiles, on a 2D canvas above NiiVue's (no GL changes). A rAF loop
 * runs only while either is on and repaints only when a cheap signature (mvp, crosshair, tiles,
 * pane rect, canvas size) changes.
 */
export const SlicePlanesOverlay: React.FC<SlicePlanesOverlayProps> = ({ nv, enabled, crosshair = false }) => {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext('2d');
    // Test canvases (jsdom stubs) lack the 2D API: draw nothing there.
    if (!cv || !ctx || typeof ctx.setTransform !== 'function') return;
    let raf = 0;
    let sig = '';
    let boxCache: { min: V3; max: V3 } | null = null;
    let boxKey = '';
    const clear = () => { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height); };

    const frame = () => {
      raf = requestAnimationFrame(frame);
      const glCv = nv?.canvas as HTMLCanvasElement | undefined;
      const cross = nv?.scene?.crosshairPos;
      const rect = glCv?.getBoundingClientRect();
      if (!glCv || !cross || !glCv.width || !glCv.height || !rect?.width || !rect.height) {
        if (sig !== 'none') { sig = 'none'; clear(); }
        return;
      }
      const pane = enabled ? find3DPane(nv) : null;
      const mvp = pane ? getMvpFor3DPane(nv, pane) : null;
      const tiles = crosshair
        ? ((nv.screenSlices ?? []) as any[]).filter(t => t?.axCorSag >= 0 && t.axCorSag <= 2 && t.leftTopMM && t.fovMM)
        : [];
      const dpr = window.devicePixelRatio || 1;
      const key = `${nv.volumes?.length ?? 0}:${nv.volumes?.[0]?.id ?? ''}`;
      if (key !== boxKey) { boxKey = key; boxCache = volumeBox(nv); }
      const box = mvp ? boxCache : null;
      const s = [
        mvp ? Array.from(mvp as ArrayLike<number>).join(',') : '-', cross[0], cross[1], cross[2], pane?.devLtwh.join(',') ?? '-',
        tiles.map(t => `${t.axCorSag}:${Array.from(t.leftTopWidthHeight).join(',')}:${Array.from(t.leftTopMM).join(',')}:${Array.from(t.fovMM).join(',')}`).join(';'),
        glCv.width, glCv.height, rect.width, rect.height, dpr, boxKey,
      ].join('|');
      if (s === sig) return;
      sig = s;

      const bw = Math.max(1, Math.round(rect.width * dpr)), bh = Math.max(1, Math.round(rect.height * dpr));
      if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
      clear();
      const mm = nv.frac2mm([cross[0], cross[1], cross[2]]);
      const at: V3 = [mm[0], mm[1], mm[2]];
      // GL-canvas pixels -> overlay backing pixels (NiiVue's backing store may be at dpr 1 or 2; the overlay is sized to the display ratio).
      ctx.setTransform(bw / glCv.width, 0, 0, bh / glCv.height, 0, 0);
      const unit = glCv.width / rect.width; // GL px per CSS px, keeps line width ~1.5 CSS px
      const cols = {
        axial: color(cv, 'axial'), coronal: color(cv, 'coronal'), sagittal: color(cv, 'sagittal'),
      };

      for (const tile of tiles) {
        const [l, t, w, h] = Array.from(tile.leftTopWidthHeight as ArrayLike<number>);
        ctx.save();
        ctx.beginPath();
        ctx.rect(l, t, w, h);
        ctx.clip();
        ctx.lineWidth = 1.25 * unit;
        for (const ln of tileCrossLines(tile, at)) {
          ctx.beginPath();
          ctx.moveTo(ln.x0, ln.y0);
          ctx.lineTo(ln.x1, ln.y1);
          ctx.strokeStyle = cols[ln.axis];
          ctx.stroke();
        }
        ctx.restore();
      }

      if (!pane || !mvp || !box) return;
      const r = computeSlicePlanes(mvp, pane.devLtwh, at, box.min, box.max);
      const [l, t, w, h] = pane.devLtwh;
      ctx.save();
      ctx.beginPath();
      ctx.rect(l, t, w, h);
      ctx.clip();
      const path = (poly: Array<[number, number]>) => {
        ctx.beginPath();
        poly.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
      };
      for (const p of r.planes) if (p.visible) { path(p.polygon); ctx.fillStyle = hexToRgba(cols[p.axis], FILL_ALPHA); ctx.fill(); }
      ctx.lineWidth = LINE_WIDTH * unit;
      ctx.lineJoin = 'round';
      for (const p of r.planes) if (p.visible) { path(p.polygon); ctx.strokeStyle = cols[p.axis]; ctx.stroke(); }
      if (r.point.visible) {
        ctx.beginPath();
        ctx.arc(r.point.x, r.point.y, 4 * unit, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = 1.5 * unit;
        ctx.strokeStyle = cols.axial;
        ctx.stroke();
      }
      ctx.restore();
    };

    if ((enabled || crosshair) && nv) raf = requestAnimationFrame(frame);
    clear();
    return () => { cancelAnimationFrame(raf); clear(); };
  }, [nv, enabled, crosshair]);

  return (
    <canvas
      ref={ref}
      className="slice-planes-overlay"
      aria-hidden="true"
      style={{
        position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 6,
        ['--slice-plane-axial' as any]: SLICE_PLANE_COLORS.axial,
        ['--slice-plane-coronal' as any]: SLICE_PLANE_COLORS.coronal,
        ['--slice-plane-sagittal' as any]: SLICE_PLANE_COLORS.sagittal,
      }}
    />
  );
};

export default SlicePlanesOverlay;
