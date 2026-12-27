import { GLASS_DEFAULT_OPACITY, ensureGlassShader } from './glassShader';
import { setGlassMeshes, setGlassOverlayHidden, setGlassVolumes } from '../../lib/viewerDepth';
import type { RGB } from './glassPlan';
import { invert } from './gateWindow';

/** Non-focused labels keep this fraction of their opacity while one label is focused. */
export const GLASS_FOCUS_DIM = 0.25;

export interface GlassMeshInput {
  /** Item key (path|mode|threshold); several meshes (one per label) may share it. */
  key: string;
  /** Label id of a per-label mesh (absent for a binary layer's single mesh). */
  label?: number;
  name: string;
  buffer: ArrayBuffer;
  rgb: RGB;
  /** Opacity factor 0..1 relative to the layer opacity (default 1). */
  strength?: number;
}

/** What the user sees of one layer: its opacity slider (ghost folded in), the visible labels and the focused one. */
export interface GlassLayerDisplay {
  opacity: number;
  /** Visible label ids; null/absent = all. */
  visible?: ReadonlySet<number> | null;
  focus?: number | null;
}

/** Visibility and opacity uniform of one mesh. Hidden labels, opacity 0 and ghosted-out layers draw nothing. */
export function meshDisplay(d: GlassLayerDisplay, label?: number): { visible: boolean; opacity: number } {
  const opacity = Math.min(1, Math.max(0, d.opacity)) * GLASS_DEFAULT_OPACITY;
  if (opacity <= 0.001) return { visible: false, opacity: 0 };
  if (label !== undefined && d.visible && !d.visible.has(label)) return { visible: false, opacity: 0 };
  const dim = label !== undefined && d.focus != null && d.focus !== label ? GLASS_FOCUS_DIM : 1;
  return { visible: true, opacity: opacity * dim };
}

/**
 * Rigid/affine move (3x4, RAS mm) of a volume from where its file puts it to where it is displayed, or null when it
 * has not moved. Live registration only changes `hdr.affine`; the surfaces are built from the file and need this too.
 */
export function volumePose(vol: any): number[][] | null {
  const now = vol?.hdr?.affine, file = vol?.originalAffine;
  if (!now || !file) return null;
  let moved = false;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) if (Math.abs(now[r][c] - file[r][c]) > 1e-5) moved = true;
  const inv = moved ? invert(file) : null;
  if (!inv) return null;
  return [0, 1, 2].map(r => {
    const m = [0, 1, 2].map(c => now[r][0] * inv[0][c] + now[r][1] * inv[1][c] + now[r][2] * inv[2][c]);
    return [...m, now[r][3] - m[0] * file[0][3] - m[1] * file[1][3] - m[2] * file[2][3]];
  });
}

/** A planned glass layer: its item key, the volume it comes from, and that volume's source path. */
/** vol is null while the layer is merely hidden (unloaded but still in the rail): its surfaces stay, invisible. */
export interface PlannedGlass { key: string; sourcePath: string; vol: any | null }
/** The user's label choices for a source path: visible ids (undefined = all) and the focused id. */
export interface GlassLabelState { visible?: ReadonlySet<number>; focus?: number | null }

/**
 * Re-apply every layer's display state (layer opacity incl. ghost, hidden labels, focus) and decide how the
 * raycast colour of glass layers is hidden.
 *  - Planning-safe (NiiVue's native shader merges all overlays into one texture): all or nothing, the overlay
 *    colour is hidden only when every visible overlay is a glass layer whose surfaces have all loaded.
 *  - Cinematic (per-layer value textures): `setGlassVolumes` flags exactly the glass layers and the recolour
 *    program skips them, so a continuous overlay (FLAIR) keeps rendering next to a glass segmentation.
 *    A label map as the background (index 0) is skipped too, but only while another layer is visible: with
 *    nothing else to draw the program returns NiiVue's own colour, so a lone background label still shows.
 * Without loaded surfaces nothing disappears.
 */
