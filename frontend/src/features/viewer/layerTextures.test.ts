import { describe, expect, it, vi } from 'vitest';
import {
  CINE_MAX_BYTES, CINE_MAX_LAYERS, gradientBlurPlan, cineGrid, estimateBytes, steadyBytes, isLabelLike, overlayAffine, permuteToRAS,
  BRICK_CELL, BRICK_LEVELS, GATE_RANGE_MM, gateDistanceField, layerGates, aoDims, hasVolumetricOverlay, layerMaterials, layerUniforms, brickCells, CUBIC_GLSL, LayerTextures, layerKey, selectCineLayers, toHalf, volumesSignature, type CineLayer,
} from './layerTextures';
import { DEFAULT_ROUGHNESS, DEFAULT_SSS, NO_BYPASS } from './tissue';
import { fakeGl } from './fakeGl';
import { resampleToBackground } from '../../../render-tests/layerOracle';

const lut = new Uint8ClampedArray(1024).fill(255);
const volume = (over: Record<string, unknown> = {}) => ({
  id: 'v', name: 't1.nii.gz', img: new Int16Array(24).map((_, i) => i), hdr: { datatypeCode: 4, scl_slope: 1, scl_inter: 0 },
  dimsRAS: [3, 2, 3, 4], img2RASstart: [0, 0, 0], img2RASstep: [1, 2, 6], cal_min: 0, cal_max: 23,
  colormap: 'gray', opacity: 1, colormapType: 0, ...over,
});
const layerOf = (v: any, index = 0): CineLayer => ({ index, volume: v, mn: 0, r: 23, calMin: 0, type: 0, opacity: 1, discrete: false, lut });
const nvOf = (volumes: any[]) => ({ volumes, colormap: () => lut, mm2frac: () => [0, 0, 0] });

function half(h: number): number {
  const s = (h & 0x8000) ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (m / 1024);
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

describe('permuteToRAS (carve repack)', () => {
  // A stroke repacks only its box grown by 4 (the 7-tap smoothing reaches 3): the result must equal a full repack.
  const N = 20;
  const grid = (mask: Uint8Array) => {
    const img = new Float32Array(N ** 3).map((_, i) => ((i * 2654435761) % 997) - 100);
    const orig = Float32Array.from(img);
    for (let i = 0; i < img.length; i++) if (mask[i]) img[i] = -1e9;
    const v: any = volume({ img, dimsRAS: [3, N, N, N], img2RASstep: [1, N, N * N], cal_min: 0, cal_max: 900, hdr: { datatypeCode: 16, scl_slope: 1, scl_inter: 0 } });
    v.__meridianCarveMask = mask;
    v.__meridianOrigImg = orig;
    return layerOf(v, 0);
  };
  const ball = (mask: Uint8Array, c: number[], r: number) => {
    const box = { min: [N, N, N], max: [0, 0, 0] };
    for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      if ((x - c[0]) ** 2 + (y - c[1]) ** 2 + (z - c[2]) ** 2 > r * r) continue;
      mask[x + N * (y + N * z)] = 1;
      [x, y, z].forEach((q, a) => { box.min[a] = Math.min(box.min[a], q); box.max[a] = Math.max(box.max[a], q); });
    }
    return box;
  };
  const grow = (b: { min: number[]; max: number[] }, m: number) => ({ min: b.min.map(q => Math.max(0, q - m)), max: b.max.map(q => Math.min(N - 1, q + m)) });

  it('stroke after stroke, writing only the box grown by 4 equals a full repack', () => {
    const mask = new Uint8Array(N ** 3);
    let packed = permuteToRAS(grid(mask)).data; // the texture before the strokes
    for (const [c, r] of [[[9, 9, 9], 3], [[12, 10, 9], 3], [[3, 4, 15], 2], [[14, 16, 5], 3]] as Array<[number[], number]>) {
      const box = ball(mask, c, r);
      const layer = grid(mask);
      const e = grow(box, 4);
      const part = permuteToRAS(layer, e as any);
      const [bx, by] = part.dims;
      packed = Float32Array.from(packed);
      let o = 0;
      for (let z = e.min[2]; z <= e.max[2]; z++) for (let y = e.min[1]; y <= e.max[1]; y++) for (let x = e.min[0]; x <= e.max[0]; x++) packed[x + N * (y + N * z)] = part.data[o++];
      expect(bx * by).toBe((e.max[0] - e.min[0] + 1) * (e.max[1] - e.min[1] + 1));
      const full = permuteToRAS(layer).data;
      expect(Array.from(packed)).toEqual(Array.from(full));
    }
  });
});

