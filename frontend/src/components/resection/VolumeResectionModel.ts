import type { StrokeDelta, Vec3, VolumeRef } from './types';
import { allocLike, flatIndex, forEachVoxelInBowl, forEachVoxelInDisk, forEachVoxelInSphere, readVoxel, writeVoxel } from './voxelMath';

/**
 * Owns the resection mask, the derived (carved) live buffer, and the
 * undo/redo history. The original volume buffer is never mutated.
 *
 * A "stroke" is the set of voxel writes performed between beginStroke() and
 * endStroke(). The model stores the *first* original value seen for each
 * voxel during the stroke, so an undo restores the state from before the
 * stroke started even if the brush passed over the same voxel many times.
 */
export class VolumeResectionModel {
  readonly vol: VolumeRef;
  readonly mask: Uint8Array;

  /**
   * Feathered-edge writes: rasIdx -> the exact blended value written to the
   * live buffer. Updated in lock-step with `mask`: a voxel is in `mask` XOR
   * in `edgeWrites`, never both. The watchdog walks this on re-apply so the
   * soft edge survives a NiiVue buffer reset.
   *
   * Memory: scales with the number of *currently feathered* voxels (i.e.
   * the carve boundary), not with volume size. For typical brain carves
   * this stays in the low MB.
   */
  readonly edgeWrites = new Map<number, number>();

  /**
   * A RAS flat index that is currently masked. Used by the persistence
   * watchdog to detect when NiiVue restores the original volume. -1 = no
   * voxel has been carved yet (or all carved voxels have been undone/reset).
   */
  canaryRasIdx = -1;

  private readonly undo: StrokeDelta[] = [];
  private readonly redo: StrokeDelta[] = [];
  private _maskedCount = 0;

  private pending: {
    seen: Map<number, number>;   // flat idx -> first-seen original value
    newlyMasked: Set<number>;    // voxels this stroke flipped 0 -> 1
  } | null = null;

  constructor(vol: VolumeRef) {
    this.vol = vol;
    this.mask = new Uint8Array(vol.dims.nx * vol.dims.ny * vol.dims.nz);
  }

  get maskedCount(): number { return this._maskedCount; }
  get hasUndo(): boolean { return this.undo.length > 0; }
  get hasRedo(): boolean { return this.redo.length > 0; }

  private setMaskBit(rasIdx: number): void {
    if (!this.mask[rasIdx]) {
      this.mask[rasIdx] = 1;
      this._maskedCount++;
    }
  }

  /** Read-only view of the undo stack for serialisation. */
  get undoStack(): readonly StrokeDelta[] { return this.undo; }

  /** Read-only view of the redo stack for serialisation. */
  get redoStack(): readonly StrokeDelta[] { return this.redo; }

  /** A new action elsewhere (e.g. a displacement stroke) invalidates redo here too. */
  clearRedo(): void { this.redo.length = 0; }

  beginStroke(): void {
    this.pending = { seen: new Map(), newlyMasked: new Set() };
    // Any new edit invalidates the redo stack.
    this.redo.length = 0;
  }

