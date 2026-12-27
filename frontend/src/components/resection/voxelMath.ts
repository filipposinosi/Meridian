import type { RayPick, Vec3, VolumeRef } from './types';

export const clamp = (v: number, lo: number, hi: number) =>
  v < lo ? lo : v > hi ? hi : v;

export const flatIndex = (i: number, j: number, k: number, nx: number, ny: number) =>
  k * nx * ny + j * nx + i;

/** Get the value of `liveImg` at flat index `idx`, regardless of typed-array kind. */
export function readVoxel(buf: ArrayBufferView, idx: number): number {
  const a = buf as unknown as { [k: number]: number };
  return a[idx];
}

export function writeVoxel(buf: ArrayBufferView, idx: number, value: number): void {
  const a = buf as unknown as { [k: number]: number };
  a[idx] = value;
}

/** Allocate a typed array of the same kind as `template` with `n` slots. */
export function allocLike(template: ArrayBufferView, n: number): ArrayBufferView {
  const Ctor = (template as any).constructor as new (n: number) => ArrayBufferView;
  return new Ctor(n);
}

/**
 * Enumerate voxels whose centre falls inside a sphere of radius `radiusMm`
 * about `centreMm`. The callback receives the integer voxel coordinates
 * and the normalised distance from the centre (0 at the centre, 1 at the
 * boundary). The distance lets callers implement feathered / anti-aliased
 * brush edges without recomputing the geometry.
 */
export function forEachVoxelInSphere(
  vol: VolumeRef,
  centreMm: Vec3,
  radiusMm: number,
  visit: (i: number, j: number, k: number, distRatio: number) => void,
): void {
  const { dims, pixDimsMm } = vol;
  const centreFrac = vol.mm2frac(centreMm);
  const cI = centreFrac[0] * (dims.nx - 1);
  const cJ = centreFrac[1] * (dims.ny - 1);
  const cK = centreFrac[2] * (dims.nz - 1);

  const rI = radiusMm / Math.max(pixDimsMm[0], 1e-6);
  const rJ = radiusMm / Math.max(pixDimsMm[1], 1e-6);
  const rK = radiusMm / Math.max(pixDimsMm[2], 1e-6);

  const i0 = Math.max(0, Math.floor(cI - rI));
  const i1 = Math.min(dims.nx - 1, Math.ceil(cI + rI));
  const j0 = Math.max(0, Math.floor(cJ - rJ));
  const j1 = Math.min(dims.ny - 1, Math.ceil(cJ + rJ));
  const k0 = Math.max(0, Math.floor(cK - rK));
  const k1 = Math.min(dims.nz - 1, Math.ceil(cK + rK));

  const r2 = radiusMm * radiusMm;

  for (let k = k0; k <= k1; k++) {
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const frac: Vec3 = [
          dims.nx > 1 ? i / (dims.nx - 1) : 0,
          dims.ny > 1 ? j / (dims.ny - 1) : 0,
          dims.nz > 1 ? k / (dims.nz - 1) : 0,
        ];
        const mm = vol.frac2mm(frac);
        const dx = mm[0] - centreMm[0];
        const dy = mm[1] - centreMm[1];
        const dz = mm[2] - centreMm[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= r2) visit(i, j, k, Math.sqrt(d2) / Math.max(radiusMm, 1e-6));
      }
    }
  }
}

/**
 * Enumerate voxels inside a disk: a slab `thicknessMm` thick perpendicular
 * to the unit vector `axisMm`, with lateral radius `radiusMm`, centred at
 * `centreMm`. Useful as a "scrape" or "curette" brush — moving it
 * laterally carves the surface without drilling deep on its own; holding it
 * still and re-stamping is what drills.
 *
 * Implementation reuses `forEachVoxelInSphere` with the enclosing sphere as
 * a bounding box, then rejects voxels outside the disk slab. Wasteful when
 * the disk is much thinner than its radius (typical) but stays correct and
 * keeps the geometry math in one place.
 */
