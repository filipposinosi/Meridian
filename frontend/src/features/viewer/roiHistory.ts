/**
 * Snapshot history (undo/redo) for the full ROI drawing bitmap.
 * Entries are states; `index` points at the current one. Snapshots are copies.
 */
export const ROI_HISTORY_MAX_ENTRIES = 50;
export const ROI_HISTORY_MAX_BYTES = 200 * 1024 * 1024;

const same = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

export class RoiHistory {
  private snaps: Uint8Array[] = [];
  private index = -1;
  constructor(
    private maxEntries = ROI_HISTORY_MAX_ENTRIES,
    private maxBytes = ROI_HISTORY_MAX_BYTES,
  ) {}

  get size(): number { return this.snaps.length; }
  get canUndo(): boolean { return this.index > 0; }
  get canRedo(): boolean { return this.index >= 0 && this.index < this.snaps.length - 1; }

  reset(): void { this.snaps = []; this.index = -1; }

  private top(): Uint8Array | null { return this.index >= 0 ? this.snaps[this.index] : null; }

  /** Record the pre-edit state if nothing is recorded yet (or the volume changed). */
  prime(current: Uint8Array): void {
    const top = this.top();
    if (top && top.length === current.length) return;
    this.reset();
    this.snaps.push(new Uint8Array(current));
    this.index = 0;
  }

  /** Record the post-edit state; drops redo entries; no-op if unchanged. */
  push(current: Uint8Array): void {
    const top = this.top();
    if (top && top.length !== current.length) this.reset();
    const cur = this.top();
    if (cur && same(cur, current)) return;
    this.snaps.length = this.index + 1;
    this.snaps.push(new Uint8Array(current));
    this.index = this.snaps.length - 1;
    // Evict oldest, but always keep at least two states.
    while (
      this.snaps.length > 2
      && (this.snaps.length > this.maxEntries || this.snaps.length * current.length > this.maxBytes)
    ) {
      this.snaps.shift();
      this.index--;
    }
  }

  /** Step back; untracked edits in `current` are captured first. Returns the state to apply, or null. */
  undo(current: Uint8Array): Uint8Array | null {
    const top = this.top();
    if (!top || top.length !== current.length) return null;
    if (!same(top, current)) this.push(current);
    if (this.index <= 0) return null;
    this.index--;
    return new Uint8Array(this.snaps[this.index]);
  }

  redo(): Uint8Array | null {
    if (!this.canRedo) return null;
    this.index++;
    return new Uint8Array(this.snaps[this.index]);
  }
}