  /**
   * Apply a spherical brush at `centreMm`. Voxels inside the sphere are
   * marked in the mask and zeroed in the live buffer; their pre-stroke
   * values are stashed for undo.
   *
   * Returns the number of voxels actually flipped (useful for "did the
   * brush touch anything?" feedback in the UI).
   */
  /**
   * Stamp a brush at `centreMm` with lateral radius `radiusMm`.
   *
   * The inner core (distance ratio < FEATHER_INNER) is fully resected: the
   * voxel is written to the sentinel and added to the binary mask, so it
   * persists across watchdog re-applies.
   *
   * The outer band (FEATHER_INNER ≤ ratio ≤ 1) is *feathered*: we write a
   * value linearly interpolated between the original and the sentinel. The
   * volume renderer's trilinear interpolation then produces a sub-mm alpha
   * ramp at the cut boundary, so the carve reads smooth even though the
   * underlying voxel grid hasn't changed. Feathered voxels are NOT added to
   * the binary mask — only their original values are tracked for undo.
   */
  applyBrush(centreMm: Vec3, radiusMm: number): number {
    if (!this.pending) throw new Error('applyBrush called outside beginStroke/endStroke');
    const { vol, mask, pending } = this;
    const nx = vol.dims.nx, ny = vol.dims.ny;
    const ras2nat = vol.rasToNativeIndex;
    const bg = vol.backgroundValue;
    let flipped = 0;

    const FEATHER_INNER = 0.7; // [0, FEATHER_INNER]   = solid core
                               // (FEATHER_INNER, 1.0] = feathered edge

    forEachVoxelInSphere(vol, centreMm, radiusMm, (i, j, k, distRatio) => {
      const rasIdx = flatIndex(i, j, k, nx, ny);
      if (mask[rasIdx]) return; // already fully carved in this session
      const natIdx = ras2nat[rasIdx];

      // Always remember the pre-stroke value once, regardless of core vs edge.
      // Using `seen` as the source-of-truth for the original means a voxel
      // re-touched within the same stroke keeps blending toward the sentinel
      // from its true original — no compounding drift.
      let origVal: number;
      if (pending.seen.has(rasIdx)) {
        origVal = pending.seen.get(rasIdx) as number;
      } else {
        origVal = readVoxel(vol.liveImg, natIdx);
        pending.seen.set(rasIdx, origVal);
      }

      if (distRatio <= FEATHER_INNER) {
        // Solid core: full sentinel, recorded in binary mask. If this voxel
        // was previously a feathered edge, the core promotion supersedes it.
        if (this.edgeWrites.has(rasIdx)) this.edgeWrites.delete(rasIdx);
        this.setMaskBit(rasIdx);
        pending.newlyMasked.add(rasIdx);
        writeVoxel(vol.liveImg, natIdx, bg);
        if (this.canaryRasIdx < 0) this.canaryRasIdx = rasIdx;
        flipped++;
      } else {
        // Feathered edge: ratio runs FEATHER_INNER..1 → fade runs 1..0.
        const fade = 1 - (distRatio - FEATHER_INNER) / (1 - FEATHER_INNER);
        const blended = origVal + (bg - origVal) * fade;
        writeVoxel(vol.liveImg, natIdx, blended);
        // Record so the watchdog can restore this exact value if NiiVue
        // regenerates `vol.img` (mesh load, overlay refresh, etc.).
        this.edgeWrites.set(rasIdx, blended);
        flipped++;
      }
    });
    return flipped;
  }

  /**
   * Stamp a Gaussian bowl: lateral radius `radiusMm`, peak depth
   * `peakDepthMm` at the centre, depth tapering to 0 at the rim. This is
   * the production brush — the radial taper eliminates the rim voxels that
   * a flat disc leaves behind when sweeping laterally, and the centre-deep
   * profile gives the user a natural concave "scoop" they can layer to
   * drill arbitrarily deep.
   *
   * The feather is purely radial (rim-direction): the bowl's interior
   * isn't visible after carving, so axial feathering would be wasted work.
   */
  applyBowl(
    centreMm: Vec3, axisMm: Vec3, radiusMm: number, peakDepthMm: number,
  ): number {
    if (!this.pending) throw new Error('applyBowl called outside beginStroke/endStroke');
    const { vol, mask, pending } = this;
    const nx = vol.dims.nx, ny = vol.dims.ny;
    const ras2nat = vol.rasToNativeIndex;
    const bg = vol.backgroundValue;
    let flipped = 0;

    forEachVoxelInBowl(vol, centreMm, axisMm, radiusMm, peakDepthMm, (i, j, k, _distRatio) => {
      const rasIdx = flatIndex(i, j, k, nx, ny);
      if (mask[rasIdx]) return;
      const natIdx = ras2nat[rasIdx];

      if (!pending.seen.has(rasIdx)) {
        pending.seen.set(rasIdx, readVoxel(vol.liveImg, natIdx));
      }

      if (this.edgeWrites.has(rasIdx)) this.edgeWrites.delete(rasIdx);
      this.setMaskBit(rasIdx);
      pending.newlyMasked.add(rasIdx);
      writeVoxel(vol.liveImg, natIdx, bg);
      if (this.canaryRasIdx < 0) this.canaryRasIdx = rasIdx;
      flipped++;
    });
    return flipped;
  }

  /**
   * Sweep a Gaussian bowl along the line from `fromMm` to `toMm` keeping
   * `axisMm` fixed. Used to bridge lateral mouse motion between throttled
   * stamps. Bowl sampling spacing is tighter than the disc sweep because
   * the rim taper has zero thickness — overlapping bowls need ~30 % overlap
   * to keep the carved surface smooth without ribbon artefacts.
   */
  applyBowlSweep(
    fromMm: Vec3, toMm: Vec3, axisMm: Vec3, radiusMm: number, peakDepthMm: number,
  ): number {
    const dx = toMm[0] - fromMm[0];
    const dy = toMm[1] - fromMm[1];
    const dz = toMm[2] - fromMm[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return this.applyBowl(toMm, axisMm, radiusMm, peakDepthMm);
    const step = Math.max(0.25, radiusMm * 0.3);
    const n = Math.max(1, Math.ceil(dist / step));
    let total = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      total += this.applyBowl(
        [fromMm[0] + dx * t, fromMm[1] + dy * t, fromMm[2] + dz * t],
        axisMm, radiusMm, peakDepthMm,
      );
    }
    return total;
  }

