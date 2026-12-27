// Mat4 helpers + recomputation of Niivue's 3D render MVP.
//
// We re-derive the MVP that Niivue uses in its 3D render pane so we can:
//   - project a primitive's wireframe to canvas pixels for visual overlay,
//   - (optionally) project streamline points for screen-space hit testing.
//
// Niivue 0.57 builds its 3D MVP roughly like:
//   ortho projection sized to (0.7 * furthestVertexFromOrigin / volScaleMultiplier)
//   model = translate(0,0,-scale*1.8)
//         * rotateX(deg2rad(270 - elevation))
//         * rotateZ(deg2rad(azimuth - 180))
//         * translate(-volumeCenter)
//   mvp = projection * model
//
// We reproduce this here. Small differences (e.g. exact `furthestVertexFromOrigin`
// or `volScaleMultiplier`) are acceptable because this matrix is used ONLY for
// the overlay rendering of the edit primitive — the actual streamline / primitive
// intersection test runs entirely in mm space (see geometry.ts).

/** 4x4 matrix (column-major) - used for MVP and projection math. */
export type Mat4 = Float64Array;

export function mat4Identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  return m;
}

/** Multiply two 4x4 column-major matrices: result = a * b. */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += a[k * 4 + row] * b[col * 4 + k];
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function mat4Translate(m: Mat4, tx: number, ty: number, tz: number): Mat4 {
  const t = mat4Identity();
  t[12] = tx; t[13] = ty; t[14] = tz;
  return mat4Multiply(m, t);
}

export function mat4RotateX(m: Mat4, rad: number): Mat4 {
  const c = Math.cos(rad), s = Math.sin(rad);
  const r = mat4Identity();
  r[5] = c;  r[6] = s;
  r[9] = -s; r[10] = c;
  return mat4Multiply(m, r);
}

export function mat4RotateZ(m: Mat4, rad: number): Mat4 {
  const c = Math.cos(rad), s = Math.sin(rad);
  const r = mat4Identity();
  r[0] = c;  r[1] = s;
  r[4] = -s; r[5] = c;
  return mat4Multiply(m, r);
}

export function mat4Ortho(l: number, r: number, b: number, t: number, n: number, f: number): Mat4 {
  const m = new Float64Array(16);
  m[0] = 2 / (r - l);
  m[5] = 2 / (t - b);
  m[10] = -2 / (f - n);
  m[12] = -(r + l) / (r - l);
  m[13] = -(t + b) / (t - b);
  m[14] = -(f + n) / (f - n);
  m[15] = 1;
  return m;
}

const DEG = Math.PI / 180;

export interface SceneInfo {
  center: [number, number, number];      // mm
  furthestVertexFromOrigin: number;      // mm
  pivot: [number, number, number];       // mm
  position: [number, number, number] | null;
  azimuthDeg: number;
  elevationDeg: number;
  volScaleMultiplier: number;
  /** Size of the 3D viewport in CSS pixels (i.e. the 3D pane, not the whole canvas). */
  canvasWidth: number;
  canvasHeight: number;
  mvpMatrix: Float32Array | Float64Array | null;
}

/** Rect of a Niivue pane inside the canvas, in CSS pixels. */
export interface Render3DRect {
  left: number; top: number; width: number; height: number;
}

/** Per-pane info gathered from Niivue's `screenSlices`. */
export interface PaneInfo {
  /** 0 axial, 1 coronal, 2 sagittal, 4 render(3D). */
  axCorSag: 0 | 1 | 2 | 4;
  rect: Render3DRect;
  /** Niivue's world→screen matrix (column-major 4x4 Float32Array) if available. */
  worldToScreen: Float32Array | null;
  /** Field of view in mm [width, height] for 2D panes. */
  fovMM: [number, number] | null;
  /** Top-left corner in mm [x, y] for 2D panes. */
  leftTopMM: [number, number] | null;
  /** Slice fraction (0-1) along the depth axis for 2D panes. */
  sliceFrac: number | null;
}

export interface ProjectionResult {
  mvp: Mat4;
  /** Project a mm point to canvas pixel space (origin top-left, y down). */
  project(x: number, y: number, z: number): { sx: number; sy: number; depth: number };
}

