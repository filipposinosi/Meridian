import { afterEach, describe, expect, it, vi } from 'vitest';
import { VolumeResectionModel } from './VolumeResectionModel';
import { ResectionController } from './ResectionController';
import type { VolumeRef } from './types';

vi.mock('../../lib/cineProgram', () => ({ markCineVolumeDirty: vi.fn() }));

function popcount(mask: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
  return n;
}

function makeTestVolume(n = 12): VolumeRef {
  const total = n * n * n;
  const originalImg = new Float32Array(total).fill(100);
  const liveImg = new Float32Array(total).fill(100);
  const rasToNativeIndex = new Uint32Array(total);
  for (let i = 0; i < total; i++) rasToNativeIndex[i] = i;
  const maxIdx = Math.max(1, n - 1);
  return {
    id: `vol-${n}`,
    dims: { nx: n, ny: n, nz: n },
    pixDimsMm: [1, 1, 1],
    originalImg,
    liveImg,
    backgroundValue: 0,
    rasToNativeIndex,
    mm2frac: ([x, y, z]) => [x / maxIdx, y / maxIdx, z / maxIdx],
    frac2mm: ([fx, fy, fz]) => [fx * maxIdx, fy * maxIdx, fz * maxIdx],
  };
}

const liveControllers: ResectionController[] = [];
afterEach(() => {
  while (liveControllers.length) liveControllers.pop()?.dispose();
});

describe('VolumeResectionModel.maskedCount', () => {
  it('tracks carved voxels across applyBowl, undoStroke, redoStroke, and reset without double-counting', () => {
    const model = new VolumeResectionModel(makeTestVolume(12));
    expect(model.maskedCount).toBe(0);

    // Stroke 1: carve a bowl inside the volume.
    model.beginStroke();
    const flipped1 = model.applyBowl([5, 5, 5], [0, 0, -1], 3, 2);
    expect(flipped1).toBeGreaterThan(0);
    expect(model.maskedCount).toBe(flipped1);
    expect(model.maskedCount).toBe(popcount(model.mask));

    // Re-stamping the exact same spot inside the same stroke never double-counts.
    const flippedAgain = model.applyBowl([5, 5, 5], [0, 0, -1], 3, 2);
    expect(flippedAgain).toBe(0);
    expect(model.maskedCount).toBe(flipped1);
    expect(model.endStroke()).not.toBeNull();

    // Stroke 2: overlapping offset bowl adds only newly carved voxels.
    model.beginStroke();
    const flipped2 = model.applyBowl([7, 5, 5], [0, 0, -1], 3, 2);
    expect(flipped2).toBeGreaterThan(0);
    expect(model.maskedCount).toBe(flipped1 + flipped2);
    expect(model.maskedCount).toBe(popcount(model.mask));
    expect(model.endStroke()).not.toBeNull();

    // Undo restores stroke 1 count, then 0.
    expect(model.undoStroke()).toBe(true);
    expect(model.maskedCount).toBe(flipped1);
    expect(model.maskedCount).toBe(popcount(model.mask));

    expect(model.undoStroke()).toBe(true);
    expect(model.maskedCount).toBe(0);
    expect(model.maskedCount).toBe(popcount(model.mask));

    // Redo brings counts back accurately.
    expect(model.redoStroke()).toBe(true);
    expect(model.maskedCount).toBe(flipped1);
    expect(model.redoStroke()).toBe(true);
    expect(model.maskedCount).toBe(flipped1 + flipped2);
    expect(model.maskedCount).toBe(popcount(model.mask));

    // Reset clears count to zero.
    model.reset();
    expect(model.maskedCount).toBe(0);
    expect(popcount(model.mask)).toBe(0);
  });

  it('tracks applyBrush, applyDisk, applyIndices, and applyMask accurately (excluding feathered-only edge writes)', () => {
    const model = new VolumeResectionModel(makeTestVolume(12));

    model.beginStroke();
    model.applyBrush([5, 5, 5], 2.5);
    expect(model.maskedCount).toBe(popcount(model.mask));
    expect(model.maskedCount).toBeGreaterThan(0);
    model.endStroke();

    model.beginStroke();
    model.applyDisk([8, 8, 5], [0, 0, -1], 2.5, 2);
    expect(model.maskedCount).toBe(popcount(model.mask));
    model.endStroke();

    model.beginStroke();
    model.applyIndices([0, 1, 2, 2]); // includes duplicate index 2
    expect(model.maskedCount).toBe(popcount(model.mask));
    model.endStroke();

    const maskBeforeReset = new Uint8Array(model.mask);
    const expectedCount = popcount(maskBeforeReset);
    model.reset();
    expect(model.maskedCount).toBe(0);

    model.applyMask(maskBeforeReset);
    expect(model.maskedCount).toBe(expectedCount);

    // Re-applying overlapping mask bits stays idempotent.
    model.applyMask(maskBeforeReset);
    expect(model.maskedCount).toBe(expectedCount);
  });
});