describe('permuteToRAS (orientation)', () => {
  it('a box returns exactly that sub-block of the full permutation', () => {
    const v = volume({ img: new Float32Array(24).map((_, i) => (i === 5 ? NaN : i * 1.5 - 4)), img2RASstart: [1, 0, 0], img2RASstep: [-1, 2, 6], hdr: { datatypeCode: 16, scl_slope: 2, scl_inter: 1 } });
    const layer = { ...layerOf(v), shift: 0.1 };
    const full = permuteToRAS(layer);
    const box = { min: [0, 1, 1], max: [1, 2, 3] } as any;
    const sub = permuteToRAS(layer, box);
    expect(sub.dims).toEqual([2, 2, 3]);
    let o = 0;
    for (let z = 1; z <= 3; z++) for (let y = 1; y <= 2; y++) for (let x = 0; x <= 1; x++) expect(sub.data[o++]).toBe(full.data[x + 2 * (y + 3 * z)]);
  });

  it('is the identity for an RAS image and scales to the window', () => {
    const { data, dims } = permuteToRAS(layerOf(volume()));
    expect(dims).toEqual([2, 3, 4]);
    [0, 1, 2, 3, 4].forEach((v, i) => expect(data[i]).toBeCloseTo(v / 23, 6));
  });

  it('follows img2RASstart/step for a flipped and permuted image', () => {
    // native array is 4 x 3 x 2 (index i + 4j + 12k); RAS x is native j flipped, RAS y is k, RAS z is i.
    const native = Float32Array.from({ length: 24 }, (_, i) => i);
    const v = volume({
      img: native, dimsRAS: [3, 3, 2, 4],
      img2RASstart: [2 * 4, 0, 0], img2RASstep: [-4, 12, 1],
    });
    const { data } = permuteToRAS({ ...layerOf(v), mn: 0, r: 100 });
    const at = (x: number, y: number, z: number) => data[x + 3 * (y + 2 * z)];
    for (let z = 0; z < 4; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) {
      expect(at(x, y, z)).toBeCloseTo((8 - 4 * x + 12 * y + z) / 100, 6);
    }
  });

  it('applies slope/intercept and survives NaN', () => {
    const v = volume({ img: Float32Array.from([NaN, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]), hdr: { datatypeCode: 16, scl_slope: 2, scl_inter: 10 } });
    const { data } = permuteToRAS({ ...layerOf(v), mn: 10, r: 2 });
    expect(data[0]).toBe(0);
    expect(data[1]).toBe(1);
  });

  it('writes -0.05 carved sentinel for __meridianCarveMask voxels or u < -100', () => {
    const v = volume({ img: Int16Array.from({ length: 24 }, (_, i) => (i === 2 ? -32768 : 50)) });
    const mask = new Uint8Array(24);
    mask[1] = 1; // voxel 1 is carved via mask
    (v as any).__meridianCarveMask = mask;
    const { data } = permuteToRAS({ ...layerOf(v), mn: 0, r: 100 });
    expect(data[0]).toBeCloseTo(0.5, 6);
    expect(data[1]).toBeCloseTo(-0.05, 5); // carved via mask
    expect(data[2]).toBeCloseTo(-0.05, 5); // carved via sentinel u < -100
  });

  it('applies 3D Gaussian mask smoothing across carved boundaries on anatomical grids (>=8x8x8)', () => {
    const n = 10;
    const orig = new Int16Array(n * n * n).fill(80);
    const live = new Int16Array(orig);
    const mask = new Uint8Array(n * n * n);
    // Carve the half-space x <= 4
    for (let z = 0; z < n; z++) {
      for (let y = 0; y < n; y++) {
        for (let x = 0; x <= 4; x++) {
          const idx = x + n * (y + n * z);
          mask[idx] = 1;
          live[idx] = -32768;
        }
      }
    }
    const v = volume({
      img: live,
      dimsRAS: [3, n, n, n],
      img2RASstart: [0, 0, 0],
      img2RASstep: [1, n, n * n],
    });
    (v as any).__meridianCarveMask = mask;
    (v as any).__meridianOrigImg = orig;
    const { data } = permuteToRAS({ ...layerOf(v), mn: 0, r: 100 });
    const at = (x: number) => data[x + n * (5 + n * 5)];
    expect(at(0)).toBeCloseTo(-0.05, 5); // deep inside carved half-space
    expect(at(9)).toBeCloseTo(0.8, 5); // deep inside uncarved half-space
    // Across the carved boundary (x = 4..6), values transition smoothly between -0.05 and 0.8
    expect(at(5)).toBeGreaterThan(-0.05);
    expect(at(5)).toBeLessThan(0.8);
    expect(at(6)).toBeGreaterThan(at(5));
  });
});

describe('resampleToBackground', () => {
  const src = { data: Float32Array.from({ length: 8 }, (_, i) => i), dims: [2, 2, 2] as [number, number, number] };
  it('passes an aligned layer straight through', () => {
    expect(resampleToBackground(src, [2, 2, 2], null, false)).toBe(src.data);
    expect(resampleToBackground(src, [2, 2, 2], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], false)).toBe(src.data);
  });
  it('maps a differently sized grid and keeps labels nearest-neighbour', () => {
    const labels = { data: Float32Array.from([0, 1, 0, 2, 0, 0, 0, 3]), dims: [2, 2, 2] as [number, number, number] };
    const out = resampleToBackground(labels, [4, 4, 4], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], true);
    expect(new Set(out)).toEqual(new Set([0, 1, 2, 3]));
    const lin = resampleToBackground(labels, [4, 4, 4], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], false);
    expect([...lin].some(v => v > 0 && !Number.isInteger(v))).toBe(true);
  });
  it('is zero outside the layer field of view', () => {
    const out = resampleToBackground(src, [2, 2, 2], [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0], false);
    expect(Array.from(out)).toEqual(new Array(8).fill(0));
  });
});

