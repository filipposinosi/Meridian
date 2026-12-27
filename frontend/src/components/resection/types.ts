// Public types for the resection subsystem.
//
// Coordinate conventions used throughout:
//   - "mm"   : world / scanner space in millimetres (right-handed RAS)
//   - "vox"  : integer voxel index (i, j, k) into the volume's dim array
//   - "frac" : NiiVue fractional voxel space, each axis in [0, 1]
//   - "ndc"  : OpenGL normalised device coordinates, each axis in [-1, 1]
//   - "css"  : CSS pixels relative to the canvas top-left

export type Vec3 = [number, number, number];

export interface VolumeDims {
  /** Voxel counts along i, j, k (== NIfTI dim[1..3]). */
  nx: number;
  ny: number;
  nz: number;
}

/** Anything we read off a NiiVue NVImage. Kept narrow so the adapter is mockable. */
export interface VolumeRef {
  id: string;
  /**
   * Dimensions in RAS order — same as NiiVue's drawing bitmap and the order
   * returned by `convertMM2Frac`. Our mask is sized to these dims.
   */
  dims: VolumeDims;
  /** Voxel spacing (mm) along the RAS axes. */
  pixDimsMm: Vec3;
  /** Reference to the original voxel buffer (read-only from our perspective). */
  originalImg: ArrayBufferView;
  /** Working buffer that NiiVue actually renders. We mutate this to "carve". */
  liveImg: ArrayBufferView;
  /** Sentinel value written into liveImg where a voxel is resected. */
  backgroundValue: number;
  /**
   * Map a flat RAS-ordered voxel index (the index used by mask & drawBitmap)
   * to the corresponding flat index in `liveImg` / `originalImg`, which are
   * stored in the NIfTI on-disk (native) order. Identity when native == RAS.
   */
  rasToNativeIndex: Uint32Array;
  /** Convert mm (RAS) -> fractional voxel in [0,1]^3 (RAS). */
  mm2frac: (mm: Vec3) => Vec3;
  /** Convert fractional voxel (RAS) -> mm. */
  frac2mm: (frac: Vec3) => Vec3;
}

export type ResectionMode = 'displayOnly' | 'derivedVolume';

export interface BrushSettings {
  /** Lateral brush radius in mm (perpendicular to the view ray). */
  radiusMm: number;
  /**
   * Drilling force as a percentage 0..100. Acts as a *rate*, not a per-tick
   * depth: at force F the brush burrows roughly `F * MAX_DRILL_RATE / 100`
   * mm per second along the view ray (see `MAX_DRILL_RATE_MM_PER_S` in the
   * controller). Time-based so the feel doesn't change with frame rate.
   */
  forcePct: number;
  /**
   * Intensity threshold for first-hit detection (any voxel strictly greater
   * counts as tissue). Kept internal; 0 = "any non-background voxel" which
   * is the right default for both integer and float MR.
   */
  tissueThreshold: number;
  /** Optional cap on ray-march length in mm; null = full volume diagonal. */
  maxRayLengthMm: number | null;
}

export interface StrokeDelta {
  /** Flat voxel indices changed by this stroke (k*ny*nx + j*nx + i). */
  indices: Uint32Array;
  /** Original liveImg values at those indices, in the volume's native dtype. */
  originalValues: ArrayBufferView;
  /** Mask bits set by this stroke (parallel to indices, 1 = newly resected). */
  maskBits: Uint8Array;
}

export interface RayPick {
  /** Voxel index where the brush should be centred. */
  voxel: Vec3;
  /** Same point in mm. */
  mm: Vec3;
  /** Unit ray direction in mm (used to extend the carve along the ray). */
  dirMm: Vec3;
}
