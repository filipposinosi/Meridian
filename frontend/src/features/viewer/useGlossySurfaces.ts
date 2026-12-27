import { useCallback, useEffect, useRef, useState } from 'react';
import { MAX_GLASS_LABELS, classifyVolume, planGlassLayer, retainedGlassKeys, type GlassItem } from './glassPlan';
import { GlassSurfaces, refreshGlass, type GlassLabelState, type PlannedGlass } from './glassSurfaces';
import { GlassUnavailableError, loadGlassItem } from './glassFetch';

export interface GlossyVolumeSource { path: string; url: string; meshUrl?: string }

/** The file the viewer actually displays (it may be an aligned copy of the picked path). */
export function displayedPath(source: GlossyVolumeSource): string {
  try {
    const p = new URL(source.url, 'http://local').searchParams.get('path');
    if (p) return p;
  } catch { /* fall through */ }
  return source.path;
}

/** A volume counts as at rest this long after its last move (registration streams a new pose every frame or so). */
const MOVE_REST_MS = 120;

interface Args {
  nvRef: { current: any };
  modRef: { current: any };
  subject: string;
  volumeRef: { current: Record<string, any> };
  getVolume?: (path: string) => any;
  volumeSources: GlossyVolumeSource[];
  /** Changes whenever the Niivue instance is (re)created. */
  canvasEl: unknown;
  /** Read live (refs in the viewer), so refresh() always sees the current choices. */
  getLabelState: (path: string) => GlassLabelState;
  /** Source paths still in the rail: a layer that is merely hidden (unloaded) keeps its surfaces, hidden. */
  keepPaths: readonly string[];
}

/**
 * Glass surfaces for every loaded binary / label layer (segmentations, lesion masks, ROIs,
 * parcellations): one surface per label for label maps, one isosurface for binary masks. 3D only,
 * in every look; the glass pass lives in viewerDepth. Continuous volumes are left alone.
 * `refresh()` re-applies opacity (layer slider and ghost), hidden labels and focus without refetching.
 * `recolor()` updates glass tints in place when a volume's colormap or network color changes.
 */
