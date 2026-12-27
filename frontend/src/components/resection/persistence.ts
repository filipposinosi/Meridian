// frontend/src/components/resection/persistence.ts
import type { StrokeDelta } from './types';
import type { VolumeResectionModel } from './VolumeResectionModel';

// ── Types ────────────────────────────────────────────────────────────────────

export interface SerializedDelta {
  indices: string;                         // base64 Uint32Array
  originalValues: { dtype: string; data: string }; // dtype + base64
  maskBits: string;                        // base64 Uint8Array
}

export interface HistoryPayload {
  version: 1;
  name: string;
  volumePath: string;
  volumeDims: { nx: number; ny: number; nz: number };
  undoStack: SerializedDelta[];
  redoStack: SerializedDelta[];
  /**
   * Wand-erase provenance: every visible layer the deletion was applied to
   * (same voxels, same grid). Absent for legacy brush-only plans, where the
   * mask belongs to `volumePath` alone.
   */
  appliedPaths?: string[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function toBase64(buf: ArrayBufferView): string {
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function dtypeOf(buf: ArrayBufferView): string {
  if (buf instanceof Float32Array) return 'float32';
  if (buf instanceof Float64Array) return 'float64';
  if (buf instanceof Int16Array) return 'int16';
  if (buf instanceof Int32Array) return 'int32';
  if (buf instanceof Uint8Array) return 'uint8';
  if (buf instanceof Uint16Array) return 'uint16';
  if (buf instanceof Uint32Array) return 'uint32';
  return 'float32'; // fallback
}

function fromDtype(dtype: string, bytes: Uint8Array): ArrayBufferView {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  switch (dtype) {
    case 'float32': return new Float32Array(buf);
    case 'float64': return new Float64Array(buf);
    case 'int16':   return new Int16Array(buf);
    case 'int32':   return new Int32Array(buf);
    case 'uint8':   return new Uint8Array(buf);
    case 'uint16':  return new Uint16Array(buf);
    case 'uint32':  return new Uint32Array(buf);
    default:        return new Float32Array(buf);
  }
}

function serializeDelta(d: StrokeDelta): SerializedDelta {
  return {
    indices: toBase64(d.indices),
    originalValues: {
      dtype: dtypeOf(d.originalValues),
      data: toBase64(d.originalValues),
    },
    maskBits: toBase64(d.maskBits),
  };
}

function deserializeDelta(s: SerializedDelta): StrokeDelta {
  const idxBytes = fromBase64(s.indices);
  const origBytes = fromBase64(s.originalValues.data);
  const maskBytes = fromBase64(s.maskBits);
  return {
    indices: new Uint32Array(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength / 4),
    originalValues: fromDtype(s.originalValues.dtype, origBytes),
    maskBits: maskBytes,
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

export function serializeHistory(
  model: VolumeResectionModel,
  name: string,
  volumePath: string,
  extras?: { appliedPaths?: string[] },
): HistoryPayload {
  const { nx, ny, nz } = model.vol.dims;
  return {
    version: 1,
    name,
    volumePath,
    volumeDims: { nx, ny, nz },
    undoStack: model.undoStack.map(serializeDelta),
    redoStack: model.redoStack.map(serializeDelta),
    ...(extras?.appliedPaths && extras.appliedPaths.length > 0
      ? { appliedPaths: extras.appliedPaths }
      : {}),
  };
}

export function applyHistoryToModel(
  model: VolumeResectionModel,
  payload: HistoryPayload,
): void {
  const undo = payload.undoStack.map(deserializeDelta);
  const redo = payload.redoStack.map(deserializeDelta);
  model.loadHistory(undo, redo);
}

/** Wrap the binary mask Uint8Array in a Blob for multipart upload. */
export function maskToBlob(mask: Uint8Array): Blob {
  const buf = mask.buffer.slice(mask.byteOffset, mask.byteOffset + mask.byteLength) as ArrayBuffer;
  return new Blob([buf], { type: 'application/octet-stream' });
}