describe('ResectionController.maskedVoxelCount', () => {
  function setupController() {
    const vol = makeTestVolume(12);
    const nvVol = {
      id: vol.id,
      img: vol.liveImg,
      dims: [0, 12, 12, 12],
      toRAS: true,
    };
    const nv: any = {
      volumes: [nvVol],
      drawScene: vi.fn(),
      refreshLayers: vi.fn(),
      refreshDrawing: vi.fn(),
    };
    const onChange = vi.fn();
    const controller = new ResectionController(nv, {} as HTMLCanvasElement, { onChange });
    liveControllers.push(controller);
    const model = new VolumeResectionModel(vol);
    (controller as any).modelsByVolume.set(nvVol, model);
    return { nv, nvVol, controller, model, onChange };
  }

  it('updates from 0 after resection strokes even if read before carving, and during live drag uploads', () => {
    const { controller, model, nvVol, onChange } = setupController();

    // Initial render reads maskedVoxelCount before any stroke (regression: used to cache 0).
    expect(controller.maskedVoxelCount).toBe(0);

    // Begin resection stroke and carve a bowl; simulate live throttled drag upload.
    (controller as any).dragging = true;
    model.beginStroke();
    const carved = model.applyBowl([5, 5, 5], [0, 0, -1], 3, 2);
    expect(carved).toBeGreaterThan(0);

    onChange.mockClear();
    (controller as any).flushCarveUpload();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(controller.maskedVoxelCount).toBe(carved);

    // Finish resection stroke (mouse up clears dragging before flushCarveUpload).
    expect(model.endStroke()).not.toBeNull();
    (controller as any).order.push('carve');
    (controller as any).dragging = false;
    onChange.mockClear();
    (controller as any).flushCarveUpload();
    expect(onChange).not.toHaveBeenCalled();
    expect(controller.maskedVoxelCount).toBe(carved);

    // Wand erase merges seamlessly with existing resection mask without double-counting.
    const alreadyCarvedIdx = model.mask.findIndex((b) => b === 1);
    const freshIdx = model.mask.findIndex((b) => b === 0);
    const wandResult = controller.commitWandErase([nvVol], [alreadyCarvedIdx, freshIdx]);
    expect(wandResult.voxels).toBe(1);
    expect(controller.maskedVoxelCount).toBe(carved + 1);
    expect(controller.maskedVoxelCount).toBe(popcount(model.mask));

    // Undo wand erase -> undo resection stroke -> redo -> reset.
    controller.undo();
    expect(controller.maskedVoxelCount).toBe(carved);
    controller.undo();
    expect(controller.maskedVoxelCount).toBe(0);
    controller.redo();
    expect(controller.maskedVoxelCount).toBe(carved);

    controller.reset();
    expect(controller.maskedVoxelCount).toBe(0);
  });

  it('falls back to popcounting model.mask for lightweight test doubles without maskedCount', () => {
    const v1 = { img: new Uint8Array(1) };
    const nv: any = { volumes: [v1], drawScene: vi.fn() };
    const controller = new ResectionController(nv, {} as HTMLCanvasElement);
    liveControllers.push(controller);
    const mockMask = new Uint8Array(8);
    mockMask[1] = 1;
    mockMask[5] = 1;
    mockMask[7] = 1;
    (controller as any).modelsByVolume.set(v1, {
      mask: mockMask,
      edgeWrites: new Map(),
      vol: { dims: { nx: 2, ny: 2, nz: 2 }, mm2frac: (mm: number[]) => mm },
    });
    expect(controller.maskedVoxelCount).toBe(3);
  });
});

describe('ResectionController.resetExcept', () => {
  it('un-carves the layers a loaded plan does not cover and keeps the plan', () => {
    const vols = [makeTestVolume(12), makeTestVolume(12)];
    const live = vols.map((v) => v.liveImg as Float32Array);
    const nvVols = vols.map((v, i) => ({ id: `v${i}`, img: v.liveImg, dims: [0, 12, 12, 12], toRAS: true }));
    const nv: any = { volumes: nvVols, drawScene: vi.fn(), refreshLayers: vi.fn(), refreshDrawing: vi.fn() };
    const controller = new ResectionController(nv, {} as HTMLCanvasElement);
    liveControllers.push(controller);
    vols.forEach((v, i) => (controller as any).modelsByVolume.set(nvVols[i], new VolumeResectionModel(v)));
    controller.commitWandErase(nvVols, [5, 6, 7]);
    expect(live[1][5]).toBe(0);

    const planVol = { ...vols[0], originalImg: new Float32Array(live[0]) };
    const plan = new VolumeResectionModel(planVol);
    const mask = new Uint8Array(12 ** 3);
    mask[100] = 1;
    plan.applyMask(mask);
    controller.loadModel(nvVols[0], plan);
    controller.resetExcept(new Set([plan]));

    expect(controller.maskedVoxelCount).toBe(1);
    expect(live[0][100]).toBe(0);
    expect(live[0][5]).toBe(100);
    expect(live[1][5]).toBe(100);
    expect(controller.hasUndo).toBe(false);
  });
});
