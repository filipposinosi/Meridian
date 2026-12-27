import { useEffect, useRef, useState } from 'react';
import { ResectionController, type ResectionControllerOptions, type ResectionTool } from './ResectionController';
import type { PushMode } from './DisplacementSession';
import { VolumeResectionModel } from './VolumeResectionModel';
import type { ResectionMode } from './types';

export interface UseResectionApi {
  ready: boolean;
  enabled: boolean;
  /** Live answer (not a render snapshot): is any tissue displaced right now? */
  isDisplaced: () => boolean;
  setEnabled: (on: boolean) => void;
  brushRadiusMm: number;
  setBrushRadius: (mm: number) => void;
  forcePct: number;
  setForcePct: (pct: number) => void;
  mode: ResectionMode;
  setMode: (m: ResectionMode) => void;
  /** Resect carves tissue; Displace pushes it (visual only, never saved or analysed). */
  tool: ResectionTool;
  setTool: (t: ResectionTool) => void;
  pushMode: PushMode;
  setPushMode: (m: PushMode) => void;
  displaceForcePct: number;
  setDisplaceForcePct: (pct: number) => void;
  hasUndo: boolean;
  hasRedo: boolean;
  maskedVoxels: number;
  undo: () => void;
  redo: () => void;
  reset: () => void;
  snapshotDerivedVolume: () => ArrayBufferView | null;
  /** Return the VolumeResectionModel for volumes[0], or null. */
  getFirstModel: () => VolumeResectionModel | null;
  /** Replace the model for volumes[0] with a pre-built one. */
  loadFirstModel: (model: VolumeResectionModel) => void;
  /** Return the model for a specific NiiVue volume object, or null. */
  getModelForVolume: (nvVolume: unknown) => VolumeResectionModel | null;
  /** Ensure a model exists for a specific NiiVue volume object. */
  ensureModelForVolume: (nvVolume: unknown) => VolumeResectionModel | null;
  /** Replace the model for a specific NiiVue volume object. */
  loadModelForVolume: (nvVolume: unknown, model: VolumeResectionModel) => void;
  /** Un-carve every layer whose model is not in `keep`. */
  resetExcept: (keep: ReadonlySet<VolumeResectionModel>) => void;
  /**
   * Commit wand-grown RAS indices to the given NiiVue volumes (same grid).
   * Returns per-commit { models, voxels } counts.
   */
  commitWandErase: (
    targetNvVolumes: unknown[],
    rasIndices: ArrayLike<number>,
  ) => { models: number; voxels: number };
}

/**
 * React glue around ResectionController.
 *
 * NiiVue boots asynchronously (dynamic import + loadVolumes), so we can't
 * create the controller the instant `firstAnatVolume` flips truthy — `nvRef`
 * and `nv.volumes[0]` may not exist yet. We poll on rAF until both the
 * Niivue instance and at least one loaded volume are available, then build
 * the controller exactly once per volume-load cycle.
 */
export function useResection(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  nvRef: React.MutableRefObject<any>,
  canvasRef: React.MutableRefObject<HTMLCanvasElement | null>,
  volumeReady: boolean,
  options: ResectionControllerOptions = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  nvInstance?: any,
): UseResectionApi {
  const ctrlRef = useRef<ResectionController | null>(null);
  const [, forceRender] = useState(0);
  const tick = () => forceRender((n) => n + 1);

  useEffect(() => {
    if (!volumeReady) return;
    let rafId = 0;
    let cancelled = false;

    const waitForNiivue = () => {
      if (cancelled) return;
      const nv = nvRef.current;
      const canvas = canvasRef.current;
      const volReady = !!nv?.volumes?.[0]?.img;
      if (!nv || !canvas || !volReady) {
        rafId = requestAnimationFrame(waitForNiivue);
        return;
      }
      const ctrl = new ResectionController(nv, canvas, {
        ...options,
        onChange: () => {
          options.onChange?.();
          tick();
        },
      });
      ctrlRef.current = ctrl;
      tick();
    };
    waitForNiivue();

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      const ctrl = ctrlRef.current;
      if (ctrl) {
        ctrl.dispose();
        ctrlRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeReady, nvInstance]);

  const c = ctrlRef.current;
  return {
    ready: c != null,
    enabled: c?.enabled ?? false,
    isDisplaced: () => ctrlRef.current?.displaced ?? false,
    setEnabled: (on) => ctrlRef.current?.setEnabled(on),
    brushRadiusMm: c?.brush.radiusMm ?? 5,
    setBrushRadius: (mm) => ctrlRef.current?.setBrushRadius(mm),
    forcePct: c?.brush.forcePct ?? 30,
    setForcePct: (pct) => ctrlRef.current?.setForcePct(pct),
    mode: c?.mode ?? 'derivedVolume',
    setMode: (m) => ctrlRef.current?.setMode(m),
    tool: c?.tool ?? 'resect',
    setTool: (t) => ctrlRef.current?.setTool(t),
    pushMode: c?.pushMode ?? 'radial',
    setPushMode: (m) => ctrlRef.current?.setPushMode(m),
    displaceForcePct: c?.displaceForcePct ?? 30,
    setDisplaceForcePct: (pct) => ctrlRef.current?.setDisplaceForcePct(pct),
    hasUndo: c?.hasUndo ?? false,
    hasRedo: c?.hasRedo ?? false,
    maskedVoxels: c?.maskedVoxelCount ?? 0,
    undo: () => ctrlRef.current?.undo(),
    redo: () => ctrlRef.current?.redo(),
    reset: () => ctrlRef.current?.reset(),
    snapshotDerivedVolume: () => ctrlRef.current?.snapshotDerivedVolume() ?? null,
    getFirstModel: () => {
      const nv = nvRef.current;
      if (!nv?.volumes?.[0]) return null;
      return ctrlRef.current?.getModel(nv.volumes[0]) ?? null;
    },
    loadFirstModel: (model: VolumeResectionModel) => {
      const nv = nvRef.current;
      if (!nv?.volumes?.[0]) return;
      ctrlRef.current?.loadModel(nv.volumes[0], model);
    },
    getModelForVolume: (nvVolume: unknown) => {
      if (!nvVolume) return null;
      return ctrlRef.current?.getModel(nvVolume) ?? null;
    },
    ensureModelForVolume: (nvVolume: unknown) => {
      if (!nvVolume) return null;
      return ctrlRef.current?.ensureModelForVolume(nvVolume) ?? null;
    },
    loadModelForVolume: (nvVolume: unknown, model: VolumeResectionModel) => {
      if (!nvVolume) return;
      ctrlRef.current?.loadModel(nvVolume, model);
    },
    resetExcept: (keep) => ctrlRef.current?.resetExcept(keep),
    commitWandErase: (targetNvVolumes: unknown[], rasIndices: ArrayLike<number>) => {
      return ctrlRef.current?.commitWandErase(targetNvVolumes, rasIndices) ?? { models: 0, voxels: 0 };
    },
  };
}