export function refreshGlass(
  surfaces: GlassSurfaces, planned: readonly PlannedGlass[], labelState: (path: string) => GlassLabelState, draw = true,
): void {
  for (const p of planned) if (p.vol) surfaces.setPose(p.key, volumePose(p.vol));
  const glassOf = new Map(planned.filter(p => p.vol).map(p => [p.vol, p.key]));
  const overlays = (surfaces.viewer.volumes ?? []).slice(1).filter((v: any) => (v.opacity ?? 1) > 0);
  surfaces.setGlassVolumes([...glassOf].filter(([, k]) => surfaces.isReady(k)).map(([v]) => v));
  surfaces.setOverlayHidden(overlays.length > 0 && overlays.every((v: any) => { const k = glassOf.get(v); return !!k && surfaces.isReady(k); }));
  const states = new Map<string, GlassLayerDisplay>();
  for (const { key, sourcePath, vol } of planned) {
    const { visible, focus } = labelState(sourcePath);
    states.set(key, { opacity: vol ? vol.opacity ?? 1 : 0, visible, focus });
  }
  surfaces.setDisplay(states, draw);
}

interface Entry { mesh: any; label?: number; /** Vertices as built from the file; kept once the layer has moved. */ filePts?: Float32Array }

/**
 * Owns the glass meshes of one Niivue instance: adds/removes them, registers them with the
 * viewerDepth glass pass (3D only, never in 2D / depth prepass / tract probe), and applies each
 * layer's display state (opacity, hidden labels, focus) without touching NiiVue's mesh buffers.
 */
export class GlassSurfaces {
  private groups = new Map<string, Entry[]>();
  private display = new Map<string, GlassLayerDisplay>();
  private loading = new Set<string>();
  private poses = new Map<string, number[][] | null>();
  private moving = new Set<string>();

  constructor(private nv: any, private NVMesh: any) {}

  has(key: string): boolean { return this.groups.has(key); }
  /** A layer is ready once every one of its meshes is in; until then its raycast colour stays visible. */
  isReady(key: string): boolean { return this.groups.has(key) && !this.loading.has(key) && !this.moving.has(key); }
  /** Mark a layer as still loading (its meshes arrive in batches); remove() and end() clear it. */
  begin(key: string): void { this.loading.add(key); }
  end(key: string): void { this.loading.delete(key); }
  /** While its volume is being moved a layer shows its raycast colour, not surfaces left at the old position. */
  setMoving(key: string, on: boolean): void { if (on) this.moving.add(key); else this.moving.delete(key); }
  /** Put a layer's surfaces where its volume is displayed (`volumePose`). Waits while the layer is still moving. */
  setPose(key: string, pose: number[][] | null): void {
    if (this.moving.has(key) || JSON.stringify(this.poses.get(key) ?? null) === JSON.stringify(pose)) return;
    this.poses.set(key, pose);
    for (const e of this.groups.get(key) ?? []) this.poseOne(e, pose);
  }
  keys(): string[] { return [...this.groups.keys()]; }
  meshCount(): number { let n = 0; for (const g of this.groups.values()) n += g.length; return n; }
  /** The meshes of one item (all labels), for tests and the carve pass. */
  meshes(key: string): any[] { return (this.groups.get(key) ?? []).map(e => e.mesh); }

  /** The Niivue instance these surfaces belong to. */
  get viewer(): any { return this.nv; }

  async add(input: GlassMeshInput, signal?: AbortSignal): Promise<any> {
    return (await this.addMany([input], signal))[0];
  }

  /**
   * Add several meshes with one refresh. Adding a mesh makes NiiVue re-upload every volume and
   * redraw (setMesh -> updateGLVolume), far too slow per label. Parsing awaits happen first; the
   * deferral then lives only inside one synchronous block (so the viewer never stays frozen and
   * nothing can interleave), followed by a single updateGLVolume/draw. A run aborted while parsing adds nothing.
   */
  async addMany(inputs: GlassMeshInput[], signal?: AbortSignal): Promise<any[]> {
    const nv = this.nv;
    const shader = ensureGlassShader(nv);
    const parsed = [];
    for (const input of inputs) {
      const rgba = new Uint8Array([input.rgb[0], input.rgb[1], input.rgb[2], Math.round(255 * (input.strength ?? 1))]);
      parsed.push({ input, mesh: await this.NVMesh.loadFromUrl({ url: input.name, buffer: input.buffer, name: input.name, rgba255: rgba, gl: nv.gl }) });
    }
    if (signal?.aborted) return [];
    const update = nv.updateGLVolume;
    const draw = nv.drawScene;
    const deferredUpdate = () => {};
    const deferredDraw = () => {};
    nv.updateGLVolume = deferredUpdate;
    nv.drawScene = deferredDraw;
    const added: any[] = [];
    try {
      for (const { input, mesh } of parsed) {
        nv.addMesh(mesh);
        const registered = nv.meshes?.find((m: any) => m.id === mesh.id) ?? mesh;
        nv.setMeshShader(registered.id, shader);
        const list = this.groups.get(input.key) ?? [];
        const entry: Entry = { mesh: registered, label: input.label };
        list.push(entry);
        this.groups.set(input.key, list);
        const pose = this.poses.get(input.key);
        if (pose) this.poseOne(entry, pose);
        this.applyOne(input.key, registered, this.display.get(input.key) ?? { opacity: 1 }, input.label);
        added.push(registered);
      }
    } finally {
      // Restore only our own wrappers: someone may have re-wrapped in between.
      if (nv.updateGLVolume === deferredUpdate) nv.updateGLVolume = update;
      if (nv.drawScene === deferredDraw) nv.drawScene = draw;
    }
    nv.updateGLVolume?.();
    this.publish();
    return added;
  }

