import { describe, expect, it } from 'vitest';
import { detectModality, fractionIn, looksZeroBasedCT, mriSequenceFromName, percentile, volumeStats } from './modality';

// Deterministic noise so synthetic volumes have thousands of distinct values (a handful reads as a label map).
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

const vol = (name: string, img: ArrayLike<number>, hdr: Record<string, unknown> = {}) => ({
  id: name, name, img, hdr: { datatypeCode: 4, scl_slope: 1, scl_inter: 0, ...hdr }, nVox3D: img.length,
});

/** Head-like CT in whole HU: 65% air, soft tissue ~40, fat, bone 400-1500, contrast 250-500 (share of voxels given). */
function ctHU(n = 40000, contrast = 0.01, offset = 0, seed = 1): Int16Array {
  const r = rng(seed);
  const a = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const u = r();
    let hu: number;
    if (u < 0.65) hu = -1000 + Math.round((r() - 0.5) * 8);
    else if (u < 0.65 + 0.2) hu = 20 + Math.round(r() * 40);
    else if (u < 0.85 + 0.04) hu = -120 + Math.round(r() * 60);
    else if (u < 0.89 + 0.06) hu = 400 + Math.round(r() * 1100);
    else hu = 0;
    if (contrast > 0 && u > 1 - contrast) hu = 250 + Math.round(r() * 250);
    a[i] = hu + offset;
  }
  return a;
}

function mri(n = 40000, seed = 3): Float32Array {
  const r = rng(seed);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = r() < 0.5 ? 0 : 100 + r() * 800;
  return a;
}

describe('volumeStats', () => {
  it('applies slope / intercept and reports the scaled range, once (cached)', () => {
    const v = vol('x_ct.nii.gz', Int16Array.from([0, 10, 20, 30]), { scl_slope: 2, scl_inter: -1000 });
    const s = volumeStats(v);
    expect([s.min, s.max, s.total, s.nonZero, s.integer]).toEqual([-1000, -940, 4, 4, true]);
    expect(volumeStats(v)).toBe(s);
  });

  it('percentiles of the foreground voxels (non-zero, above the noise floor), interpolated', () => {
    // 0..10000: the floor is a tenth of p99.5 (about 995), so the foreground is 995..10000
    const img = Float32Array.from({ length: 10001 }, (_, i) => i);
    const s = volumeStats(vol('t1.nii.gz', img));
    expect(s.nonZero).toBe(10000);
    expect(s.floor).toBeCloseTo(995, -1);
    expect(percentile(s, 0)).toBeCloseTo(995, -1);
    expect(percentile(s, 50)).toBeCloseTo(5500, -2);
    expect(percentile(s, 100)).toBeGreaterThan(9990);
    expect(percentile(s, 50, true)).toBeCloseTo(5000, -1); // every voxel
  });

  it('a noisy background (95% of voxels non-zero, values 1-10) does not set the percentiles', () => {
    const r = rng(9);
    // 60% air noise 1..10, 40% head tissue 150..350: like a real T1
    const img = Float32Array.from({ length: 50000 }, () => (r() < 0.6 ? 1 + Math.floor(r() * 10) : 150 + r() * 200));
    const s = volumeStats(vol('sub_T1w.nii.gz', img));
    expect(s.nonZero / s.total).toBeGreaterThan(0.99);
    expect(s.floor).toBeGreaterThan(10);
    expect(s.floor).toBeLessThan(100);
    expect(percentile(s, 5)).toBeGreaterThan(150);
    expect(percentile(s, 25)).toBeGreaterThan(200);
    expect(percentile(s, 99.8)).toBeGreaterThan(340);
  });

  it('fractionIn counts the share of all voxels in a value band', () => {
    const s = volumeStats(vol('a', Int16Array.from([-1000, -1000, 0, 500])));
    expect(fractionIn(s, -1100, -900)).toBeCloseTo(0.5, 2);
    expect(fractionIn(s, 400, 600)).toBeCloseTo(0.25, 2);
  });

  it('measures a 256^3 volume well inside the load budget', () => {
    const n = 256 ** 3;
    const img = new Int16Array(n);
    for (let i = 0; i < n; i++) img[i] = (i * 2654435761) % 1500;
    // Best of 3: machine load only ever adds time, so the minimum is the honest cost; a real regression slows every run.
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      volumeStats(vol('big_t1.nii.gz', img));
      best = Math.min(best, performance.now() - t0);
    }
    // CI runners under v8 coverage instrumentation run this loop ~3x slower (measured 2.7 s best-of-3), so the budget
    // is widened when coverage is on. Still far below what an accidental copy or O(n log n) sort of 16.7M voxels costs.
    const budget = process.env.VITEST_COVERAGE ? 8000 : 2000;
    expect(best).toBeLessThan(budget);
  }, 60_000); // the fixture fill and 3 runs can exceed vitest's 5 s default on a loaded machine; the budget above is unchanged
});