export function buildNiivue3DProjection(s: SceneInfo): ProjectionResult {
  const w = s.canvasWidth, h = s.canvasHeight;

  if (s.mvpMatrix) {
    const mvp = new Float64Array(s.mvpMatrix);
    return {
      mvp,
      project(x, y, z) {
        const cx = mvp[0]*x + mvp[4]*y + mvp[8]*z  + mvp[12];
        const cy = mvp[1]*x + mvp[5]*y + mvp[9]*z  + mvp[13];
        const cz = mvp[2]*x + mvp[6]*y + mvp[10]*z + mvp[14];
        const cw = mvp[3]*x + mvp[7]*y + mvp[11]*z + mvp[15];
        const ndcX = cx / cw;
        const ndcY = cy / cw;
        return {
          sx: (ndcX * 0.5 + 0.5) * w,
          sy: (1 - (ndcY * 0.5 + 0.5)) * h,
          depth: cz / cw,
        };
      },
    };
  }

  // Fallback: reconstruct Niivue 0.57's calculateMvpMatrix().
  const scale = (0.8 * s.furthestVertexFromOrigin) / Math.max(1e-6, s.volScaleMultiplier);
  const whratio = s.canvasWidth / Math.max(1, s.canvasHeight);
  let proj: Mat4;
  if (whratio < 1) {
    proj = mat4Ortho(-scale, scale, -scale / whratio, scale / whratio, scale * 0.01, scale * 8.0);
  } else {
    proj = mat4Ortho(-scale * whratio, scale * whratio, -scale, scale, scale * 0.01, scale * 8.0);
  }
  let model = mat4Identity();
  model[0] = -1;
  model = mat4Translate(model, 0, 0, -scale * 1.8);
  if (s.position) model = mat4Translate(model, s.position[0], s.position[1], s.position[2]);
  model = mat4RotateX(model, (270 - s.elevationDeg) * DEG);
  model = mat4RotateZ(model, (s.azimuthDeg - 180) * DEG);
  model = mat4Translate(model, -s.pivot[0], -s.pivot[1], -s.pivot[2]);
  const mvp = mat4Multiply(proj, model);

  return {
    mvp,
    project(x, y, z) {
      const cx = mvp[0]*x + mvp[4]*y + mvp[8]*z  + mvp[12];
      const cy = mvp[1]*x + mvp[5]*y + mvp[9]*z  + mvp[13];
      const cz = mvp[2]*x + mvp[6]*y + mvp[10]*z + mvp[14];
      const cw = mvp[3]*x + mvp[7]*y + mvp[11]*z + mvp[15];
      const ndcX = cx / cw;
      const ndcY = cy / cw;
      return {
        sx: (ndcX * 0.5 + 0.5) * w,
        sy: (1 - (ndcY * 0.5 + 0.5)) * h,
        depth: cz / cw,
      };
    },
  };
}

/**
 * Read all panes from Niivue's `screenSlices`. Each entry's `leftTopWidthHeight`
 * is in device pixels and `axCorSag` identifies the orientation
 * (0/1/2 = axial/coronal/sagittal, 4 = 3D render). Rects are returned in
 * CSS pixels for direct use with DOM positioning and pointer events.
 *
 * Also extracts the per-pane world→screen matrix if available (Niivue stores
 * it as `AxyzMxy`, a 4x4 column-major Float32Array). This matrix gives us the
 * true mm→pixel mapping accounting for zoom, pan, and orientation, eliminating
 * the need to guess axis conventions.
 */
/** Backing-store pixels per CSS pixel of a canvas (NiiVue's dpr), falling back to the window ratio before layout. */
export function canvasPixelRatio(canvas: { width: number; getBoundingClientRect(): { width: number } } | undefined): number {
  const w = canvas?.getBoundingClientRect().width ?? 0;
  return canvas && w > 0 && canvas.width > 0 ? canvas.width / w : (window.devicePixelRatio || 1);
}