  /** Forget groups whose meshes NiiVue no longer holds (e.g. after a loadMeshes() reset). */
  prune(): void {
    const present = new Set<any>(this.nv.meshes ?? []);
    for (const [key, list] of [...this.groups]) {
      if (list.some(e => !present.has(e.mesh))) this.remove(key);
    }
  }

  remove(key: string): void {
    const list = this.groups.get(key);
    if (!list) return;
    for (const { mesh } of list) {
      try { this.nv.removeMesh(mesh); } catch { /* already gone */ }
    }
    this.groups.delete(key);
    this.display.delete(key);
    this.loading.delete(key);
    this.poses.delete(key);
    this.moving.delete(key);
    this.publish();
  }

  clear(): void {
    for (const key of this.keys()) this.remove(key);
    this.publish();
  }

  /** Apply the display state of several layers at once; one redraw (opacity / visible are plain fields NiiVue reads each frame). */
  setDisplay(states: ReadonlyMap<string, GlassLayerDisplay>, draw = true): void {
    for (const [key, d] of states) {
      this.display.set(key, d);
      for (const { mesh, label } of this.groups.get(key) ?? []) this.applyOne(key, mesh, d, label);
    }
    if (draw) this.nv.drawScene?.();
  }

  /** The overlay raycast colour is hidden in 3D while every visible overlay has glass surfaces instead. */
  setOverlayHidden(hidden: boolean): void {
    setGlassOverlayHidden(this.nv, hidden);
  }

  /** Volumes whose layer the cinematic recolour must skip because their surfaces replace them. */
  setGlassVolumes(volumes: readonly any[]): void {
    setGlassVolumes(this.nv, volumes);
  }

  /** Re-tint existing glass meshes for a key without refetching geometry. */
  recolor(key: string, rgb: RGB, labelColors?: Record<number, RGB>, strength = 1, draw = true): boolean {
    const entries = this.groups.get(key);
    if (!entries?.length) return false;
    const a = Math.round(255 * strength);
    const gl = this.nv.gl ?? this.nv.canvas?.getContext?.('webgl2');
    let changed = false;
    for (const { mesh, label } of entries) {
      const [r, g, b] = label !== undefined ? (labelColors?.[label] ?? rgb) : rgb;
      const prev = mesh.rgba255;
      if (prev && prev[0] === r && prev[1] === g && prev[2] === b && prev[3] === a) continue;
      mesh.rgba255 = new Uint8Array([r, g, b, a]);
      if (gl) mesh.updateMesh?.(gl);
      changed = true;
    }
    if (changed && draw) this.nv.drawScene?.();
    return changed;
  }

  private poseOne(e: Entry, pose: number[][] | null): void {
    if (!e.mesh.pts) return;
    const src = (e.filePts ??= new Float32Array(e.mesh.pts));
    // A new array, not an in-place write: the displacement session takes it as the mesh's new undisplaced shape.
    const out = new Float32Array(src);
    if (pose) {
      for (let i = 0; i < src.length; i += 3) {
        for (let r = 0; r < 3; r++) out[i + r] = pose[r][0] * src[i] + pose[r][1] * src[i + 1] + pose[r][2] * src[i + 2] + pose[r][3];
      }
    }
    e.mesh.pts = out;
    const gl = this.nv.gl ?? this.nv.canvas?.getContext?.('webgl2');
    if (gl) e.mesh.updateMesh?.(gl);
  }

  private applyOne(key: string, mesh: any, d: GlassLayerDisplay, label?: number): void {
    const m = meshDisplay(d, label);
    mesh.visible = m.visible && !this.moving.has(key);
    mesh.opacity = m.opacity;
  }

  private publish(): void {
    setGlassMeshes(this.nv, [...this.groups.values()].flatMap(g => g.map(e => e.mesh)));
    this.nv.drawScene?.();
  }
}