describe('detectModality', () => {
  it('a HU CT is detected from its voxels alone (p1 <= -900, max >= 1000, air share)', () => {
    const info = detectModality(vol('scan.nii.gz', ctHU()));
    expect(info).toMatchObject({ modality: 'ct', zeroBasedCT: false, source: 'intensity' });
  });

  it('a CT is detected from the filename (ct token), before the voxels', () => {
    for (const n of ['sub-01_ct.nii.gz', 'CT_head.nii.gz', 'head-ct.nii.gz', 'sub-01_acq-angio_ct.nii.gz']) {
      expect(detectModality(vol(n, ctHU())).source, n).toBe('name');
    }
    // not a ct token: "tract", "direct"
    expect(detectModality(vol('direct_tract.nii.gz', mri())).modality).toBe('mri');
  });

  it('a 0-based CT (HU + 1024, air near 0, bone > 2000) is shifted, on its CT filename', () => {
    const v = vol('sub-02_ct.nii.gz', ctHU(40000, 0.01, 1024));
    expect(looksZeroBasedCT(volumeStats(v))).toBe(true);
    expect(detectModality(v)).toMatchObject({ modality: 'ct', zeroBasedCT: true, source: 'name' });
    // an HU CT is not 0-based
    expect(looksZeroBasedCT(volumeStats(vol('hu_ct.nii.gz', ctHU())))).toBe(false);
  });

  it('a 0-based CT without a CT filename is not guessed (an MRI with a zero background looks the same)', () => {
    const v = vol('scan.nii.gz', ctHU(40000, 0.01, 1024));
    expect(detectModality(v).zeroBasedCT).toBe(false);
    expect(detectModality(v).modality).not.toBe('ct');
  });

  it('CTA: from the filename (angio, cta), or from voxels in the 200-600 HU contrast range', () => {
    expect(detectModality(vol('head_cta.nii.gz', ctHU(40000, 0))).cta).toBe(true);
    expect(detectModality(vol('angio_ct.nii.gz', ctHU(40000, 0))).ctaByName).toBe(true);
    const byVoxels = detectModality(vol('c.nii.gz', ctHU(40000, 0.05, 0, 7)));
    expect(byVoxels).toMatchObject({ modality: 'ct', cta: true, ctaByName: false });
    // a CT without anything in 200-600 HU
    const img = Int16Array.from({ length: 20000 }, (_, i) => (i % 5 === 0 ? 30 + (i % 17) : i % 5 === 1 ? 1100 + (i % 300) : -1000 + (i % 9)));
    expect(detectModality(vol('plain_ct.nii.gz', img)).cta).toBe(false);
  });

  it('MRI sequences from the BIDS suffix or filename', () => {
    const cases: Array<[string, string]> = [
      ['sub-01_T1w.nii.gz', 't1'], ['sub-01_MPRAGE.nii.gz', 't1'],
      ['sub-01_ce-gadolinium_T1w.nii.gz', 't1c'], ['t1c.nii.gz', 't1c'], ['sub-01_T1w_gd.nii.gz', 't1c'], ['T1CE.nii.gz', 't1c'], ['post-contrast_T1.nii.gz', 't1c'],
      ['sub-01_T2w.nii.gz', 't2'], ['sub-01_ce-gd_T2w.nii.gz', 't2'], ['sub-01_FLAIR.nii.gz', 'flair'], ['sub-01_T2w_FLAIR.nii.gz', 'flair'],
      ['brain.nii.gz', 'mri'],
    ];
    for (const [name, want] of cases) {
      expect(mriSequenceFromName(name), name).toBe(want);
      expect(detectModality(vol(name, mri(), {})).modality, name).toBe(want);
    }
  });

  it('a label map (binary, label-like integers, or a label filename) is a label, not an image', () => {
    expect(detectModality(vol('labels.nii.gz', Uint8Array.from({ length: 4000 }, (_, i) => i % 4))).modality).toBe('label');
    expect(detectModality(vol('seg.nii.gz', Int16Array.from({ length: 4000 }, (_, i) => (i % 60 === 0 ? 3 : 0)))).source).toBe('label');
  });
});