  /**
   * Stamp an oriented disk: lateral radius `radiusMm` perpendicular to
   * `axisMm`, thickness `thicknessMm` along the axis. Same feathered-core
   * write logic as `applyBrush`, just on a disk shape instead of a sphere.
   *
   * Kept for completeness; the production carve path uses `applyBowl`.
   */
  applyDisk(
    centreMm: Vec3, axisMm: Vec3, radiusMm: number, thicknessMm: number,
  ): number {
    if (!this.pending) throw new Error('applyDisk called outside beginStroke/endStroke');
    const { vol, mask, pending } = this;
    const nx = vol.dims.nx, ny = vol.dims.ny;
    const ras2nat = vol.rasToNativeIndex;
    const bg = vol.backgroundValue;
    const FEATHER_INNER = 0.7;
    let flipped = 0;

    forEachVoxelInDisk(vol, centreMm, axisMm, radiusMm, thicknessMm, (i, j, k, distRatio) => {
      const rasIdx = flatIndex(i, j, k, nx, ny);
      if (mask[rasIdx]) return;
      const natIdx = ras2nat[rasIdx];

      let origVal: number;
      if (pending.seen.has(rasIdx)) {
        origVal = pending.seen.get(rasIdx) as number;
      } else {
        origVal = readVoxel(vol.liveImg, natIdx);
        pending.seen.set(rasIdx, origVal);
      }

      if (distRatio <= FEATHER_INNER) {
        if (this.edgeWrites.has(rasIdx)) this.edgeWrites.delete(rasIdx);
        this.setMaskBit(rasIdx);
        pending.newlyMasked.add(rasIdx);
        writeVoxel(vol.liveImg, natIdx, bg);
        if (this.canaryRasIdx < 0) this.canaryRasIdx = rasIdx;
        flipped++;
      } else {
        const fade = 1 - (distRatio - FEATHER_INNER) / (1 - FEATHER_INNER);
        const blended = origVal + (bg - origVal) * fade;
        writeVoxel(vol.liveImg, natIdx, blended);
        this.edgeWrites.set(rasIdx, blended);
        flipped++;
      }
    });
    return flipped;
  }

  /**
   * Sweep an oriented disk along the line from `fromMm` to `toMm`, keeping
   * `axisMm` fixed. Used to bridge lateral mouse motion between throttled
   * stamps so a fast drag doesn't leave gaps along the surface.
   */
  applyDiskSweep(
    fromMm: Vec3, toMm: Vec3, axisMm: Vec3, radiusMm: number, thicknessMm: number,
  ): number {
    const dx = toMm[0] - fromMm[0];
    const dy = toMm[1] - fromMm[1];
    const dz = toMm[2] - fromMm[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return this.applyDisk(toMm, axisMm, radiusMm, thicknessMm);
    // Lateral spacing of stamps. Tighter than radius/2 to ensure overlap on
    // the soft-edge band as well as the core.
    const step = Math.max(0.25, radiusMm * 0.4);
    const n = Math.max(1, Math.ceil(dist / step));
    let total = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      total += this.applyDisk(
        [fromMm[0] + dx * t, fromMm[1] + dy * t, fromMm[2] + dz * t],
        axisMm, radiusMm, thicknessMm,
      );
    }
    return total;
  }

  /**
   * Apply a series of overlapping brushes along the line segment from
   * `fromMm` to `toMm`, sampling at ~radius/2 intervals so the union of
   * spheres covers the swept path without visible "bites" between samples.
   *
   * This is what turns fast drags from a row of discrete spheres into a
   * continuous carved tunnel.
   */
  applyBrushSweep(fromMm: Vec3, toMm: Vec3, radiusMm: number): number {
    const dx = toMm[0] - fromMm[0];
    const dy = toMm[1] - fromMm[1];
    const dz = toMm[2] - fromMm[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return this.applyBrush(toMm, radiusMm);

    const step = Math.max(0.25, radiusMm * 0.5);
    const n = Math.max(1, Math.ceil(dist / step));
    let total = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      total += this.applyBrush(
        [fromMm[0] + dx * t, fromMm[1] + dy * t, fromMm[2] + dz * t],
        radiusMm,
      );
    }
    return total;
  }