export function useGlossySurfaces({ nvRef, modRef, subject, volumeRef, getVolume, volumeSources, canvasEl, getLabelState, keepPaths }: Args) {
  const surfacesRef = useRef<GlassSurfaces | null>(null);
  const plannedRef = useRef<PlannedGlass[]>([]);
  const knownRef = useRef(new Map<string, string>());
  const displayPathRef = useRef(new Map<string, string>());
  const warnedRef = useRef(new Set<string>());
  const inflightRef = useRef(new Map<string, Set<AbortController>>());
  const loadedLabelsRef = useRef(new Map<string, Set<number>>());
  const fullLoadedRef = useRef(new Set<string>());
  const inflightLabelsRef = useRef(new Map<string, Set<number>>());
  const planItemsRef = useRef(new Map<string, { item: GlassItem; path: string; sourcePath: string }>());
  const [limited, setLimited] = useState<ReadonlySet<string>>(new Set());
  const labelStateRef = useRef(getLabelState);
  labelStateRef.current = getLabelState;
  const getVolumeRef = useRef(getVolume);
  getVolumeRef.current = getVolume;

  const abortKey = (key: string) => {
    const ctrls = inflightRef.current.get(key);
    if (ctrls) {
      for (const c of ctrls) c.abort();
      inflightRef.current.delete(key);
    }
    inflightLabelsRef.current.delete(key);
  };

  const forgetKey = (key: string) => {
    abortKey(key);
    loadedLabelsRef.current.delete(key);
    fullLoadedRef.current.delete(key);
  };

  const syncMissingLabels = useCallback((surfaces: GlassSurfaces, nv: any) => {
    for (const [key, entry] of planItemsRef.current) {
      const { item, path, sourcePath } = entry;
      let onlyLabels: number[] | undefined;

      if (item.kind === 'labels') {
        if (fullLoadedRef.current.has(key)) continue;
        const vis = labelStateRef.current(sourcePath).visible;
        if (vis) {
          if (vis.size === 0) continue;
          const loaded = loadedLabelsRef.current.get(key);
          const inflight = inflightLabelsRef.current.get(key);
          const allowed = item.labels ? new Set(item.labels) : null;
          onlyLabels = [...vis].filter(id => (!allowed || allowed.has(id)) && !loaded?.has(id) && !inflight?.has(id));
          if (onlyLabels.length === 0) continue;
        } else {
          if (surfaces.has(key) || (inflightRef.current.get(key)?.size ?? 0) > 0) continue;
        }
      } else {
        if (surfaces.has(key) || (inflightRef.current.get(key)?.size ?? 0) > 0) continue;
      }

      const ctrl = new AbortController();
      const ctrls = inflightRef.current.get(key) ?? new Set<AbortController>();
      ctrls.add(ctrl);
      inflightRef.current.set(key, ctrls);

      let batchInflight: Set<number> | null = null;
      if (onlyLabels) {
        batchInflight = inflightLabelsRef.current.get(key) ?? new Set<number>();
        for (const id of onlyLabels) batchInflight.add(id);
        inflightLabelsRef.current.set(key, batchInflight);
      }

      surfaces.begin(key);
      loadGlassItem(surfaces, subject, item, path, ctrl.signal, onlyLabels).then(() => {
        if (ctrl.signal.aborted) return;
        ctrls.delete(ctrl);
        if (ctrls.size === 0) inflightRef.current.delete(key);
        if (onlyLabels && batchInflight) {
          for (const id of onlyLabels) batchInflight.delete(id);
          const loaded = loadedLabelsRef.current.get(key) ?? new Set<number>();
          for (const id of onlyLabels) loaded.add(id);
          loadedLabelsRef.current.set(key, loaded);
        } else if (item.kind === 'labels') {
          fullLoadedRef.current.add(key);
        }
        if (ctrls.size === 0) surfaces.end(key);
        const curVol = plannedRef.current.find(p => p.key === key)?.vol;
        if (curVol) {
          const latest = planGlassLayer(path, curVol, name => { try { return nv.colormap(name); } catch { return null; } });
          if (latest) surfaces.recolor(key, latest.color, latest.labelColors, latest.strength, false);
        }
        refreshGlass(surfaces, plannedRef.current, labelStateRef.current, true);
      }, error => {
        if (ctrl.signal.aborted) return;
        ctrls.delete(ctrl);
        if (ctrls.size === 0) inflightRef.current.delete(key);
        if (onlyLabels && batchInflight) {
          for (const id of onlyLabels) batchInflight.delete(id);
        }
        if (ctrls.size === 0) surfaces.end(key);
        if (!surfaces.has(key)) surfaces.remove(key); // a half-loaded initial layer would look complete: keep its raycast colour instead
        refreshGlass(surfaces, plannedRef.current, labelStateRef.current, true);
        if (!(error instanceof GlassUnavailableError)) console.warn('[glossy] surface failed', key, error);
      });
    }
  }, [subject]);

  const refresh = useCallback((draw = true) => {
    const surfaces = surfacesRef.current;
    const nv = nvRef.current;
    if (!surfaces) return;
    if (nv) syncMissingLabels(surfaces, nv);
    refreshGlass(surfaces, plannedRef.current, labelStateRef.current, draw);
  }, [nvRef, syncMissingLabels]);

  const moveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Call after changing a volume's affine: hides its surfaces until it rests, then re-aligns them. */
  const volumeMoved = useCallback((vol: any) => {
    const surfaces = surfacesRef.current;
    const keys = plannedRef.current.filter(p => p.vol === vol).map(p => p.key);
    if (!surfaces || keys.length === 0) return;
    for (const key of keys) surfaces.setMoving(key, true);
    refreshGlass(surfaces, plannedRef.current, labelStateRef.current, false);
    if (moveTimerRef.current) clearTimeout(moveTimerRef.current);
    moveTimerRef.current = setTimeout(() => {
      moveTimerRef.current = null;
      const current = surfacesRef.current;
      if (!current) return;
      for (const key of current.keys()) current.setMoving(key, false);
      refreshGlass(current, plannedRef.current, labelStateRef.current, true);
    }, MOVE_REST_MS);
  }, []);
  useEffect(() => () => { if (moveTimerRef.current) clearTimeout(moveTimerRef.current); }, []);

  const recolor = useCallback((draw = true) => {
    const nv = nvRef.current;
    const surfaces = surfacesRef.current;
    if (!nv || !surfaces) return;
    const lookup = (name: string) => { try { return nv.colormap(name); } catch { return null; } };
    let changed = false;
    for (const p of plannedRef.current) {
      if (!p.vol) continue;
      const item = planGlassLayer(displayPathRef.current.get(p.key) ?? p.sourcePath, p.vol, lookup);
      if (item && surfaces.recolor(p.key, item.color, item.labelColors, item.strength, false)) {
        changed = true;
      }
    }
    if (changed && draw) nv.drawScene?.();
  }, [nvRef]);

  const keepKey = keepPaths.join('\n');
  const sourcesKey = volumeSources.map(s => `${s.path}@${s.url}${s.meshUrl ? `@${s.meshUrl}` : ''}`).join('\n');

  useEffect(() => {
    const nv = nvRef.current;
    const NVMesh = modRef.current?.NVMesh;
    if (!nv || !nv.gl || !NVMesh) return;
    if (surfacesRef.current && surfacesRef.current.viewer !== nv) {
      for (const key of [...inflightRef.current.keys()]) abortKey(key);
      loadedLabelsRef.current.clear();
      fullLoadedRef.current.clear();
      surfacesRef.current = null;
    }
    const surfaces = surfacesRef.current ?? (surfacesRef.current = new GlassSurfaces(nv, NVMesh));
    surfaces.prune();
    for (const key of [...loadedLabelsRef.current.keys()]) {
      if (!surfaces.has(key) && !(inflightRef.current.get(key)?.size ?? 0)) {
        loadedLabelsRef.current.delete(key);
        fullLoadedRef.current.delete(key);
      }
    }
    const lookup = (name: string) => { try { return nv.colormap(name); } catch { return null; } };
    const plan: { item: GlassItem; path: string; sourcePath: string }[] = [];
    const planned: PlannedGlass[] = [];
    const overLimit = new Set<string>();
    volumeSources.forEach(source => {
      const vol = getVolumeRef.current ? getVolumeRef.current(source.path) : volumeRef.current[source.path];
      if (!vol || !nv.volumes?.includes(vol)) return;
      if ((classifyVolume(vol) as { overLimit?: boolean }).overLimit) {
        overLimit.add(source.path);
        if (!warnedRef.current.has(source.path)) {
          warnedRef.current.add(source.path);
          console.warn(`[glass] ${source.path} has more than ${MAX_GLASS_LABELS} labels: no glass surfaces for it`);
        }
      }
      const dPath = displayedPath(source);
      const item = planGlassLayer(dPath, vol, lookup);
      if (item) {
        if (source.meshUrl) item.meshUrl = source.meshUrl;
        plan.push({ item, path: dPath, sourcePath: source.path });
        planned.push({ key: item.key, sourcePath: source.path, vol });
        knownRef.current.set(item.key, source.path);
        displayPathRef.current.set(item.key, dPath);
      }
    });
    setLimited(prev => (prev.size === overLimit.size && [...overLimit].every(p => prev.has(p)) ? prev : overLimit));
    const wanted = new Set(plan.map(p => p.item.key));
    const keep = retainedGlassKeys(surfaces.keys(), wanted, knownRef.current, new Set(keepPaths), new Set(planned.map(p => p.sourcePath)));
    for (const key of surfaces.keys()) {
      if (wanted.has(key)) continue;
      if (keep.has(key)) planned.push({ key, sourcePath: knownRef.current.get(key)!, vol: null });
      else {
        surfaces.remove(key);
        knownRef.current.delete(key);
        displayPathRef.current.delete(key);
        forgetKey(key);
      }
    }
    planItemsRef.current = new Map(plan.map(p => [p.item.key, p]));
    plannedRef.current = planned;
    refreshGlass(surfaces, planned, labelStateRef.current, true);
    // Apply any colormap change that occurred before this effect ran for already-cached keys.
    recolor(true);
    // Loads in flight outlive a rail change: only those no longer wanted are aborted (and their partial surfaces dropped).
    for (const key of [...inflightRef.current.keys()]) {
      if (wanted.has(key)) continue;
      forgetKey(key);
      surfaces.remove(key);
    }
    syncMissingLabels(surfaces, nv);
  }, [sourcesKey, keepKey, canvasEl, subject, syncMissingLabels, recolor]);

  // A new Niivue instance or subject drops every in-flight load; leaving the viewer drops the surfaces with it.
  useEffect(() => () => {
    for (const key of [...inflightRef.current.keys()]) abortKey(key);
    loadedLabelsRef.current.clear();
    fullLoadedRef.current.clear();
  }, [canvasEl, subject]);
  useEffect(() => () => { surfacesRef.current?.clear(); surfacesRef.current?.setOverlayHidden(false); surfacesRef.current = null; }, []);

  return { refresh, recolor, volumeMoved, limited };
}
