import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import i18n from 'i18next';
import {
  buildNiivue3DProjection,
  buildSliceProjection,
  getAllPanes,
  getRender3DRect,
  getVolumeExtents,
  readSceneInfo,
  PaneInfo,
  ProjectionResult,
  Render3DRect,
} from './projection';
import {
  ScreenLine,
  ScreenRect,
  normalizeRect,
  segmentIntersectsCapsule2D,
  segmentIntersectsRect,
} from './screenSpace';
import { triggerDownload, writeTckFile } from './tckWriter';

export type PrimitiveType = 'box' | 'line';

/** Snapshot of a tract mesh's original (pre-edit) data. */
interface MeshSnapshot {
  pts: Float32Array;
  offsetPt0: Uint32Array;
  numStreamlines: number;
}

/** History entry — set of streamline ids deleted per mesh in one commit. */
interface HistoryEntry {
  perMesh: Map<string, number[]>;
}

export interface MeshCounts {
  total: number;
  deleted: number;
  preview: number;
}

interface UseTractEditorArgs {
  nvRef: React.MutableRefObject<any>;
  /** Map from mesh path -> NVMesh instance (currently rendered). */
  meshOverlayMap: Record<string, any>;
  /** Optional notification function. */
  notify?: (msg: string, kind?: 'info' | 'success' | 'warning' | 'error', ttl?: number) => void;
  /** True while tissue is displaced: the tract points on screen are not the real ones, so editing is refused. */
  isDisplaced?: () => boolean;
}

export interface TractEditorApi {
  // mode
  editMode: boolean;
  setEditMode: (mode: boolean) => void;
  toggleEditMode: () => void;
  // export
  exportEdited: () => void;
  getEditedBlob: (tractPath?: string) => Blob | null;

  // primitive
  primitiveType: PrimitiveType;
  setPrimitiveType: (t: PrimitiveType) => void;
  lineRadius: number;
  setLineRadius: (r: number) => void;
  activeRect: ScreenRect | null;
  activeLine: ScreenLine | null;
  /** Which pane the in-flight primitive belongs to (null when nothing drawn). */
  activePane: PaneInfo | null;

  // overlay interaction — coords are pane-local CSS pixels.
  beginDraw: (pane: PaneInfo, x: number, y: number) => void;
  updateDraw: (x: number, y: number) => void;
  endDraw: () => void;
  cancelPrimitive: () => void;

  // edits
  commitDelete: () => void;
  undo: () => void;
  redo: () => void;
  resetAll: () => void;
  clearMeshState: (path: string) => void;
  canUndo: boolean;
  canRedo: boolean;

  // counts (per mesh path)
  counts: Record<string, MeshCounts>;

  /** Returns the current 3D-render-pane rect (CSS pixels) inside the Niivue canvas, or null. */
  getRender3DRect: () => Render3DRect | null;
  /** Returns all panes (axial / coronal / sagittal / 3D) with rects in CSS pixels. */
  getAllPanes: () => PaneInfo[];
}

