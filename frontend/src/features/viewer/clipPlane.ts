export type ClipOrientation = 'axial' | 'coronal' | 'sagittal' | 'view';
export type ClipTriple = [number, number, number];

export interface ClipPrefs {
  on: boolean;
  orientation: ClipOrientation;
  /** 0..100, mapped onto the depths that cut the volume (see clipDepthAziElev). */
  depthPct: number;
  flip: boolean;
  /** Camera [azimuth, elevation] captured when "view" was chosen. */
  viewAziElev?: [number, number];
}

export const DEFAULT_CLIP_PREFS: ClipPrefs = { on: false, orientation: 'axial', depthPct: 50, flip: false };

/** NiiVue treats depth >= 1.8 as "no clip plane". */
export const CLIP_OFF: ClipTriple = [2, 0, 0];

/**
 * NiiVue [depth, azimuth, elevation]. Its plane normal is sph2cartDeg(azimuth + 180, elevation):
 * azimuth 0 / elevation 0 gives n = +y (coronal), elevation 90 gives n = -z (axial), azimuth 90 gives
 * n = -x (sagittal). Adding 180 to azimuth reverses the normal; for axial the azimuth is irrelevant,
 * so flip uses elevation -90 instead. Voxels with dot(n, p) + depth < 0 are cut, so axial at 50 %
 * removes the top half.
 */
export function clipDepthAziElev(p: ClipPrefs): ClipTriple {
  if (!p.on) return [...CLIP_OFF];
  const pct = Number.isFinite(p.depthPct) ? Math.min(100, Math.max(0, p.depthPct)) : 50;
  // Depth is the plane's offset from the volume centre in the shader's unit cube (dot(n, p - 0.5) + depth).
  // An axis plane crosses the volume for |depth| <= 0.5 (the faces), a view-aligned one up to the
  // half-diagonal sqrt(3)/2, so 0 % and 100 % sit on the faces / farthest corners.
  const span = p.orientation === 'view' ? Math.sqrt(3) : 1;
  const d = (pct / 100 - 0.5) * span;
  let azi = 0;
  let elev = 0;
  switch (p.orientation) {
    case 'axial': elev = p.flip ? -90 : 90; break;
    case 'coronal': break;
    case 'sagittal': azi = 90; break;
    case 'view': [azi, elev] = p.viewAziElev ?? [0, 0]; break;
  }
  if (p.flip && p.orientation !== 'axial') azi += 180;
  return [d, azi, elev];
}

/**
 * NiiVue also moves an active plane by itself: a left-drag in the render tile rotates it (drawScene) and
 * the wheel steps its depth (sliceScroll3D; Meridian's capture-phase wheel handler already pre-empts that).
 * Both announce through onClipPlaneChange after writing the scene, so restore the target there. The
 * scene arrays are assigned directly (not via setClipPlane) to avoid re-entering the hook.
 */
export function installClipGuard(nv: any, getTarget: () => ClipTriple): () => void {
  if (!nv || typeof nv !== 'object' || !('onClipPlaneChange' in nv)) return () => {};
  const prev = nv.onClipPlaneChange;
  const guard = (clipPlane: number[]) => {
    const scene = nv.scene;
    const idx = nv.uiData?.activeClipPlaneIndex ?? 0;
    const want = getTarget();
    const have = scene?.clipPlaneDepthAziElevs?.[idx];
    if (scene && have && (have[0] !== want[0] || have[1] !== want[1] || have[2] !== want[2])) {
      scene.clipPlaneDepthAziElevs[idx] = [...want];
      const v = sph2cartDeg(want[1] + 180, want[2]);
      scene.clipPlanes[idx] = [v[0], v[1], v[2], want[0]];
      return prev?.call(nv, scene.clipPlanes[idx]);
    }
    return prev?.call(nv, clipPlane);
  };
  nv.onClipPlaneChange = guard;
  return () => { if (nv.onClipPlaneChange === guard) nv.onClipPlaneChange = prev; };
}

/** Mirror of NiiVue's sph2cartDeg (0.69). */
function sph2cartDeg(azimuth: number, elevation: number): [number, number, number] {
  const phi = -elevation * (Math.PI / 180);
  const theta = ((azimuth - 90) % 360) * (Math.PI / 180);
  const r: [number, number, number] = [Math.cos(phi) * Math.cos(theta), Math.cos(phi) * Math.sin(theta), Math.sin(phi)];
  const len = Math.hypot(r[0], r[1], r[2]);
  return len > 0 ? [r[0] / len, r[1] / len, r[2] / len] : r;
}