export function forEachVoxelInDisk(
  vol: VolumeRef,
  centreMm: Vec3,
  axisMm: Vec3,
  radiusMm: number,
  thicknessMm: number,
  visit: (i: number, j: number, k: number, distRatio: number) => void,
): void {
  const axLen = Math.hypot(axisMm[0], axisMm[1], axisMm[2]);
  if (axLen < 1e-9 || thicknessMm <= 0 || radiusMm <= 0) return;
  const ax = axisMm[0] / axLen;
  const ay = axisMm[1] / axLen;
  const az = axisMm[2] / axLen;

  const halfT = thicknessMm * 0.5;
  const r2 = radiusMm * radiusMm;
  const enclosingRadius = Math.hypot(radiusMm, halfT);

  const { dims } = vol;
  forEachVoxelInSphere(vol, centreMm, enclosingRadius, (i, j, k) => {
    // Recompute mm position once (forEachVoxelInSphere doesn't expose it).
    const frac: Vec3 = [
      dims.nx > 1 ? i / (dims.nx - 1) : 0,
      dims.ny > 1 ? j / (dims.ny - 1) : 0,
      dims.nz > 1 ? k / (dims.nz - 1) : 0,
    ];
    const mm = vol.frac2mm(frac);
    const dx = mm[0] - centreMm[0];
    const dy = mm[1] - centreMm[1];
    const dz = mm[2] - centreMm[2];
    const tAxis = dx * ax + dy * ay + dz * az;
    if (Math.abs(tAxis) > halfT) return;
    const px = dx - tAxis * ax;
    const py = dy - tAxis * ay;
    const pz = dz - tAxis * az;
    const perp2 = px * px + py * py + pz * pz;
    if (perp2 > r2) return;
    // Feathering ratio: max of axial and radial normalised distances so the
    // disk has soft edges along *both* its rim and its flat faces.
    const axRatio = halfT > 0 ? Math.abs(tAxis) / halfT : 0;
    const radRatio = Math.sqrt(perp2) / radiusMm;
    visit(i, j, k, Math.max(axRatio, radRatio));
  });
}

/**
 * Enumerate voxels inside a "lens" (lemon-shaped) brush. Combines:
 *   - a solid HEMISPHERE of radius `radiusMm` on the camera-facing side
 *     (`tAxis < 0`) — back-fills any previously-uncarved shoulders so
 *     repeated stamps don't leave radial stripe artefacts.
 *   - a Gaussian DISC extending into tissue (`tAxis ≥ 0`) with peak depth
 *     `peakDepthMm` at the centre, smoothly tapering to 0 at the rim.
 *
 *      depth(r) = peakDepth · exp(−GAUSSIAN_K · (r/radius)²)
 *
 * The hemisphere and Gaussian disc meet at the surface plane (`tAxis = 0`)
 * sharing the full lateral radius — so the carved region is widest at the
 * surface and tapers both directions. As the brush moves laterally, the
 * deeper centre of one stamp overlaps the shallower shoulder of the next,
 * leaving no detritus between bites.
 *
 * `distRatio` (the feather coordinate):
 *   - In the hemisphere: distance from centre / radius (so the spherical
 *     boundary itself is the feather edge).
 *   - In the Gaussian disc: max(rNorm, axial-fraction-of-localDepth) — both
 *     the lateral rim AND the curving bottom feather.
 */
const GAUSSIAN_K = 2.5; // larger = pointier centre, smaller = flatter top