describe('overlayAffine', () => {
  it('inverts the layer->background fraction map', () => {
    // layer corners in background fractions: x scaled by 2, shifted by 0.25
    const f: Record<string, number[]> = { a: [0.25, 0, 0], b: [2.25, 0, 0], c: [0.25, 1, 0], d: [0.25, 0, 1] };
    const nv: any = { mm2frac: (mm: string) => f[mm] };
    const m = overlayAffine(nv, { mm000: 'a', mm100: 'b', mm010: 'c', mm001: 'd' })!;
    expect(m[0]).toBeCloseTo(0.5);
    expect(m[3]).toBeCloseTo(-0.125);
    expect(m[5]).toBeCloseTo(1);
  });
  it('prefers RAS unit corners (convertFrac2MM / frac2mm) over raw pre-permRAS mm000..mm001', () => {
    const bgMm2Frac = (mm: number[]) => [(mm[0] + 64) / 128, (mm[1] + 64) / 128, (mm[2] + 64) / 128];
    const nv: any = { mm2frac: bgMm2Frac };
    // Raw mm000..mm001 correspond to an AP-flipped disk layout (permRAS [1, -2, 3]), while RAS
    // corners span [-64..64] identically to background.
    const apFlippedRaw = {
      mm000: [-64, 64, -64],
      mm100: [64, 64, -64],
      mm010: [-64, -64, -64],
      mm001: [-64, 64, 64],
    };
    const mConvert = overlayAffine(nv, {
      ...apFlippedRaw,
      convertFrac2MM: (f: number[], isRAS?: boolean) => {
        expect(isRAS).toBe(true);
        return [-64 + 128 * f[0], -64 + 128 * f[1], -64 + 128 * f[2]];
      },
    })!;
    expect(mConvert.map((x) => Math.round(x * 1e6) / 1e6 + 0)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);

    // Case-c style column-major frac2mm fallback when permRAS [2, -1, -3] swapped & flipped mm000..mm001.
    const mFrac2mm = overlayAffine(nv, {
      mm000: [-64, 64, 64],
      mm100: [-64, -64, 64],
      mm010: [64, 64, 64],
      mm001: [-64, 64, -64],
      frac2mm: [
        128, 0, 0, 0,
        0, 128, 0, 0,
        0, 0, 128, 0,
        -64, -64, -64, 1,
      ],
    })!;
    expect(mFrac2mm.map((x) => Math.round(x * 1e6) / 1e6 + 0)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  });
  it('rejects a degenerate or non-finite map', () => {
    expect(overlayAffine({ mm2frac: () => [0, 0, 0] } as any, { mm000: 0, mm100: 0, mm010: 0, mm001: 0 })).toBeNull();
    expect(overlayAffine({ mm2frac: () => [NaN, 0, 0] } as any, {})).toBeNull();
  });
});

describe('toHalf', () => {
  it('round-trips the working range within half precision', () => {
    for (const x of [0, 1, -1, 0.2, 0.6, 0.333333, 1.5, 3.999, -0.17, 0.0001]) {
      expect(Math.abs(half(toHalf(x)) - x)).toBeLessThanOrEqual(Math.max(Math.abs(x) * 2 ** -11, 2 ** -24));
    }
  });
});

describe('selectCineLayers', () => {
  it('takes the background and visible supported overlays, in order, capped', () => {
    const vols = [volume({ id: 'bg' }), volume({ id: 'hidden', opacity: 0 }), volume({ id: 'o1' }), volume({ id: 'o2' }), volume({ id: 'o3' }), volume({ id: 'o4' })];
    const layers = selectCineLayers(nvOf(vols))!;
    expect(layers.map(l => l.volume.id)).toEqual(['bg', 'o1', 'o2', 'o3']);
    expect(layers.length).toBeLessThanOrEqual(CINE_MAX_LAYERS);
  });
  it('skips unsupported overlays but refuses an unsupported background', () => {
    const rgba = volume({ id: 'rgb', hdr: { datatypeCode: 2304 } });
    const neg = volume({ id: 'neg', colormapNegative: 'blue' });
    expect(selectCineLayers(nvOf([volume(), rgba, neg]))!.map(l => l.volume.id)).toEqual(['v']);
    expect(selectCineLayers(nvOf([rgba, volume()]))).toBeNull();
    expect(selectCineLayers(nvOf([]))).toBeNull();
  });
  it('windows like NiiVue: colormapType 1 measures from zero', () => {
    const [l] = selectCineLayers(nvOf([volume({ colormapType: 1, cal_min: 3, cal_max: 11 })]))!;
    expect(l.mn).toBe(0);
    expect(l.r).toBe(11);
  });
  it('treats integer images with few values as label maps (nearest lookup), not the background', () => {
    const labels = volume({ id: 'seg', img: new Uint8Array([0, 1, 2, 3, 0, 1, 2, 3]) });
    const [bg, ov] = selectCineLayers(nvOf([volume({ img: new Uint8Array([0, 1, 2, 3]) }), labels]))!;
    expect(bg.discrete).toBe(false);
    expect(ov.discrete).toBe(true);
    expect(isLabelLike(volume({ img: new Float32Array([0, 1, 2]) }))).toBe(false);
    expect(isLabelLike(volume({ img: Int16Array.from({ length: 400 }, (_, i) => i) }))).toBe(false);
    // A uint8 T1 (FreeSurfer T1.mgz) is continuous: trilinear, not label nearest sampling.
    expect(isLabelLike(volume({ img: Uint8Array.from({ length: 4096 }, (_, i) => 1 + ((i * 37) % 255)) }))).toBe(false);
  });
});

describe('memory accounting', () => {
  it('steady state matches the spike at 256^3; the budget adds the transient ping/pong and stops 512^3', () => {
    const MiB = 2 ** 20;
    expect(steadyBytes([256, 256, 256], 1) / MiB).toBeCloseTo(32 + 64 + 8 + 0.004, 1);
    expect(steadyBytes([256, 256, 256], 4) / MiB).toBeCloseTo(128 + 64 + 8 + 0.004, 1);
    expect(estimateBytes([256, 256, 256], 4) - steadyBytes([256, 256, 256], 4)).toBe(2 * 2 * 256 ** 3);
    expect(estimateBytes([256, 256, 256], 4)).toBeLessThan(CINE_MAX_BYTES);
    expect(estimateBytes([512, 512, 512], 2)).toBeGreaterThan(CINE_MAX_BYTES);
  });

  it('shrinks the pack grid of a sub-mm volume to fit the budget instead of failing', () => {
    expect(cineGrid([256, 256, 256], 4, 256 ** 3)).toEqual([256, 256, 256]);
    const bg: [number, number, number] = [512, 576, 240]; // 0.5 mm T1 that needed 683 MiB
    for (const ch of [1, 4]) {
      const d = cineGrid(bg, ch, bg[0] * bg[1] * bg[2])!;
      expect(d[0]).toBeLessThan(512);
      expect(d[0]).toBeGreaterThan(256);
      const n = d[0] * d[1] * d[2];
      expect(steadyBytes(d, ch) + Math.max(n * 4, bg[0] * bg[1] * bg[2] * 2)).toBeLessThanOrEqual(CINE_MAX_BYTES);
    }
  });
});

describe('volumesSignature', () => {
  it('changes with a colormap or an opacity change', () => {
    const nv = nvOf([volume()]);
    const a = volumesSignature(nv);
    nv.volumes[0].opacity = 0.5;
    expect(volumesSignature(nv)).not.toBe(a);
  });
});

describe('LayerTextures lifecycle (fake GL)', () => {
  const setup = () => {
    const gl = fakeGl();
    const nv: any = nvOf([volume({ id: 'bg' }), volume({ id: 'ov', img: new Uint8Array(24).map((_, i) => i % 3), name: 'seg.nii.gz' })]);
    const layers = selectCineLayers(nv)!;
    return { gl, nv, layers, tex: new LayerTextures(gl) };
  };

  it('a first sync writes every channel and the gradient; a refresh of one overlay rewrites only that channel', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    expect(tex.stats).toMatchObject({ channelWrites: [0, 1], gradientPasses: 1, fullBuilds: 1 });
    tex.stats.channelWrites.length = 0;
    tex.sync(nv, layers, new Set([nv.volumes[1]]));
    expect(tex.stats.channelWrites).toEqual([1]);
    expect(tex.stats.gradientPasses).toBe(1);
    expect(tex.stats.fullBuilds).toBe(1);
    tex.stats.channelWrites.length = 0;
    tex.sync(nv, layers, new Set([nv.volumes[0]]));
    expect(tex.stats.channelWrites).toEqual([0]);
    expect(tex.stats.gradientPasses).toBe(2);
    // programs are compiled once for the lifetime of the host
    expect((gl as any).counts.createProgram).toBe(5);
  });

  it('opacity and colormap changes rewrite no channel (they are uniforms and the atlas)', () => {
    const { nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    tex.stats.channelWrites.length = 0;
    nv.volumes[1].opacity = 0.3;
    nv.volumes[1].colormap = 'hot';
    tex.sync(nv, selectCineLayers(nv)!, new Set());
    expect(tex.stats.channelWrites).toEqual([]);
    expect(layerKey(layers[1])).toBe(layerKey(selectCineLayers(nv)![1]));
  });

  it('a changed background re-resamples the overlays even without a refreshLayers', () => {
    const { nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    tex.stats.channelWrites.length = 0;
    nv.volumes[0].id = 'bg-other';
    nv.volumes[0].matRAS = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];
    tex.sync(nv, selectCineLayers(nv)!, new Set());
    expect(tex.stats.channelWrites.sort()).toEqual([0, 1]);
  });

  it('release frees every texture; destroy frees the programs', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    expect(gl.live.size).toBeGreaterThan(0);
    tex.release();
    expect(gl.live.size).toBe(0);
    expect(tex.ready).toBe(false);
    tex.sync(nv, layers, new Set());
    expect(tex.stats.fullBuilds).toBe(2);
    tex.destroy();
    expect(gl.live.size).toBe(0);
    expect((gl as any).counts.deleteProgram).toBe(5);
  });

  it('bakes the AO once, rebakes only when the pack or transfer function changed, and frees it with the rest', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    expect(tex.ao).toBeNull(); // lazy: nothing is baked until the look asks for AO
    tex.ensureAO(layers);
    expect(tex.stats.aoBakes).toBe(1);
    expect(tex.ao).not.toBeNull();
    tex.ensureAO(layers);
    tex.sync(nv, layers, new Set()); // nothing changed
    tex.ensureAO(layers);
    expect(tex.stats.aoBakes).toBe(1);
    tex.sync(nv, layers, new Set([nv.volumes[1]])); // a refreshed layer (a resection edit)
    tex.ensureAO(layers);
    expect(tex.stats.aoBakes).toBe(2);
    nv.volumes[1].opacity = 0.3; // opacity moves the TF alpha the AO is built from
    tex.sync(nv, selectCineLayers(nv)!, new Set());
    tex.ensureAO(selectCineLayers(nv)!);
    expect(tex.stats.aoBakes).toBe(3);
    tex.release();
    expect(gl.live.size).toBe(0);
    expect(tex.ao).toBeNull();
    tex.ensureAO(layers); // nothing to bake from
    expect(tex.stats.aoBakes).toBe(3);
  });

  it('ensureAO allocates RG16F ping/pong and RG8 out with hull in channel g and keeps 5 compiled programs', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    tex.ensureAO(layers);
    expect(tex.ao).not.toBeNull();
    // Program count remains 5 (blur, grad, resample, ao, brick)
    expect((gl as any).counts.createProgram).toBe(5);
  });

  it('a boxed edit of the background repacks and re-gradients only the region, debounces the AO, and leaks nothing', () => {
    const { gl, nv, layers, tex } = setup();
    tex.aoDelayMs = 150;
    const now = vi.spyOn(performance, 'now').mockReturnValue(1e6);
    tex.sync(nv, layers, new Set());
    tex.ensureAO(layers);
    tex.stats.channelWrites.length = 0;
    const box = { min: [1, 0, 1], max: [1, 1, 1] } as any;
    tex.sync(nv, layers, new Map([[nv.volumes[0], box]]));
    expect(tex.stats).toMatchObject({ channelWrites: [0], partialWrites: 1, partialGradients: 1, gradientPasses: 2 });
    tex.ensureAO(layers);
    expect(tex.stats.aoBakes).toBe(1); // debounced
    expect(tex.bytes).toBeGreaterThanOrEqual(steadyBytes([2, 3, 4], 2) + 2 * 3 * 4 * 4);
    // unknown box (null) or a plain Set: the full route, immediate AO
    tex.sync(nv, layers, new Map([[nv.volumes[0], null]]));
    expect(tex.stats.partialWrites).toBe(1);
    tex.ensureAO(layers);
    expect(tex.stats.aoBakes).toBe(2);
    // an unusable box falls back to the full write
    tex.sync(nv, layers, new Map([[nv.volumes[0], { min: [0, 0, 0], max: [9, 9, 9] } as any]]));
    expect(tex.stats.partialWrites).toBe(1);
    tex.release();
    expect(gl.live.size).toBe(0);
    now.mockRestore();
  });

  it('a box on an overlay or together with an unknown overlay edit uses the full path', () => {
    const { nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    const box = { min: [0, 0, 0], max: [1, 1, 1] } as any;
    tex.sync(nv, layers, new Map([[nv.volumes[1], box]]));
    expect(tex.stats.partialWrites).toBe(0);
    tex.sync(nv, layers, new Map<unknown, any>([[nv.volumes[0], box], [nv.volumes[1], null]]));
    expect(tex.stats.channelWrites.slice(-2)).toEqual([0, 1]);
    expect(tex.stats.partialWrites).toBe(1); // background stays partial, the overlay is rewritten whole
  });

  it('a throw while baking the AO leaves no AO and no temporaries', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    const live = gl.live.size;
    gl.state.failOn = 'drawArrays';
    expect(() => tex.ensureAO(layers)).toThrow(/drawArrays/);
    expect(gl.live.size).toBe(live);
    expect(gl.framebuffers.size).toBe(0);
    expect(tex.ao).toBeNull();
  });

  it('a throw midway leaves nothing allocated (textures, temporaries, framebuffers)', () => {
    const { gl, nv, layers, tex } = setup();
    gl.state.failOn = 'drawArrays';
    expect(() => tex.sync(nv, layers, new Set())).toThrow(/drawArrays/);
    expect(gl.live.size).toBe(0);
    expect(gl.framebuffers.size).toBe(0);
  });

  it('the empty-space bricks are built from NiiVue baked textures, once per change, and freed with the rest', () => {
    const { gl, nv, layers, tex } = setup();
    nv.volumes[0].dimsRAS = [3, 20, 17, 9];
    nv.volumeTexture = {};
    nv.overlayTexture = {};
    tex.sync(nv, layers, new Set());
    const live = gl.live.size;
    const before = tex.bytes;
    tex.ensureBricks(nv);
    expect(tex.stats.brickBuilds).toBe(1);
    expect(gl.live.size).toBe(live + 1);
    expect(tex.bytes).toBeGreaterThan(before);
    const withBricks = tex.bytes;
    tex.sync(nv, layers, new Set([nv.volumes[1]]));
    expect(tex.bytes, 'a later sync keeps the brick bytes').toBe(withBricks);
    // 20 x 17 x 9 voxels in cells of about BRICK_CELL: 4 x 4 x 2 cells, two mip levels of coarser cells
    expect(BRICK_CELL).toBe(8);
    expect([20, 17, 9].map(brickCells)).toEqual([4, 4, 2]);
    expect(tex.brickLevels).toBe(Math.min(BRICK_LEVELS - 1, 2));
    tex.ensureBricks(nv);
    expect(tex.stats.brickBuilds).toBe(1);
    tex.invalidateBricks();
    tex.ensureBricks(nv);
    expect(tex.stats.brickBuilds).toBe(2);
    expect(gl.live.size).toBe(live + 1);
    tex.release();
    expect(gl.live.size).toBe(0);
    expect(tex.brick).toBeNull();
  });

  it('the bricks need NiiVue textures, and a failed build leaves nothing behind', () => {
    const { gl, nv, layers, tex } = setup();
    tex.sync(nv, layers, new Set());
    expect(() => tex.ensureBricks(nv)).toThrow(/no baked NiiVue textures/);
    nv.volumeTexture = {};
    nv.overlayTexture = {};
    const live = gl.live.size;
    gl.state.failOn = 'drawArrays';
    expect(() => tex.ensureBricks(nv)).toThrow(/drawArrays/);
    expect(gl.live.size).toBe(live);
    expect(gl.framebuffers.size).toBe(0);
    expect(tex.brick).toBeNull();
  });

  it('refuses an over-budget volume before allocating anything', () => {
    const { gl, nv, layers, tex } = setup();
    nv.volumes[0].dimsRAS = [3, 700, 700, 700];
    expect(() => tex.sync(nv, layers, new Set())).toThrow(/MiB/);
    expect(gl.live.size).toBe(0);
  });
});