export function getAllPanes(nv: any): PaneInfo[] {
  if (!nv || !nv.canvas) return [];
  const out: PaneInfo[] = [];
  const slices = nv.screenSlices;
  // Use actual canvas CSS/buffer ratio rather than window.devicePixelRatio.
  // When the canvas CSS size differs from canvas.width/dpr (e.g. in flex layouts
  // where the browser stretches the canvas), using dpr gives wrong CSS offsets.
  const canvas = nv.canvas as HTMLCanvasElement;
  const dpr = window.devicePixelRatio || 1;
  // clientWidth is 0 when the canvas hasn't been laid out yet — fall back to 1/dpr.
  const scaleX = canvas.width  > 0 ? (canvas.clientWidth  > 0 ? canvas.clientWidth  / canvas.width  : 1 / dpr) : 1;
  const scaleY = canvas.height > 0 ? (canvas.clientHeight > 0 ? canvas.clientHeight / canvas.height : 1 / dpr) : 1;
  if (Array.isArray(slices) && slices.length) {
    for (const s of slices) {
      if (!s || !s.leftTopWidthHeight) continue;
      const ltwh = s.leftTopWidthHeight;
      let orientation: 0 | 1 | 2 | 4 = 4;
      if (s.axCorSag !== undefined) {
        orientation = s.axCorSag as 0 | 1 | 2 | 4;
      } else if (s.sliceType !== undefined) {
        if (s.sliceType === 0) orientation = 0;
        else if (s.sliceType === 1) orientation = 1;
        else if (s.sliceType === 2) orientation = 2;
        else if (s.sliceType === 4) orientation = 4;
      }
      const fovMM = Array.isArray(s.fovMM) && s.fovMM.length >= 2 ? s.fovMM as [number, number] : null;
      const leftTopMM = Array.isArray(s.leftTopMM) && s.leftTopMM.length >= 2 ? s.leftTopMM as [number, number] : null;
      const sliceFrac = (typeof s.sliceFrac === 'number' && orientation !== 4) ? s.sliceFrac : null;
      // AxyzMxy is Niivue's per-pane world→screen matrix (Float32Array, column-major 4x4)
      const worldToScreen = (s.AxyzMxy instanceof Float32Array || Array.isArray(s.AxyzMxy)) && s.AxyzMxy.length >= 16
        ? (s.AxyzMxy instanceof Float32Array ? s.AxyzMxy : new Float32Array(s.AxyzMxy))
        : null;

      out.push({
        axCorSag: orientation,
        rect: {
          left:   ltwh[0] * scaleX,
          top:    ltwh[1] * scaleY,
          width:  ltwh[2] * scaleX,
          height: ltwh[3] * scaleY,
        },
        worldToScreen,
        fovMM,
        leftTopMM,
        sliceFrac,
      });
    }
  }
  if (!out.length) {
    const w = nv.canvas.clientWidth  || nv.canvas.width  || 1;
    const h = nv.canvas.clientHeight || nv.canvas.height || 1;
    out.push({ axCorSag: 4, rect: { left: 0, top: 0, width: w, height: h }, worldToScreen: null, fovMM: null, leftTopMM: null, sliceFrac: null });
  }
  return out;
}

/** Convenience: just the 3D render pane (legacy). */
export function getRender3DRect(nv: any): Render3DRect | null {
  const panes = getAllPanes(nv);
  const r = panes.find(p => p.axCorSag === 4);
  return r ? r.rect : (panes[0]?.rect ?? null);
}

/**
 * Build an mm → pane-pixel projection for a 2D slice pane (axial/coronal/sagittal).
 *
 * If Niivue provides `fovMM` and `leftTopMM` (the actual field of view and top-left
 * corner in mm space for the rendered pane), we use those for perfect alignment.
 * These values account for zoom, pan, and orientation exactly as Niivue renders them.
 *
 * Otherwise we fall back to a heuristic axis/sign convention:
 *   axial    (axCorSag=0): u-axis = +X (right), v-axis = +Y (anterior up)
 *   coronal  (axCorSag=1): u-axis = +X (right), v-axis = +Z (superior up)
 *   sagittal (axCorSag=2): u-axis = -Y (anterior right), v-axis = +Z (superior up)
 *
 * The slice axis (coordinate ignored for u/v) just becomes the returned `depth`.
 * Pane-local pixel origin is the top-left of the pane; screen y grows downward.
 */