export function forEachVoxelInBowl(
  vol: VolumeRef,
  centreMm: Vec3,
  axisMm: Vec3,
  radiusMm: number,
  peakDepthMm: number,
  visit: (i: number, j: number, k: number, distRatio: number) => void,
): void {
  const axLen = Math.hypot(axisMm[0], axisMm[1], axisMm[2]);
  if (axLen < 1e-9 || radiusMm <= 0 || peakDepthMm <= 0) return;
  const ax = axisMm[0] / axLen;
  const ay = axisMm[1] / axLen;
  const az = axisMm[2] / axLen;

  const r2 = radiusMm * radiusMm;
  const halfVox = 0.5 * Math.min(vol.pixDimsMm[0], vol.pixDimsMm[1], vol.pixDimsMm[2]);
  // Enclosing sphere must contain both the hemisphere (radius back from
  // centre) and the Gaussian disc (peakDepth forward), so its radius is the
  // larger of the two, plus a half-voxel tolerance.
  const enclosing = Math.max(radiusMm, peakDepthMm) + halfVox;

  const { dims } = vol;
  forEachVoxelInSphere(vol, centreMm, enclosing, (i, j, k) => {
    const frac: Vec3 = [
      dims.nx > 1 ? i / (dims.nx - 1) : 0,
      dims.ny > 1 ? j / (dims.ny - 1) : 0,
      dims.nz > 1 ? k / (dims.nz - 1) : 0,
    ];
    const mm = vol.frac2mm(frac);
    const dx = mm[0] - centreMm[0];
    const dy = mm[1] - centreMm[1];
    const dz = mm[2] - centreMm[2];
    const tAxis = dx * ax + dy * ay + dz * az;
    const px = dx - tAxis * ax;
    const py = dy - tAxis * ay;
    const pz = dz - tAxis * az;
    const perp2 = px * px + py * py + pz * pz;

    if (tAxis < 0) {
      // Hemisphere on the camera side. Voxel inside if distance from
      // centre ≤ radius. Mostly above the surface for the first stamp;
      // back-fills uncarved shoulders for subsequent stamps in a hole.
      const d2 = tAxis * tAxis + perp2;
      if (d2 > r2 + halfVox * halfVox) return;
      visit(i, j, k, Math.sqrt(d2) / radiusMm);
    } else {
      // Gaussian disc into the tissue.
      if (perp2 > r2) return;
      const rNorm = Math.sqrt(perp2) / radiusMm;
      const localDepth = peakDepthMm * Math.exp(-GAUSSIAN_K * rNorm * rNorm);
      if (tAxis > localDepth + halfVox) return;
      const axNorm = localDepth > 0 ? tAxis / localDepth : 0;
      visit(i, j, k, Math.max(rNorm, axNorm));
    }
  });
}

/**
 * Cast a ray through the volume and return the first voxel whose value (in
 * `liveImg`) meets `tissueThreshold`. Returns null if the ray misses tissue
 * or exits the volume.
 *
 * Step size is half the smallest voxel dimension — small enough not to skip
 * a voxel, large enough to stay real-time on typical 256^3 anatomicals.
 */
export function firstHitAlongRay(
  vol: VolumeRef,
  originMm: Vec3,
  directionMm: Vec3,
  tissueThreshold: number,
  maxLengthMm: number | null,
): RayPick | null {
  const { dims, pixDimsMm } = vol;
  const dirLen = Math.hypot(directionMm[0], directionMm[1], directionMm[2]);
  if (dirLen < 1e-9) return null;
  const dir: Vec3 = [directionMm[0] / dirLen, directionMm[1] / dirLen, directionMm[2] / dirLen];

  const step = Math.max(0.25, 0.5 * Math.min(pixDimsMm[0], pixDimsMm[1], pixDimsMm[2]));
  const diag = Math.hypot(
    dims.nx * pixDimsMm[0],
    dims.ny * pixDimsMm[1],
    dims.nz * pixDimsMm[2],
  );
  // Generous default: the unprojected near plane can still sit a few volume-
  // diagonals away from the volume in some NiiVue layouts. Capping too tight
  // is the difference between a click that carves and a silent miss.
  const tMax = maxLengthMm ?? diag * 4;

  for (let t = 0; t <= tMax; t += step) {
    const mm: Vec3 = [
      originMm[0] + dir[0] * t,
      originMm[1] + dir[1] * t,
      originMm[2] + dir[2] * t,
    ];
    const frac = vol.mm2frac(mm);
    if (frac[0] < 0 || frac[0] > 1 || frac[1] < 0 || frac[1] > 1 || frac[2] < 0 || frac[2] > 1) {
      continue; // ray hasn't entered volume yet (or has exited the near side)
    }
    const i = clamp(Math.round(frac[0] * (dims.nx - 1)), 0, dims.nx - 1);
    const j = clamp(Math.round(frac[1] * (dims.ny - 1)), 0, dims.ny - 1);
    const k = clamp(Math.round(frac[2] * (dims.nz - 1)), 0, dims.nz - 1);
    // CRITICAL: liveImg is in native NIfTI on-disk order, but (i, j, k) here
    // are RAS-ordered (because they came from mm2frac). Read through the
    // permutation map or the ray will sample the wrong voxel and the user
    // will appear to never drill deeper than the first surface they hit.
    const rasIdx = flatIndex(i, j, k, dims.nx, dims.ny);
    const natIdx = vol.rasToNativeIndex[rasIdx];
    const v = readVoxel(vol.liveImg, natIdx);
    // Strict `>` so threshold=0 means "any non-background voxel". Carved
    // voxels sit far below cal_min, so subsequent rays naturally skip past
    // them and bite into deeper tissue.
    if (v > tissueThreshold) {
      return { voxel: [i, j, k], mm, dirMm: dir };
    }
  }
  return null;
}