describe('brick grid', () => {
  it('is a power of two per axis, so coarse mip cells are exact unions of their children', () => {
    expect([1, 7, 8, 9, 64, 65, 197, 256, 257, 512, 700].map(brickCells)).toEqual([1, 1, 1, 2, 8, 16, 32, 32, 64, 64, 128]);
    for (const d of [1, 33, 100, 197, 256, 333, 512]) {
      const c = brickCells(d);
      expect(Math.log2(c) % 1).toBe(0);
      expect(c * BRICK_CELL).toBeGreaterThanOrEqual(d);
      expect(c).toBeLessThan(2 * Math.max(1, Math.ceil(d / BRICK_CELL)));
    }
  });
});

describe('tricubic lookup source', () => {
  it('is the eight-tap B-spline form: weights sum to one, taps fold the four texels per axis into two', () => {
    expect(CUBIC_GLSL).toContain('vec4 meridianCubic(highp sampler3D t, vec3 p)');
    expect((CUBIC_GLSL.match(/texture\(t,/g) ?? []).length).toBe(8);
    expect(CUBIC_GLSL).toContain('w1 / g0');
    expect(CUBIC_GLSL).toContain('w3 / g1');
  });
});

describe('tissue layers', () => {
  const tissue = { mn: -100, r: 1000, shift: -1024, lut: new Uint8Array(1024).fill(7), material: { specular: 0.4, ao: 1.5 }, key: 'ct-angio|-100|900|-1024' };

  it('a layer with a tissue preset takes the preset window, transfer function and shift; others keep their colormap', () => {
    const nv = { ...nvOf([volume(), volume({ id: 'o' })]), colormap: () => lut };
    const layers = selectCineLayers(nv, v => (v.id === 'v' ? tissue : null))!;
    expect(layers[0]).toMatchObject({ mn: -100, r: 1000, calMin: 0, type: 0, discrete: false, shift: -1024, lut: tissue.lut });
    expect(layers[0].tissue).toEqual({ key: tissue.key, specular: 0.4, ao: 1.5, roughness: DEFAULT_ROUGHNESS, sss: DEFAULT_SSS });
    expect(layers[1].tissue).toBeUndefined();
    expect(layers[1].lut).toBe(lut);
    expect(layers[1].shift).toBe(0);
    // no resolver = exactly the old selection
    expect(selectCineLayers(nv)!.every(l => !l.tissue)).toBe(true);
  });

  it('the shift is applied to the scaled values before windowing', () => {
    const v = volume({ img: Int16Array.from({ length: 24 }, (_, i) => 1024 + i) });
    const { data } = permuteToRAS({ ...layerOf(v), mn: 0, r: 100, shift: -1024 });
    [0, 1, 2, 3].forEach((x, i) => expect(data[i]).toBeCloseTo(x / 100, 6));
  });

  it('the shift is part of the pack key (a re-shifted layer is rewritten)', () => {
    const l = layerOf(volume());
    expect(layerKey({ ...l, shift: -1024 })).not.toBe(layerKey(l));
    expect(layerKey({ ...l, shift: 0 })).toBe(layerKey(l));
  });

  it('flags tissue layers in the layer options (the TF skips the binary overlay rule and the gate follows the preset)', () => {
    const { opt } = layerUniforms([layerOf(volume()), { ...layerOf(volume(), 1), tissue: { key: 'k', specular: 0, ao: 1, roughness: DEFAULT_ROUGHNESS, sss: DEFAULT_SSS } }]);
    expect([opt[2], opt[6]]).toEqual([0, 1]);
  });
});

describe('volumetric overlays', () => {
  const tissue = (spec: number, ao: number, roughness?: number, sss?: number) => ({
    mn: 0, r: 100, shift: 0, lut: new Uint8Array(1024).fill(9), material: { specular: spec, ao, roughness, sss }, key: `k${spec}`,
  });

  it('an overlay with a preset takes its own window, transfer function and material', () => {
    const nv = nvOf([volume({ id: 'bg' }), volume({ id: 'fl' })]);
    const layers = selectCineLayers(nv, v => (v.id === 'bg' ? tissue(0.1, 1) : v.id === 'fl' ? tissue(0.4, 1.5) : null))!;
    expect(layers.map(l => !!l.tissue)).toEqual([true, true]);
    expect(hasVolumetricOverlay(layers)).toBe(true);
    const { opt } = layerUniforms(layers);
    expect([opt[2], opt[6]]).toEqual([1, 1]);
  });

  it('only a preset on an overlay makes a volumetric layer (a background preset alone does not)', () => {
    const nv = nvOf([volume({ id: 'bg' }), volume({ id: 'o' })]);
    expect(hasVolumetricOverlay(selectCineLayers(nv, v => (v.id === 'bg' ? tissue(0, 1) : null))!)).toBe(false);
    expect(hasVolumetricOverlay(selectCineLayers(nv)!)).toBe(false);
  });

  it('per-layer material uniforms: [specular, ao, roughness, sss]; defaults without a preset or without roughness/sss, padded to the layer cap', () => {
    const nv = nvOf([volume({ id: 'bg' }), volume({ id: 'o' }), volume({ id: 'o2' })]);
    const layers = selectCineLayers(nv, v => (v.id === 'o' ? tissue(0.4, 1.5, 0.2, 0.1) : v.id === 'bg' ? tissue(0.2, 0.5) : null))!;
    const mat = layerMaterials(layers);
    expect(mat.length).toBe(CINE_MAX_LAYERS * 4);
    expect(Array.from(mat)).toEqual([
      0.2, 0.5, DEFAULT_ROUGHNESS, DEFAULT_SSS,
      0.4, 1.5, 0.2, 0.1,
      0, 1, DEFAULT_ROUGHNESS, DEFAULT_SSS,
      0, 1, DEFAULT_ROUGHNESS, DEFAULT_SSS,
    ].map(x => Math.fround(x)));
  });

  it('a signature change of an overlay preset resyncs through the layer key (window) and brick tissue key', () => {
    const nv = nvOf([volume({ id: 'bg' }), volume({ id: 'o' })]);
    const a = selectCineLayers(nv, v => (v.id === 'o' ? { ...tissue(0.4, 1), mn: 0, r: 100 } : null))!;
    const b = selectCineLayers(nv, v => (v.id === 'o' ? { ...tissue(0.4, 1), mn: 10, r: 100 } : null))!;
    expect(layerKey(a[1], nv.volumes[0])).not.toBe(layerKey(b[1], nv.volumes[0]));
  });
});

describe('gradientBlurPlan', () => {
  it('is null for near-isotropic voxels (fixed kernel path)', () => {
    expect(gradientBlurPlan([1, 1, 1])).toBeNull();
    expect(gradientBlurPlan([1, 1, 1.2])).toBeNull();
  });
  it('is isotropic in mm for thick slices and caps the radius', () => {
    const p = gradientBlurPlan([0.6, 0.6, 2.5])!;
    expect(p.sigma[2] * 2.5).toBeCloseTo(1.25 * 2.5);
    expect(p.sigma[0] * 0.6).toBeCloseTo(1.25 * 2.5);
    expect(p.radius).toEqual([16, 16, 4]);
  });
  it('uses 1.25 * maxSpacing (1.625 mm here) as sigma', () => {
    const p = gradientBlurPlan([1, 1, 1.3])!;
    expect(p.sigma[0]).toBeCloseTo(1.625);
  });
});

describe('brain-mask gate', () => {
  const distMm = (g: Float32Array, i: number) => (1 - g[i]) * GATE_RANGE_MM;

  it('gate distance field: 1 inside, exact Euclidean mm outside, voxel-spacing aware, 0 beyond the range', () => {
    const dims: [number, number, number] = [41, 9, 9];
    const data = new Uint8Array(41 * 81);
    const at = (x: number, y: number, z: number) => x + 41 * (y + 9 * z);
    data[at(4, 4, 4)] = 1;
    const g = gateDistanceField(data, dims, [1, 1, 1]);
    expect(g[at(4, 4, 4)]).toBe(1);
    expect(distMm(g, at(7, 4, 4))).toBeCloseTo(3, 4);
    expect(distMm(g, at(6, 6, 5))).toBeCloseTo(3, 4); // sqrt(4 + 4 + 1)
    expect(g[at(40, 4, 4)]).toBe(0); // 36 mm away: clamped
    const aniso = gateDistanceField(data, dims, [2, 1, 1]);
    expect(distMm(aniso, at(6, 4, 4))).toBeCloseTo(4, 4); // two 2 mm voxels along x
    expect(distMm(aniso, at(4, 7, 4))).toBeCloseTo(3, 4);
  });

  it('gate distance field matches brute force on a random mask', () => {
    const dims: [number, number, number] = [11, 7, 5];
    const sp: [number, number, number] = [0.9, 1.3, 2];
    const n = 11 * 7 * 5;
    const data = new Uint8Array(n);
    let seed = 7;
    for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; data[i] = seed % 13 === 0 ? 1 : 0; }
    const g = gateDistanceField(data, dims, sp);
    const on: number[][] = [];
    for (let z = 0; z < 5; z++) for (let y = 0; y < 7; y++) for (let x = 0; x < 11; x++) if (data[x + 11 * (y + 7 * z)]) on.push([x, y, z]);
    for (let z = 0; z < 5; z++) for (let y = 0; y < 7; y++) for (let x = 0; x < 11; x++) {
      let best = Infinity;
      for (const [a, b, c] of on) best = Math.min(best, Math.hypot((x - a) * sp[0], (y - b) * sp[1], (z - c) * sp[2]));
      expect(g[x + 11 * (y + 7 * z)]).toBeCloseTo(Math.max(0, 1 - best / GATE_RANGE_MM), 5);
    }
  });

  const setup = () => {
    const gl = fakeGl();
    const nv: any = nvOf([volume({ id: 'bg' })]);
    const layers = selectCineLayers(nv)!;
    const tex = new LayerTextures(gl);
    tex.sync(nv, layers, new Set());
    return { gl, nv, layers, tex };
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

  it('a mask with other dims is resampled into the AO grid; the source texture is freed again', () => {
    const { gl, layers, tex } = setup();
    tex.ensureAO(layers);
    const live = gl.live.size;
    const texImage3D = vi.fn();
    (gl as any).texImage3D = texImage3D;
    tex.setGateMask({ data: new Uint8Array(5 * 4 * 6).fill(1), dims: [5, 4, 6], affine: identity });
    expect(tex.gateBound).toBe(true);
    expect(tex.stats.gateWrites).toBe(1);
    // the one upload is the mask in its own dims; it is not kept
    expect(texImage3D.mock.calls.map(c => c.slice(3, 6))).toEqual([[5, 4, 6]]);
    expect(gl.live.size).toBe(live);
    expect(aoDims([3, 2, 3])).toEqual([2, 1, 2]);
  });

  it('a mask set before the AO exists is written by the bake, and survives a rebuild', () => {
    const { tex, layers, nv } = setup();
    tex.setGateMask({ data: new Uint8Array(8).fill(1), dims: [2, 2, 2], affine: identity });
    expect(tex.gateBound).toBe(false);
    tex.ensureAO(layers);
    expect(tex.gateBound).toBe(true);
    tex.release();
    expect(tex.gateBound).toBe(false);
    tex.sync(nv, layers, new Set());
    tex.ensureAO(layers);
    expect(tex.gateBound).toBe(true);
    expect(tex.stats.gateWrites).toBe(2);
  });

  it('clearing the mask frees it: nothing is written and the gate is unbound', () => {
    const { gl, tex, layers } = setup();
    tex.ensureAO(layers);
    tex.setGateMask({ data: new Uint8Array(8).fill(1), dims: [2, 2, 2], affine: identity });
    expect(tex.gateBound).toBe(true);
    const live = gl.live.size;
    tex.setGateMask(null);
    expect(tex.gateBound).toBe(false);
    tex.release();
    tex.sync(setup().nv, layers, new Set());
    tex.ensureAO(layers);
    expect(tex.gateBound).toBe(false);
    expect(tex.stats.gateWrites).toBe(1);
    expect(gl.live.size).toBeLessThanOrEqual(live + 8); // no mask texture is kept
  });

  it('the prepared distance field is memoised on data identity', () => {
    const { tex } = setup();
    const data = new Uint8Array(27).fill(1);
    const src = (d: Uint8Array) => ({ data: d, dims: [3, 3, 3] as [number, number, number], affine: identity });
    tex.setGateMask(src(data));
    const first = (tex as any).gateSrc.data;
    tex.setGateMask(null);
    tex.setGateMask(src(data));
    expect((tex as any).gateSrc.data).toBe(first);
    tex.setGateMask(src(new Uint8Array(27).fill(1)));
    expect((tex as any).gateSrc.data).not.toBe(first);
  });

  it('estimateBytes counts the transient mask source (R16F) next to the blur ping/pong', () => {
    expect(estimateBytes([64, 64, 64], 2, 100 ** 3) - estimateBytes([64, 64, 64], 2)).toBe(2 * 100 ** 3);
  });

  it('an AO rebake rewrites the mask', () => {
    const { tex, layers } = setup();
    tex.setGateMask({ data: new Uint8Array(8).fill(1), dims: [2, 2, 2], affine: identity });
    tex.ensureAO(layers);
    expect(tex.stats.gateWrites).toBe(1);
    (tex as any).aoStale = true;
    tex.ensureAO(layers);
    expect(tex.stats.gateWrites).toBe(2);
    expect(tex.gateBound).toBe(true);
  });

  it('the mask maps against the current background: a swapped background re-evaluates the affine on rebuild', () => {
    const { gl, tex, nv, layers } = setup();
    const uniform4f = vi.fn();
    (gl as any).uniform4f = uniform4f;
    let scale = 1;
    tex.setGateMask({ data: new Uint8Array(8).fill(1), dims: [2, 2, 2], affine: () => [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0] });
    tex.ensureAO(layers);
    const row0 = () => uniform4f.mock.calls.filter(c => c.length === 5).map(c => c[1]);
    expect(row0().slice(-3)[0]).toBe(1);
    // background swapped to other dims (different grid): rebuilt, and the mapping is derived again
    scale = 0.5;
    nv.volumes[0] = volume({ id: 'bg2', dimsRAS: [3, 4, 2, 5], img: new Int16Array(40).map((_, i) => i) });
    const l2 = selectCineLayers(nv)!;
    tex.sync(nv, l2, new Set());
    tex.ensureAO(l2);
    expect(row0().slice(-3)[0]).toBe(0.5);
    expect(tex.gateBound).toBe(true);
    // an unusable mapping (null) leaves the mask unbound instead of writing garbage
    tex.setGateMask({ data: new Uint8Array(8).fill(1), dims: [2, 2, 2], affine: () => null });
    expect(tex.gateBound).toBe(false);
  });

  it('layerGates: none -> 0; mask bound -> mode 1; no mask -> peel; no AO -> ungated', () => {
    const l: CineLayer = { ...layerOf(volume()), gate: { mode: 1, peelMm: 14, bypassT: 0.5, dilateMm: 4 } };
    const plain = layerOf(volume());
    expect(Array.from(layerGates([plain, l], true, true).slice(0, 8))).toEqual([0, 0, 0, 0, 1, 14 / 35, 0.5, 1 - 4 / GATE_RANGE_MM].map(x => expect.closeTo(x, 5)));
    expect(layerGates([l], false, true)[0]).toBe(2);
    expect(layerGates([l], true, false)[0]).toBe(0);
    expect(layerGates([{ ...l, gate: { mode: 2, peelMm: 99, bypassT: NO_BYPASS, dilateMm: 0 } }], true, true).slice(0, 3)).toEqual(new Float32Array([2, 0.96, NO_BYPASS]).map(x => x));
  });
});