  /**
   * Carve an explicit set of flat RAS-ordered voxel indices (e.g. a wand-grown
   * region). Solid core, no feathering: wand selections already carry their
   * own intensity-defined boundary. Each model records its own originals, so
   * the same index set can be committed to several same-grid volumes and each
   * keeps correct undo data. Returns the number of voxels actually flipped.
   */
  applyIndices(rasIndices: ArrayLike<number>): number {
    if (!this.pending) throw new Error('applyIndices called outside beginStroke/endStroke');
    const { vol, mask, pending } = this;
    const ras2nat = vol.rasToNativeIndex;
    const bg = vol.backgroundValue;
    const total = mask.length;
    let flipped = 0;
    for (let n = 0; n < rasIndices.length; n++) {
      const rasIdx = rasIndices[n] | 0;
      if (rasIdx < 0 || rasIdx >= total) continue;
      if (mask[rasIdx]) continue;
      const natIdx = ras2nat[rasIdx];
      if (!pending.seen.has(rasIdx)) {
        pending.seen.set(rasIdx, readVoxel(vol.liveImg, natIdx));
      }
      if (this.edgeWrites.has(rasIdx)) this.edgeWrites.delete(rasIdx);
      this.setMaskBit(rasIdx);
      pending.newlyMasked.add(rasIdx);
      writeVoxel(vol.liveImg, natIdx, bg);
      if (this.canaryRasIdx < 0) this.canaryRasIdx = rasIdx;
      flipped++;
    }
    return flipped;
  }

  /**
   * Finalise a stroke, pushing it onto the undo stack. We record every voxel
   * the stroke touched — both fully-carved (mask bit = 1) and feathered
   * edges (mask bit = 0) — so undo restores the original intensity for the
   * soft edge too, not just the binary core.
   */
  endStroke(): StrokeDelta | null {
    if (!this.pending) return null;
    const { seen, newlyMasked } = this.pending;
    this.pending = null;
    if (seen.size === 0) return null;

    const indices = new Uint32Array(seen.size);
    const originalValues = allocLike(this.vol.liveImg, seen.size);
    const maskBits = new Uint8Array(seen.size);
    let n = 0;
    for (const [idx, origVal] of seen) {
      indices[n] = idx;
      writeVoxel(originalValues, n, origVal);
      maskBits[n] = newlyMasked.has(idx) ? 1 : 0;
      n++;
    }
    const delta: StrokeDelta = { indices, originalValues, maskBits };
    this.undo.push(delta);
    return delta;
  }

  undoStroke(): boolean {
    const delta = this.undo.pop();
    if (!delta) return false;
    const { vol, mask, edgeWrites } = this;
    const ras2nat = vol.rasToNativeIndex;
    for (let n = 0; n < delta.indices.length; n++) {
      const rasIdx = delta.indices[n];
      if (delta.maskBits[n] && mask[rasIdx]) {
        mask[rasIdx] = 0;
        this._maskedCount--;
      }
      // Whatever this voxel was doing (core or edge) before undo, it's now
      // restored to its pre-stroke value. Clear edge state so the watchdog
      // doesn't keep stamping a stale blend on top of a freshly-restored
      // voxel. (Caveat: if the voxel had a feathered value from an earlier
      // stroke, persistence of that earlier blend is lost — but the live
      // buffer still holds the correct value until NiiVue resets it.)
      edgeWrites.delete(rasIdx);
      writeVoxel(vol.liveImg, ras2nat[rasIdx], readVoxel(delta.originalValues, n));
    }
    this.redo.push(delta);
    if (this.canaryRasIdx >= 0 && !mask[this.canaryRasIdx]) this.canaryRasIdx = this.findFirstMasked();
    return true;
  }

  redoStroke(): boolean {
    const delta = this.redo.pop();
    if (!delta) return false;
    const { vol, mask, edgeWrites } = this;
    const ras2nat = vol.rasToNativeIndex;
    // Redo replays the binary core only. The exact per-edge blended values
    // aren't stored in the delta (would double its memory), so a redone
    // stroke loses its soft edges — they firm up as soon as the user carves
    // over them again. Live buffer & watchdog stay consistent because edge
    // entries for these voxels are cleared here too.
    let firstCore = -1;
    for (let n = 0; n < delta.indices.length; n++) {
      if (!delta.maskBits[n]) continue;
      const rasIdx = delta.indices[n];
      edgeWrites.delete(rasIdx);
      this.setMaskBit(rasIdx);
      writeVoxel(vol.liveImg, ras2nat[rasIdx], vol.backgroundValue);
      if (firstCore < 0) firstCore = rasIdx;
    }
    this.undo.push(delta);
    if (this.canaryRasIdx < 0 && firstCore >= 0) this.canaryRasIdx = firstCore;
    return true;
  }