/**
 * Unproject a CSS-pixel point on the 3D pane into a world-space ray.
 *
 * NiiVue builds its 3D projection with gl-matrix's `perspectiveZO`, which
 * maps clip-space Z to **[0, 1]** (Vulkan/D3D convention), NOT the
 * OpenGL-default [-1, 1]. So the near plane is at NDC z=0 and the far plane
 * at NDC z=1. Unprojecting at z=-1/+1 would put the ray origin behind the
 * camera by roughly the `far` distance — the march then runs out of steps
 * before it ever reaches the volume.
 *
 * Origin = unprojected near, direction = far - near (already in mm).
 */
export function unprojectMouseToRay(
  mvp: Float32Array | Float64Array,
  pane: { left: number; top: number; width: number; height: number },
  cssX: number,
  cssY: number,
): { originMm: Vec3; directionMm: Vec3 } | null {
  const ndcX = ((cssX - pane.left) / pane.width) * 2 - 1;
  const ndcY = 1 - ((cssY - pane.top) / pane.height) * 2;

  const inv = invert4x4(mvp);
  if (!inv) return null;

  const near = mulMatVec(inv, ndcX, ndcY, 0, 1);
  const far = mulMatVec(inv, ndcX, ndcY, 1, 1);
  if (!near || !far) return null;

  return {
    originMm: [near[0], near[1], near[2]],
    directionMm: [far[0] - near[0], far[1] - near[1], far[2] - near[2]],
  };
}

function mulMatVec(
  m: number[],
  x: number, y: number, z: number, w: number,
): Vec3 | null {
  const rx = m[0] * x + m[4] * y + m[8] * z + m[12] * w;
  const ry = m[1] * x + m[5] * y + m[9] * z + m[13] * w;
  const rz = m[2] * x + m[6] * y + m[10] * z + m[14] * w;
  const rw = m[3] * x + m[7] * y + m[11] * z + m[15] * w;
  if (Math.abs(rw) < 1e-12) return null;
  return [rx / rw, ry / rw, rz / rw];
}

