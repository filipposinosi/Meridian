// Minimal MRtrix `.tck` writer.
//
// The TCK format is documented at:
//   https://mrtrix.readthedocs.io/en/latest/getting_started/image_data.html#tracks-file-format
//
// Layout:
//   ASCII header terminated by "END\n"
//   binary payload (Float32 little-endian, x y z per point)
//   each streamline ends with [NaN, NaN, NaN]
//   the file ends with [Inf, Inf, Inf]

export function writeTckFile(
  pts: Float32Array,
  offsetPt0: Uint32Array,
): Blob {
  const numStreamlines = Math.max(0, offsetPt0.length - 1);
  const totalPts = offsetPt0[numStreamlines] ?? 0;
  // 3 floats per point + 3 NaN sentinel per streamline + 3 Inf terminator
  const numFloats = totalPts * 3 + numStreamlines * 3 + 3;
  const data = new Float32Array(numFloats);
  let w = 0;
  for (let s = 0; s < numStreamlines; s++) {
    const start = offsetPt0[s], end = offsetPt0[s + 1];
    for (let p = start; p < end; p++) {
      data[w++] = pts[p * 3];
      data[w++] = pts[p * 3 + 1];
      data[w++] = pts[p * 3 + 2];
    }
    data[w++] = NaN; data[w++] = NaN; data[w++] = NaN;
  }
  data[w++] = Infinity; data[w++] = Infinity; data[w++] = Infinity;

  // Header. `file: . OFFSET` points to where binary payload begins.
  // Build it twice: first to know its length, then with the real offset baked in.
  const baseHeader = (offset: number) =>
    `mrtrix tracks\n` +
    `datatype: Float32LE\n` +
    `count: ${numStreamlines}\n` +
    `total_count: ${numStreamlines}\n` +
    `file: . ${offset}\n` +
    `END\n`;
  let headerStr = baseHeader(0);
  // Iterate until the offset stabilises (header length depends on the offset digits).
  for (let i = 0; i < 4; i++) {
    const candidate = baseHeader(headerStr.length);
    if (candidate.length === headerStr.length) { headerStr = candidate; break; }
    headerStr = candidate;
  }
  const headerBytes = new TextEncoder().encode(headerStr);
  return new Blob([headerBytes, data.buffer], { type: 'application/octet-stream' });
}

export function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