export function useTractEditor({ nvRef, meshOverlayMap, notify, isDisplaced }: UseTractEditorArgs): TractEditorApi {
  // ---------------- public state ----------------
  const [editMode, setEditMode] = useState(false);
  const [primitiveType, _setPrimitiveType] = useState<PrimitiveType>('line');
  const [lineRadius, setLineRadius] = useState<number>(8); // pixels
  const [activeRect, setActiveRect] = useState<ScreenRect | null>(null);
  const [activeLine, setActiveLine] = useState<ScreenLine | null>(null);
  /** Pane the in-flight primitive lives in. Set by `beginDraw`. */
  const [activePane, setActivePane] = useState<PaneInfo | null>(null);
  const setPrimitiveType = useCallback((t: PrimitiveType) => {
    _setPrimitiveType(t);
    // Clear any in-flight primitive when switching type so preview is sane.
    setActiveRect(null);
    setActiveLine(null);
    setActivePane(null);
  }, []);
  const [counts, setCounts] = useState<Record<string, MeshCounts>>({});
  const [historyVersion, setHistoryVersion] = useState(0);

  // ---------------- internal refs ----------------
  const originalsRef     = useRef<Map<string, MeshSnapshot>>(new Map());
  const deletedSetsRef   = useRef<Map<string, Set<number>>>(new Map());
  const previewSetsRef   = useRef<Map<string, Set<number>>>(new Map());
  const undoStackRef     = useRef<HistoryEntry[]>([]);
  const redoStackRef     = useRef<HistoryEntry[]>([]);
  const drawingRef       = useRef<{ x0: number; y0: number } | null>(null);

  // ---------------- helpers ----------------

  /** Ensure we have a snapshot of every currently loaded mesh. */
  const ensureSnapshots = useCallback(() => {
    for (const [path, mesh] of Object.entries(meshOverlayMap)) {
      if (!mesh || !mesh.pts || !mesh.offsetPt0) continue;
      // Only snapshot if we don't already have one for this mesh
      // This prevents re-snapshotting edited meshes on reactivation
      if (!originalsRef.current.has(path)) {
        originalsRef.current.set(path, {
          pts: new Float32Array(mesh.pts),
          offsetPt0: new Uint32Array(mesh.offsetPt0),
          numStreamlines: mesh.offsetPt0.length - 1,
        });
        deletedSetsRef.current.set(path, new Set());
        previewSetsRef.current.set(path, new Set());
      }
    }
  }, [meshOverlayMap]);

  /** Recompute counts state from refs. */
  const refreshCounts = useCallback(() => {
    const next: Record<string, MeshCounts> = {};
    for (const [path, snap] of originalsRef.current.entries()) {
      next[path] = {
        total:   snap.numStreamlines,
        deleted: deletedSetsRef.current.get(path)?.size ?? 0,
        preview: previewSetsRef.current.get(path)?.size ?? 0,
      };
    }
    setCounts(next);
  }, []);

  /** Rebuild a live NVMesh from its snapshot, excluding hidden ids. */
  const rebuildMesh = useCallback((path: string, mesh: any) => {
    const snap = originalsRef.current.get(path);
    if (!snap || !mesh) return;
    const hidden = new Set<number>();
    deletedSetsRef.current.get(path)?.forEach(i => hidden.add(i));
    previewSetsRef.current.get(path)?.forEach(i => hidden.add(i));

    const visible: number[] = [];
    for (let i = 0; i < snap.numStreamlines; i++) if (!hidden.has(i)) visible.push(i);

    let total = 0;
    for (const i of visible) total += snap.offsetPt0[i + 1] - snap.offsetPt0[i];

    const newPts     = new Float32Array(total * 3);
    const newOffsets = new Uint32Array(visible.length + 1);
    let cur = 0;
    for (let k = 0; k < visible.length; k++) {
      const i = visible[k];
      newOffsets[k] = cur;
      const cnt = snap.offsetPt0[i + 1] - snap.offsetPt0[i];
      newPts.set(snap.pts.subarray(snap.offsetPt0[i] * 3, snap.offsetPt0[i + 1] * 3), cur * 3);
      cur += cnt;
    }
    newOffsets[visible.length] = cur;

    mesh.pts = newPts;
    mesh.offsetPt0 = newOffsets;
    const nv = nvRef.current;
    const gl = nv?.gl ?? nv?.canvas?.gl;
    if (gl && typeof mesh.updateFibers === 'function') {
      try { mesh.updateFibers(gl); } catch (e) { console.warn('[tractEditor] mesh.updateFibers failed for', path, e); }
    } else if (typeof mesh.updateMesh === 'function' && gl) {
      try { mesh.updateMesh(gl); } catch (e) { console.warn('[tractEditor] mesh.updateMesh failed for', path, e); }
    }
    // Mesh-only edit: updateFibers rebuilt the GPU buffers. updateGLVolume would re-upload every volume texture
    // (and invalidate the cinematic bricks) for nothing; its only other effect, furthestVertexFromOrigin, reads
    // the mesh's own value, which updateFibers does not change.
    nv?.drawScene?.();
  }, [nvRef]);

  const rebuildAllMeshes = useCallback(() => {
    for (const [path, mesh] of Object.entries(meshOverlayMap)) {
      if (mesh) rebuildMesh(path, mesh);
    }
  }, [meshOverlayMap, rebuildMesh]);

  // ---------------- selection ----------------

  /** Compute preview selection by running screen-space hit tests against every loaded mesh. */
  const recomputePreview = useCallback(() => {
    const nv = nvRef.current;
    if (!nv) return;

    const selRect = activeRect ? normalizeRect(activeRect) : null;
    const line    = activeLine;

    // No primitive (or no pane) → clear any pending preview.
    if ((!selRect && !line) || !activePane) {
      let changed = false;
      previewSetsRef.current.forEach((s, path) => {
        if (s.size) { s.clear(); changed = true; rebuildMesh(path, meshOverlayMap[path]); }
      });
      if (changed) refreshCounts();
      return;
    }

    // Choose the projection that matches the pane the primitive lives in.
    // For 3D pane, we'll use 3D intersection testing instead of screen-space projection
    // to avoid projection alignment issues.
    let proj: ProjectionResult | null = null;
    let is3D = false;
    let depthAxis = -1; // 0=X, 1=Y, 2=Z
    let sliceFrac: number | null = null;
    if (activePane) {
      if (activePane.axCorSag === 4) {
        is3D = true;
        // For 3D, we don't use screen-space projection - we'll test in 3D world space
      } else {
        const ext = getVolumeExtents(nv);
        if (ext) proj = buildSliceProjection(activePane, ext.min, ext.max);
        // For 2D panes, determine depth axis and slice fraction
        if (activePane.axCorSag === 0) depthAxis = 2; // axial: Z is depth
        else if (activePane.axCorSag === 1) depthAxis = 1; // coronal: Y is depth
        else if (activePane.axCorSag === 2) depthAxis = 0; // sagittal: X is depth
        sliceFrac = activePane.sliceFrac;
      }
    }
    if (!proj && !is3D) return;

    // Use Niivue's live crosshair position (in frac coords) to determine the current slice depth.
    // sliceFrac on screenSlices is often stuck at 0.5; crosshairPos is the live viewing position.
    let sliceDepthMM: number | null = null;
    if (depthAxis >= 0 && nv) {
      const ch = nv.scene?.crosshairPos;
      if (ch && nv.frac2mm) {
        const mm = nv.frac2mm([ch[0], ch[1], ch[2]]);
        if (mm && mm.length >= 3) {
          sliceDepthMM = mm[depthAxis];
        }
      }
      // Fallback: try sliceFrac if crosshair not available
      if (sliceDepthMM === null && sliceFrac !== null && nv.frac2mm) {
        const frac = [0.5, 0.5, 0.5];
        frac[depthAxis] = sliceFrac;
        const mm = nv.frac2mm(frac);
        if (mm && mm.length >= 3) sliceDepthMM = mm[depthAxis];
      }
    }
    // Match Niivue's mesh thickness on 2D so the filter aligns with what's visually rendered.
    // Niivue stores this on opts.meshThicknessOn2D (mm). Default to 2mm if not available.
    const meshThicknessOn2D: number =
      (typeof nv?.opts?.meshThicknessOn2D === 'number' ? nv.opts.meshThicknessOn2D : 2);
    const sliceTolerance = Math.max(1.0, meshThicknessOn2D);

    for (const [path, mesh] of Object.entries(meshOverlayMap)) {
      const snap = originalsRef.current.get(path);
      if (!snap || !mesh) continue;
      const deleted = deletedSetsRef.current.get(path)!;
      const preview = new Set<number>();
      const { pts, offsetPt0, numStreamlines } = snap;

      // For 3D, use a different approach: test streamline segments directly in 3D world space
      // against the screen-space primitive projected to world space.
      if (is3D) {
        const info = readSceneInfo(nv, activePane.rect);
        if (!info) continue;
        proj = buildNiivue3DProjection(info);
        if (!proj) continue;
      }

      // Project a streamline's points and test consecutive 2D segments.
      // Cache last projected pixel between iterations.
      for (let s = 0; s < numStreamlines; s++) {
        if (deleted.has(s)) continue;
        const start = offsetPt0[s], end = offsetPt0[s + 1];
        if (end - start < 2) continue;

        let prevX = pts[start * 3], prevY = pts[start * 3 + 1], prevZ = pts[start * 3 + 2];
        let prev = proj!.project(prevX, prevY, prevZ);
        let hit = false;
        for (let p = start + 1; p < end; p++) {
          const curX = pts[p * 3], curY = pts[p * 3 + 1], curZ = pts[p * 3 + 2];
          const cur = proj!.project(curX, curY, curZ);

          // For 2D panes, only test segments that actually pass through the slice plane
          // Use raw mm coordinates of the depth axis (not projection depth which is screen-space)
          if (!is3D && sliceDepthMM !== null && depthAxis >= 0) {
            const tolerance = sliceTolerance; // matches Niivue's meshThicknessOn2D
            const prevDepthMM = depthAxis === 0 ? prevX : depthAxis === 1 ? prevY : prevZ;
            const curDepthMM = depthAxis === 0 ? curX : depthAxis === 1 ? curY : curZ;
            const prevInSlice = Math.abs(prevDepthMM - sliceDepthMM) < tolerance;
            const curInSlice = Math.abs(curDepthMM - sliceDepthMM) < tolerance;
            const passesThrough = prevInSlice || curInSlice ||
              (prevDepthMM < sliceDepthMM && curDepthMM > sliceDepthMM) ||
              (prevDepthMM > sliceDepthMM && curDepthMM < sliceDepthMM);
            if (!passesThrough) {
              prev = cur;
              prevX = curX; prevY = curY; prevZ = curZ;
              continue;
            }
          }

          if (selRect) {
            if (segmentIntersectsRect(prev.sx, prev.sy, cur.sx, cur.sy, selRect)) { hit = true; break; }
          } else if (line) {
            if (segmentIntersectsCapsule2D(prev.sx, prev.sy, cur.sx, cur.sy, line)) { hit = true; break; }
          }
          prev = cur;
          prevX = curX; prevY = curY; prevZ = curZ;
        }
        if (hit) preview.add(s);
      }
      // Skip the (copy + GPU re-upload) rebuild when this mesh's preview set is unchanged.
      const prevPreview = previewSetsRef.current.get(path);
      let same = (prevPreview?.size ?? 0) === preview.size;
      if (same && prevPreview) for (const id of preview) { if (!prevPreview.has(id)) { same = false; break; } }
      previewSetsRef.current.set(path, preview);
      if (same) continue;
      rebuildMesh(path, mesh);
    }
    refreshCounts();
  }, [activeRect, activeLine, activePane, meshOverlayMap, nvRef, rebuildMesh, refreshCounts]);

  // ---------------- mode toggling ----------------

  const isDisplacedRef = useRef(isDisplaced);
  isDisplacedRef.current = isDisplaced;
  const toggleEditMode = useCallback(() => {
    if (!editMode && isDisplacedRef.current?.()) {
      // Edits are saved from the points on screen, so a displaced tract would be written to disk displaced.
      notify?.(i18n.t('tractEditor.resetDisplacementFirst'), 'warning', 4000);
      return;
    }
    setEditMode(prev => {
      const next = !prev;
      if (!prev) {
        // Entering edit mode: snapshot tract meshes. Do NOT change Niivue's
        // slice type — keep the user's existing layout (e.g. 4-pane
        // multiplanar) and position the overlay over the 3D render pane only.
        ensureSnapshots();
        refreshCounts();
      } else {
        // Leaving edit mode: clear in-flight preview; keep committed deletions.
        previewSetsRef.current.forEach((s) => s.clear());
        setActiveRect(null);
        setActiveLine(null);
        drawingRef.current = null;
        rebuildAllMeshes();
        refreshCounts();
      }
      return next;
    });
  }, [editMode, notify, ensureSnapshots, rebuildAllMeshes, refreshCounts]);

  // Snapshot any newly loaded meshes while in edit mode.
  useEffect(() => {
    if (!editMode) return;
    ensureSnapshots();
    refreshCounts();
  }, [editMode, ensureSnapshots, meshOverlayMap, refreshCounts]);

  // Recompute preview whenever the primitive changes — coalesced via RAF to
  // keep drag interactions responsive on larger tractograms.
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    if (!editMode) return;
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      recomputePreview();
    });
    return () => {
      if (rafRef.current != null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    };
  }, [editMode, activeRect, activeLine, recomputePreview]);

  // ---------------- edits / history ----------------

  const commitDelete = useCallback(() => {
    const entry: HistoryEntry = { perMesh: new Map() };
    let any = false;
    previewSetsRef.current.forEach((preview, path) => {
      if (!preview.size) return;
      const deleted = deletedSetsRef.current.get(path)!;
      const added: number[] = [];
      preview.forEach(id => { if (!deleted.has(id)) { deleted.add(id); added.push(id); } });
      if (added.length) { entry.perMesh.set(path, added); any = true; }
      preview.clear();
    });
    if (!any) { notify?.(i18n.t('tractEditor.noneSelected'), 'warning', 2000); return; }
    undoStackRef.current.push(entry);
    redoStackRef.current.length = 0;
    setActiveRect(null);
    setActiveLine(null);
    setActivePane(null);
    rebuildAllMeshes();
    refreshCounts();
    setHistoryVersion(v => v + 1);
    let total = 0; entry.perMesh.forEach(arr => total += arr.length);
    notify?.(i18n.t('tractEditor.deleted', { count: total }), 'success', 2000);
  }, [notify, rebuildAllMeshes, refreshCounts]);

  const undo = useCallback(() => {
    const entry = undoStackRef.current.pop();
    if (!entry) return;
    entry.perMesh.forEach((ids, path) => {
      const deleted = deletedSetsRef.current.get(path);
      if (deleted) ids.forEach(id => deleted.delete(id));
    });
    redoStackRef.current.push(entry);
    rebuildAllMeshes();
    refreshCounts();
    setHistoryVersion(v => v + 1);
  }, [rebuildAllMeshes, refreshCounts]);

  const redo = useCallback(() => {
    const entry = redoStackRef.current.pop();
    if (!entry) return;
    entry.perMesh.forEach((ids, path) => {
      const deleted = deletedSetsRef.current.get(path);
      if (deleted) ids.forEach(id => deleted.add(id));
    });
    undoStackRef.current.push(entry);
    rebuildAllMeshes();
    refreshCounts();
    setHistoryVersion(v => v + 1);
  }, [rebuildAllMeshes, refreshCounts]);

  // ---------------- drawing ----------------

  const beginDraw = useCallback((pane: PaneInfo, x: number, y: number) => {
    drawingRef.current = { x0: x, y0: y };
    setActivePane(pane);
    if (primitiveType === 'box') setActiveRect({ x0: x, y0: y, x1: x, y1: y });
    else                          setActiveLine({ x0: x, y0: y, x1: x, y1: y, radius: lineRadius });
  }, [primitiveType, lineRadius]);

  const updateDraw = useCallback((x: number, y: number) => {
    const d = drawingRef.current;
    if (!d) return;
    if (primitiveType === 'box') setActiveRect({ x0: d.x0, y0: d.y0, x1: x, y1: y });
    else                          setActiveLine({ x0: d.x0, y0: d.y0, x1: x, y1: y, radius: lineRadius });
  }, [primitiveType, lineRadius]);

  const endDraw = useCallback(() => {
    drawingRef.current = null;
    // Auto-commit deletions when drawing finishes
    commitDelete();
  }, [commitDelete]);

  const cancelPrimitive = useCallback(() => {
    drawingRef.current = null;
    setActiveRect(null);
    setActiveLine(null);
    setActivePane(null);
    // Effect will clear preview.
  }, []);

  // Keep activeLine.radius synced with slider.
  useEffect(() => {
    setActiveLine(l => l ? { ...l, radius: lineRadius } : l);
  }, [lineRadius]);

  const resetAll = useCallback(() => {
    deletedSetsRef.current.forEach(s => s.clear());
    previewSetsRef.current.forEach(s => s.clear());
    undoStackRef.current.length = 0;
    redoStackRef.current.length = 0;
    setActiveRect(null);
    setActiveLine(null);
    setActivePane(null);
    rebuildAllMeshes();
    refreshCounts();
    setHistoryVersion(v => v + 1);
  }, [rebuildAllMeshes, refreshCounts]);

  const clearMeshState = useCallback((path: string) => {
    // Clear state for a specific mesh path
    originalsRef.current.delete(path);
    deletedSetsRef.current.delete(path);
    previewSetsRef.current.delete(path);
    // Remove from counts immediately
    setCounts(prev => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setHistoryVersion(v => v + 1);
  }, []);

  // ---------------- export ----------------

  const buildEditedBlob = useCallback((snap: MeshSnapshot, deleted: Set<number>): { blob: Blob; count: number } | null => {
    const visible: number[] = [];
    for (let i = 0; i < snap.numStreamlines; i++) if (!deleted.has(i)) visible.push(i);
    if (visible.length === 0) return null;
    let total = 0;
    for (const i of visible) total += snap.offsetPt0[i + 1] - snap.offsetPt0[i];
    const newPts = new Float32Array(total * 3);
    const newOffsets = new Uint32Array(visible.length + 1);
    let cur = 0;
    for (let k = 0; k < visible.length; k++) {
      const i = visible[k];
      newOffsets[k] = cur;
      const cnt = snap.offsetPt0[i + 1] - snap.offsetPt0[i];
      newPts.set(snap.pts.subarray(snap.offsetPt0[i] * 3, snap.offsetPt0[i + 1] * 3), cur * 3);
      cur += cnt;
    }
    newOffsets[visible.length] = cur;
    return { blob: writeTckFile(newPts, newOffsets), count: visible.length };
  }, []);

  const exportEdited = useCallback(() => {
    let exported = 0;
    for (const [path, snap] of originalsRef.current.entries()) {
      const deleted = deletedSetsRef.current.get(path) ?? new Set<number>();
      const built = buildEditedBlob(snap, deleted);
      if (!built) continue;
      const base = path.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || 'tracts';
      triggerDownload(built.blob, `${base}_edited.tck`);
      exported += built.count;
    }
    if (!exported) notify?.(i18n.t('tractEditor.nothingToExport'), 'warning', 2000);
    else notify?.(i18n.t('tractEditor.exported', { count: exported }), 'success', 2500);
  }, [buildEditedBlob, notify]);

  const getEditedBlob = useCallback((tractPath?: string): Blob | null => {
    if (originalsRef.current.size === 0) return null;
    if (tractPath !== undefined) {
      const snap = originalsRef.current.get(tractPath);
      if (!snap) return null;
      return buildEditedBlob(snap, deletedSetsRef.current.get(tractPath) ?? new Set<number>())?.blob ?? null;
    }
    for (const [path, snap] of originalsRef.current.entries()) {
      const built = buildEditedBlob(snap, deletedSetsRef.current.get(path) ?? new Set<number>());
      if (built) return built.blob;
    }
    return null;
  }, [buildEditedBlob]);

  // ---------------- expose ----------------
  const api = useMemo<TractEditorApi>(() => ({
    editMode, setEditMode, toggleEditMode,
    primitiveType, setPrimitiveType,
    lineRadius, setLineRadius,
    activeRect, activeLine, activePane,
    beginDraw, updateDraw, endDraw, cancelPrimitive,
    commitDelete, undo, redo, resetAll, clearMeshState,
    canUndo: undoStackRef.current.length > 0,
    canRedo: redoStackRef.current.length > 0,
    counts,
    exportEdited,
    getEditedBlob,
    getRender3DRect: () => getRender3DRect(nvRef.current),
    getAllPanes:     () => getAllPanes(nvRef.current),
  }), [
    editMode, setEditMode, toggleEditMode,
    primitiveType, lineRadius,
    activeRect, activeLine, activePane,
    beginDraw, updateDraw, endDraw, cancelPrimitive,
    commitDelete, undo, redo, resetAll, clearMeshState,
    counts, exportEdited, getEditedBlob,
    historyVersion,
  ]);

  return api;
}