export function buildSliceProjection(
  pane: PaneInfo,
  volumeMin: [number, number, number],
  volumeMax: [number, number, number],
): ProjectionResult {
  const w = pane.rect.width, h = pane.rect.height;

  // If Niivue provides worldToScreen matrix, use it directly (most accurate)
  if (pane.worldToScreen) {
    const m = new Float64Array(pane.worldToScreen);
    return {
      mvp: m,
      project(x, y, z) {
        const cx = m[0]*x + m[4]*y + m[8]*z  + m[12];
        const cy = m[1]*x + m[5]*y + m[9]*z  + m[13];
        const cz = m[2]*x + m[6]*y + m[10]*z + m[14];
        const cw = m[3]*x + m[7]*y + m[11]*z + m[15];
        const ndcX = cx / cw;
        const ndcY = cy / cw;
        return {
          sx: (ndcX * 0.5 + 0.5) * w,
          sy: (1 - (ndcY * 0.5 + 0.5)) * h,
          depth: cz / cw,
        };
      },
    };
  }

  // If Niivue provides fovMM and leftTopMM, use them for perfect alignment.
  if (pane.fovMM && pane.leftTopMM) {
    // Determine which axes are visible for this pane orientation
    let ui: 0 | 1 | 2, vi: 0 | 1 | 2;
    let signU = 1, signV = 1;
    switch (pane.axCorSag) {
      case 0: ui = 0; vi = 1; signU =  1; signV =  1; break; // axial: +X right, +Y up
      case 1: ui = 0; vi = 2; signU =  1; signV =  1; break; // coronal: +X right, +Z up
      case 2: ui = 1; vi = 2; signU = -1; signV =  1; break; // sagittal: +Y left, +Z up
      default:
        ui = 0; vi = 1; break; // fallback
    }

    const fovMMU = pane.fovMM[0];
    const fovMMV = pane.fovMM[1];
    const leftMMU = pane.leftTopMM[0];
    const leftMMV = pane.leftTopMM[1];
    const otherIdx = (3 - ui - vi) as 0 | 1 | 2;

    return {
      mvp: new Float64Array(16),
      project(x, y, z) {
        const muvw: [number, number, number] = [x, y, z];
        const u = muvw[ui], v = muvw[vi];
        // Map mm to pixel space using Niivue's actual FOV and left-top
        const sx = (u - leftMMU) / fovMMU * w;
        // Screen y grows downward, but +v should be up on the pane
        const sy = h - (v - leftMMV) / fovMMV * h;
        return { sx, sy, depth: muvw[otherIdx] };
      },
    };
  }

  // Fallback: heuristic axis/sign convention using volume extents.
  const center: [number, number, number] = [
    (volumeMin[0] + volumeMax[0]) * 0.5,
    (volumeMin[1] + volumeMax[1]) * 0.5,
    (volumeMin[2] + volumeMax[2]) * 0.5,
  ];

  let ui: 0 | 1 | 2, vi: 0 | 1 | 2;
  let signU = 1, signV = 1;
  switch (pane.axCorSag) {
    case 0: ui = 0; vi = 1; signU =  1; signV =  1; break; // axial: +X right, +Y up
    case 1: ui = 0; vi = 2; signU =  1; signV =  1; break; // coronal: +X right, +Z up
    case 2: ui = 1; vi = 2; signU = -1; signV =  1; break; // sagittal: +Y left, +Z up
    default:
      ui = 0; vi = 1; break;
  }

  const fovU = Math.max(1e-6, volumeMax[ui] - volumeMin[ui]);
  const fovV = Math.max(1e-6, volumeMax[vi] - volumeMin[vi]);
  const mmPerPx = Math.max(fovU / w, fovV / h);

  const cU = center[ui], cV = center[vi];
  const otherIdx = (3 - ui - vi) as 0 | 1 | 2;

  return {
    mvp: new Float64Array(16),
    project(x, y, z) {
      const muvw: [number, number, number] = [x, y, z];
      const u = muvw[ui], v = muvw[vi];
      const sx = w * 0.5 + signU * (u - cU) / mmPerPx;
      const sy = h * 0.5 - signV * (v - cV) / mmPerPx;
      return { sx, sy, depth: muvw[otherIdx] };
    },
  };
}

