import { describe, expect, it, vi } from 'vitest';
import { classifyVolume } from './glassPlan';
import { applyCompactParcellationLut, buildCompactLabelLut, remapLabelVoxels } from './parcellationLut';

describe('parcellationLut', () => {
  const APARC_IDS = [
    2, 4, 10, 17, 41,
    1018, 1019, 1020, 1022, 1024, 1025, 1033, 1034, 1035,
    2024, 2035,
  ];
  const rgbOf = (id: number): [number, number, number] =>
    id === 1024 ? [60, 20, 220] : [(id * 37) % 256, (id * 73) % 256, (id * 113) % 256];
  const nameOf = (id: number) => `label-${id}`;

  it('builds a non-negative (min=0) stride-2 isolated LUT for a single selected structure', () => {
    const res = buildCompactLabelLut({
      labels: APARC_IDS,
      selected: new Set([1024]),
      getRgb: rgbOf,
      formatName: nameOf,
    });

    // Must start at 0 (no negative padding entries that shift fragOrientShaderAtlas / intent_code=1002).
    expect(res.cmap.I[0]).toBe(0);
    expect(res.cmap.I).toEqual([0, 1, 2, 3]);
    expect(res.slotOf.get(1024)).toBe(2);
    expect(res.slotOf.size).toBe(1);
    expect(res.cmap.R).toEqual([0, 0, 60, 0]);
    expect(res.cmap.G).toEqual([0, 0, 20, 0]);
    expect(res.cmap.B).toEqual([0, 0, 220, 0]);
    expect(res.cmap.A).toEqual([0, 0, 255, 0]);
    // Preserves true colors for every original label ID (needed by 3D glass planning).
    expect(res.labelColors.get(1024)).toEqual([60, 20, 220]);
    expect(res.labelColors.get(1033)).toEqual(rgbOf(1033));
  });

  it('produces zero GL_LINEAR alpha bleed in IEEE-754 float32 across up to 120 visible labels', () => {
    const manyLabels = Array.from({ length: 120 }, (_, i) => 1000 + i);
    const selected = new Set(manyLabels.filter((_, i) => i % 2 === 0)); // 60 ON, 60 OFF
    const { cmap, slotOf } = buildCompactLabelLut({
      labels: manyLabels,
      selected,
      getRgb: rgbOf,
      formatName: nameOf,
    });

    const N = cmap.I.length;
    const mn = Math.fround(-0.5);
    const mx = Math.fround(cmap.I[N - 1] + 0.5);
    const sampleLinear = (voxel: number) => {
      const f = Math.fround(voxel);
      const tc = Math.fround(Math.fround(f - mn) / Math.fround(mx - mn));
      const texel = tc * N - 0.5;
      const lo = Math.max(0, Math.min(N - 1, Math.floor(texel)));
      const hi = Math.max(0, Math.min(N - 1, Math.ceil(texel)));
      const t = texel - Math.floor(texel);
      const r = cmap.R[lo] * (1 - t) + cmap.R[hi] * t;
      const g = cmap.G[lo] * (1 - t) + cmap.G[hi] * t;
      const b = cmap.B[lo] * (1 - t) + cmap.B[hi] * t;
      const a = cmap.A[lo] * (1 - t) + cmap.A[hi] * t;
      return { r, g, b, a };
    };

    // Slot 0 (all hidden labels & background) must sample strictly 0 alpha.
    expect(sampleLinear(0).a).toBe(0);
    for (const id of manyLabels) {
      if (!selected.has(id)) {
        expect(slotOf.has(id)).toBe(false);
        continue;
      }
      const code = slotOf.get(id)!;
      const s = sampleLinear(code);
      const [er, eg, eb] = rgbOf(id);
      expect(s.a).toBeGreaterThan(254);
      expect(Math.abs(s.r - er)).toBeLessThan(0.5);
      expect(Math.abs(s.g - eg)).toBeLessThan(0.5);
      expect(Math.abs(s.b - eb)).toBeLessThan(0.5);
    }
  });

  it('remaps only visible voxels and keeps original classification, slots, and colors when switching selections', () => {
    const orig = Int16Array.from([0, 2, 1018, 1024, 1033, 1034, 2035]);
    const vol: any = {
      img: new Int16Array(orig),
      colormapType: 2, // simulate prior threshold clobber
      setColormapLabel: vi.fn((cm: any) => {
        vol.colormapLabel = { min: cm.I[0], max: cm.I[cm.I.length - 1], lut: new Uint8ClampedArray(cm.R.length * 4), labels: cm.labels };
        for (let i = 0; i < cm.R.length; i++) {
          vol.colormapLabel.lut[i * 4] = cm.R[i];
          vol.colormapLabel.lut[i * 4 + 1] = cm.G[i];
          vol.colormapLabel.lut[i * 4 + 2] = cm.B[i];
          vol.colormapLabel.lut[i * 4 + 3] = cm.A[i];
        }
      }),
    };

    const res1 = applyCompactParcellationLut(vol, orig, {
      labels: APARC_IDS,
      selected: new Set([1024]),
      getRgb: rgbOf,
      formatName: nameOf,
    });
    expect(res1).not.toBeNull();
    // Preserves Int16Array class & original glass classification.
    expect(vol.img).toBeInstanceOf(Int16Array);
    expect(classifyVolume(vol)).toEqual({ kind: 'labels', labels: [2, 1018, 1024, 1033, 1034, 2035] });
    expect(vol.colormapType).toBe(0);
    // Only voxel 1024 (index 3) is non-zero -> slot 2; 1033 & 1034 map to 0.
    expect(Array.from(vol.img)).toEqual([0, 0, 0, 2, 0, 0, 0]);
    expect(vol.__meridianLabelSlot.get(1024)).toBe(2);
    expect(vol.__meridianLabelColors.get(1024)).toEqual([60, 20, 220]);

    // Switching to [1018, 1024] remaps cleanly from `orig` backup.
    applyCompactParcellationLut(vol, orig, {
      labels: APARC_IDS,
      selected: new Set([1018, 1024]),
      getRgb: rgbOf,
      formatName: nameOf,
    });
    expect(Array.from(vol.img)).toEqual([0, 0, 2, 4, 0, 0, 0]);
    expect(vol.__meridianLabelSlot.get(1018)).toBe(2);
    expect(vol.__meridianLabelSlot.get(1024)).toBe(4);
  });

  it('handles empty selection ("None") and high label count within Uint8Array bounds', () => {
    const empty = buildCompactLabelLut({
      labels: [10, 20],
      selected: new Set(),
      getRgb: rgbOf,
      formatName: nameOf,
    });
    expect(empty.cmap.I).toEqual([0, 1]);
    expect(empty.cmap.A).toEqual([0, 0]);
    expect(empty.slotOf.size).toBe(0);

    const uint8Labels = Array.from({ length: 180 }, (_, i) => i + 1);
    const u8Orig = Uint8Array.from(uint8Labels);
    const u8Dst = new Uint8Array(u8Orig.length);
    const fullU8 = buildCompactLabelLut({
      labels: uint8Labels,
      getRgb: rgbOf,
      formatName: nameOf,
      maxSlotValue: 255,
    });
    remapLabelVoxels(u8Orig, u8Dst, fullU8.slotOf);
    expect(fullU8.cmap.I[0]).toBe(0);
    expect(Math.max(...fullU8.cmap.I)).toBeLessThanOrEqual(255);
    expect(fullU8.slotOf.get(1)).toBe(2);
    expect(u8Dst[0]).toBe(2);
    expect(u8Dst[179]).toBe(181);
  });
});