// Standard 4x4 inverse (column-major storage as in OpenGL / NiiVue MVPs).
function invert4x4(m: Float32Array | Float64Array): number[] | null {
  const a = Array.from(m);
  const inv = new Array(16);
  inv[0]  =  a[5]*a[10]*a[15] - a[5]*a[11]*a[14] - a[9]*a[6]*a[15] + a[9]*a[7]*a[14] + a[13]*a[6]*a[11] - a[13]*a[7]*a[10];
  inv[4]  = -a[4]*a[10]*a[15] + a[4]*a[11]*a[14] + a[8]*a[6]*a[15] - a[8]*a[7]*a[14] - a[12]*a[6]*a[11] + a[12]*a[7]*a[10];
  inv[8]  =  a[4]*a[9]*a[15]  - a[4]*a[11]*a[13] - a[8]*a[5]*a[15] + a[8]*a[7]*a[13] + a[12]*a[5]*a[11] - a[12]*a[7]*a[9];
  inv[12] = -a[4]*a[9]*a[14]  + a[4]*a[10]*a[13] + a[8]*a[5]*a[14] - a[8]*a[6]*a[13] - a[12]*a[5]*a[10] + a[12]*a[6]*a[9];
  inv[1]  = -a[1]*a[10]*a[15] + a[1]*a[11]*a[14] + a[9]*a[2]*a[15] - a[9]*a[3]*a[14] - a[13]*a[2]*a[11] + a[13]*a[3]*a[10];
  inv[5]  =  a[0]*a[10]*a[15] - a[0]*a[11]*a[14] - a[8]*a[2]*a[15] + a[8]*a[3]*a[14] + a[12]*a[2]*a[11] - a[12]*a[3]*a[10];
  inv[9]  = -a[0]*a[9]*a[15]  + a[0]*a[11]*a[13] + a[8]*a[1]*a[15] - a[8]*a[3]*a[13] - a[12]*a[1]*a[11] + a[12]*a[3]*a[9];
  inv[13] =  a[0]*a[9]*a[14]  - a[0]*a[10]*a[13] - a[8]*a[1]*a[14] + a[8]*a[2]*a[13] + a[12]*a[1]*a[10] - a[12]*a[2]*a[9];
  inv[2]  =  a[1]*a[6]*a[15]  - a[1]*a[7]*a[14]  - a[5]*a[2]*a[15] + a[5]*a[3]*a[14] + a[13]*a[2]*a[7]  - a[13]*a[3]*a[6];
  inv[6]  = -a[0]*a[6]*a[15]  + a[0]*a[7]*a[14]  + a[4]*a[2]*a[15] - a[4]*a[3]*a[14] - a[12]*a[2]*a[7]  + a[12]*a[3]*a[6];
  inv[10] =  a[0]*a[5]*a[15]  - a[0]*a[7]*a[13]  - a[4]*a[1]*a[15] + a[4]*a[3]*a[13] + a[12]*a[1]*a[7]  - a[12]*a[3]*a[5];
  inv[14] = -a[0]*a[5]*a[14]  + a[0]*a[6]*a[13]  + a[4]*a[1]*a[14] - a[4]*a[2]*a[13] - a[12]*a[1]*a[6]  + a[12]*a[2]*a[5];
  inv[3]  = -a[1]*a[6]*a[11]  + a[1]*a[7]*a[10]  + a[5]*a[2]*a[11] - a[5]*a[3]*a[10] - a[9]*a[2]*a[7]   + a[9]*a[3]*a[6];
  inv[7]  =  a[0]*a[6]*a[11]  - a[0]*a[7]*a[10]  - a[4]*a[2]*a[11] + a[4]*a[3]*a[10] + a[8]*a[2]*a[7]   - a[8]*a[3]*a[6];
  inv[11] = -a[0]*a[5]*a[11]  + a[0]*a[7]*a[9]   + a[4]*a[1]*a[11] - a[4]*a[3]*a[9]  - a[8]*a[1]*a[7]   + a[8]*a[3]*a[5];
  inv[15] =  a[0]*a[5]*a[10]  - a[0]*a[6]*a[9]   - a[4]*a[1]*a[10] + a[4]*a[2]*a[9]  + a[8]*a[1]*a[6]   - a[8]*a[2]*a[5];

  let det = a[0]*inv[0] + a[1]*inv[4] + a[2]*inv[8] + a[3]*inv[12];
  if (Math.abs(det) < 1e-12) return null;
  det = 1 / det;
  for (let i = 0; i < 16; i++) inv[i] *= det;
  return inv;
}