/** Get the union of extents (mm) across volumes and meshes currently loaded. */
export function getVolumeExtents(nv: any): { min: [number, number, number]; max: [number, number, number] } | null {
  if (!nv) return null;
  let minV: [number, number, number] = [ Infinity,  Infinity,  Infinity];
  let maxV: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const acc = (mn: any, mx: any) => {
    if (!mn || !mx) return;
    for (let i = 0; i < 3; i++) {
      if (mn[i] < minV[i]) minV[i] = mn[i];
      if (mx[i] > maxV[i]) maxV[i] = mx[i];
    }
  };
  (nv.volumes || []).forEach((v: any) => acc(v.extentsMin, v.extentsMax));
  (nv.meshes  || []).forEach((m: any) => acc(m.extentsMin, m.extentsMax));
  if (!isFinite(minV[0])) return null;
  return { min: minV, max: maxV };
}

/** Get scene info from a Niivue instance (best-effort across minor versions). */
export function readSceneInfo(nv: any, rect?: Render3DRect | null): SceneInfo | null {
  if (!nv || !nv.scene || !nv.canvas) return null;
  const r = rect ?? getRender3DRect(nv);
  // Determine scene center & radius from loaded volumes / meshes.
  let minV: [number, number, number] = [ Infinity,  Infinity,  Infinity];
  let maxV: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const acc = (mn: any, mx: any) => {
    if (!mn || !mx) return;
    for (let i = 0; i < 3; i++) {
      if (mn[i] < minV[i]) minV[i] = mn[i];
      if (mx[i] > maxV[i]) maxV[i] = mx[i];
    }
  };
  (nv.volumes || []).forEach((v: any) => acc(v.extentsMin, v.extentsMax));
  (nv.meshes  || []).forEach((m: any) => acc(m.extentsMin, m.extentsMax));
  if (!isFinite(minV[0])) {
    minV = [-100, -100, -100]; maxV = [100, 100, 100];
  }
  const center: [number, number, number] = [
    (minV[0] + maxV[0]) * 0.5,
    (minV[1] + maxV[1]) * 0.5,
    (minV[2] + maxV[2]) * 0.5,
  ];
  // furthestVertexFromOrigin is Niivue-internal; fall back to corner distance from center
  const dx = maxV[0] - minV[0], dy = maxV[1] - minV[1], dz = maxV[2] - minV[2];
  const furthest = nv.furthestVertexFromOrigin
    ?? Math.sqrt(dx*dx + dy*dy + dz*dz) * 0.5;

  let mvpMatrix: Float32Array | Float64Array | null = null;
  try {
    if (typeof nv.calculateMvpMatrix === 'function') {
      const dpr = canvasPixelRatio(nv.canvas);
      const ltwh = r
        ? [r.left * dpr, r.top * dpr, r.width * dpr, r.height * dpr]
        : [0, 0, 0, 0];
      const result = nv.calculateMvpMatrix(null, ltwh, nv.scene.renderAzimuth ?? 220, nv.scene.renderElevation ?? 15);
      if (Array.isArray(result) && result[0]) {
        mvpMatrix = result[0];
      }
    }
  } catch (e) {
  }

  const pivotSource = Array.isArray(nv.pivot3D) ? nv.pivot3D : center;
  const positionSource = Array.isArray(nv.position) ? nv.position : null;

  return {
    center,
    furthestVertexFromOrigin: nv.furthestFromPivot ?? furthest,
    pivot: [pivotSource[0], pivotSource[1], pivotSource[2]],
    position: positionSource ? [positionSource[0], positionSource[1], positionSource[2]] : null,
    azimuthDeg: nv.scene.renderAzimuth ?? 220,
    elevationDeg: nv.scene.renderElevation ?? 15,
    volScaleMultiplier: nv.scene.volScaleMultiplier ?? 1.0,
    // 3D-pane size in CSS pixels (matches pointer events on the overlay).
    canvasWidth:  r?.width  ?? (nv.canvas.clientWidth  || nv.canvas.width),
    canvasHeight: r?.height ?? (nv.canvas.clientHeight || nv.canvas.height),
    mvpMatrix,
  };
}