  /** Restore the full original volume and clear all history. */
  reset(): void {
    const { vol, mask } = this;
    const orig = vol.originalImg as any;
    const live = vol.liveImg as any;
    live.set(orig);
    mask.fill(0);
    this._maskedCount = 0;
    this.edgeWrites.clear();
    this.undo.length = 0;
    this.redo.length = 0;
    this.pending = null;
    this.canaryRasIdx = -1;
  }

  /**
   * Bulk-apply a saved binary mask (flat RAS-ordered Uint8Array).
   * Sets mask bits, writes background value to the live buffer for each
   * masked voxel, and updates the canary index. Safe to call on a fresh
   * (empty) model immediately after construction.
   */
  applyMask(maskData: Uint8Array): void {
    const { vol, mask } = this;
    const ras2nat = vol.rasToNativeIndex;
    const bg = vol.backgroundValue;
    let firstMasked = -1;
    const len = Math.min(maskData.length, mask.length);
    for (let i = 0; i < len; i++) {
      if (!maskData[i]) continue;
      this.setMaskBit(i);
      writeVoxel(vol.liveImg, ras2nat[i], bg);
      if (firstMasked < 0) firstMasked = i;
    }
    if (firstMasked >= 0) this.canaryRasIdx = firstMasked;
  }

  /**
   * Replace the undo/redo stacks with pre-built deltas (from persistence).
   * Does NOT touch the mask or live buffer — call `applyMask` first.
   */
  loadHistory(undoStack: StrokeDelta[], redoStack: StrokeDelta[]): void {
    this.undo.length = 0;
    this.redo.length = 0;
    for (const d of undoStack) this.undo.push(d);
    for (const d of redoStack) this.redo.push(d);
  }

  private findFirstMasked(): number {
    const m = this.mask;
    for (let i = 0; i < m.length; i++) if (m[i]) return i;
    return -1;
  }

  /**
   * Estimate the local surface normal at a voxel, pointing INTO the tissue
   * (from low to high intensity). Uses a central-differences gradient of
   * the *original* volume — the live buffer is too eroded by the carve
   * itself near the boundary to give a stable direction once you've gouged
   * a hole. Returns null if the gradient is degenerate (uniform region).
   *
   * The returned vector is in mm-frame, taking the volume's per-axis
   * spacing into account so anisotropic voxels don't bias the normal
   * toward whichever axis has the smallest pixDim.
   */
  surfaceNormalInto(voxel: Vec3): Vec3 | null {
    const { dims, pixDimsMm, rasToNativeIndex, originalImg } = this.vol;
    const nx = dims.nx, ny = dims.ny, nz = dims.nz;
    const buf = originalImg as unknown as { [k: number]: number };

    const i = voxel[0] | 0, j = voxel[1] | 0, k = voxel[2] | 0;
    const sample = (di: number, dj: number, dk: number): number => {
      const ii = i + di < 0 ? 0 : i + di > nx - 1 ? nx - 1 : i + di;
      const jj = j + dj < 0 ? 0 : j + dj > ny - 1 ? ny - 1 : j + dj;
      const kk = k + dk < 0 ? 0 : k + dk > nz - 1 ? nz - 1 : k + dk;
      return buf[rasToNativeIndex[kk * nx * ny + jj * nx + ii]];
    };

    // Central differences scaled by voxel spacing → gradient in mm-frame.
    const gx = (sample(1, 0, 0) - sample(-1, 0, 0)) / (2 * pixDimsMm[0]);
    const gy = (sample(0, 1, 0) - sample(0, -1, 0)) / (2 * pixDimsMm[1]);
    const gz = (sample(0, 0, 1) - sample(0, 0, -1)) / (2 * pixDimsMm[2]);
    const norm = Math.hypot(gx, gy, gz);
    if (norm < 1e-6) return null;
    // Gradient already points from low to high intensity = outside → inside.
    return [gx / norm, gy / norm, gz / norm];
  }

  /**
   * Return a *copy* of the carved volume buffer, suitable for handing off
   * to a save / export path without aliasing the live render buffer.
   */
  snapshotDerivedVolume(): ArrayBufferView {
    const out = allocLike(this.vol.liveImg, (this.vol.liveImg as any).length);
    (out as any).set(this.vol.liveImg as any);
    return out;
  }
}
