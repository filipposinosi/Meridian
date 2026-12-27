import { expect, test, type Page } from '@playwright/test';
import { openHarness } from './harness';

// HD sampling (lib/cineProgram.ts) and its interactive level of detail.
//  - The tricubic B-spline lookup is checked against a CPU oracle: it equals the textbook cubic B-spline,
//    reproduces linear functions and constants exactly, and is not the trilinear value.
//  - Empty-space skipping is a pure speed-up: with and without it every frame (idle and dragged) is
//    bit-identical, so colour and depth (tract occlusion) cannot depend on it.
//  - The idle image is stable: the same view always draws the same pixels, whatever came before it.
//  - Opacity is step-corrected, so the look does not change with the step length (oversampling, LOD).

test('tricubic lookup equals the CPU B-spline, reproduces linear data and constants, and is not trilinear', async ({ page }) => {
  await openHarness(page, { case: 'case-a', view: 'render', theme: 'light', preset: 'cinematic' });
  const r = await page.evaluate(async () => {
    const lt: any = await import('/src/features/viewer/layerTextures.ts');
    const gl: WebGL2RenderingContext = (window as any).__nv.gl;
    gl.getExtension('EXT_color_buffer_float');
    const dims = [9, 7, 6] as const;
    const N = 400;
    // fixed-seed points over the whole unit cube, edges included
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const pts: number[][] = [];
    for (let i = 0; i < N; i++) pts.push([rnd(), rnd(), rnd()]);
    pts[0] = [0, 0, 0]; pts[1] = [1, 1, 1]; pts[2] = [0.5, 0, 1];

    const vs = '#version 300 es\nvoid main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }';
    const fs = `#version 300 es
precision highp float; precision highp int; precision highp sampler3D; precision highp sampler2D;
uniform sampler3D vol; uniform sampler2D pts; out vec4 o;
${lt.CUBIC_GLSL}
void main() { vec3 p = texelFetch(pts, ivec2(gl_FragCoord.xy), 0).xyz; o = vec4(meridianCubic(vol, p).r, texture(vol, p).r, 0.0, 1.0); }`;
    const sh = (t: number, src: string) => { const s = gl.createShader(t)!; gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader'); return s; };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');

    // one render target / point texture, reused
    const ptsTex = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE12);
    gl.bindTexture(gl.TEXTURE_2D, ptsTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(pts.flatMap(p => [...p, 0])));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const outTex = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE13);
    gl.bindTexture(gl.TEXTURE_2D, outTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, N, 1, 0, gl.RGBA, gl.FLOAT, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
    for (const cap of [gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST]) gl.disable(cap);
    gl.viewport(0, 0, N, 1);
    gl.bindVertexArray(null);

    const run = (data: Float32Array) => {
      const vol = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE14);
      gl.bindTexture(gl.TEXTURE_3D, vol);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.R16F, dims[0], dims[1], dims[2], 0, gl.RED, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
      gl.useProgram(prog);
      gl.uniform1i(gl.getUniformLocation(prog, 'vol'), 14);
      gl.uniform1i(gl.getUniformLocation(prog, 'pts'), 12);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Float32Array(N * 4);
      gl.readPixels(0, 0, N, 1, gl.RGBA, gl.FLOAT, px);
      gl.deleteTexture(vol);
      return pts.map((_, i) => ({ cubic: px[i * 4], linear: px[i * 4 + 1] }));
    };

    // CPU oracle: the cubic B-spline, texel centres at integers, clamp to edge.
    const at = (d: Float32Array, x: number, y: number, z: number) =>
      d[Math.min(dims[0] - 1, Math.max(0, x)) + dims[0] * (Math.min(dims[1] - 1, Math.max(0, y)) + dims[1] * Math.min(dims[2] - 1, Math.max(0, z)))];
    const w = (f: number) => [(1 - f) ** 3 / 6, (3 * f ** 3 - 6 * f * f + 4) / 6, (-3 * f ** 3 + 3 * f * f + 3 * f + 1) / 6, f ** 3 / 6];
    const oracle = (d: Float32Array, p: number[]) => {
      const c = p.map((v, a) => v * dims[a] - 0.5);
      const i0 = c.map(Math.floor);
      const wx = w(c[0] - i0[0]), wy = w(c[1] - i0[1]), wz = w(c[2] - i0[2]);
      let s = 0;
      for (let k = 0; k < 4; k++) for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
        s += wx[i] * wy[j] * wz[k] * at(d, i0[0] - 1 + i, i0[1] - 1 + j, i0[2] - 1 + k);
      }
      return s;
    };

    const n = dims[0] * dims[1] * dims[2];
    const random = new Float32Array(n).map(() => Math.round(rnd() * 64) / 64);
    const ra = run(random);
    const randomErr = Math.max(...ra.map((o, i) => Math.abs(o.cubic - oracle(random, pts[i]))));
    const differsFromLinear = ra.filter(o => Math.abs(o.cubic - o.linear) > 1e-3).length;

    // a linear function of the texel index: reproduced exactly away from the clamped border
    const lin = new Float32Array(n);
    for (let z = 0; z < dims[2]; z++) for (let y = 0; y < dims[1]; y++) for (let x = 0; x < dims[0]; x++) lin[x + dims[0] * (y + dims[1] * z)] = 0.1 + 0.05 * x + 0.03 * y + 0.04 * z;
    const la = run(lin);
    let linearErr = 0, linearChecked = 0;
    pts.forEach((p, i) => {
      const c = p.map((v, a) => v * dims[a] - 0.5);
      if (c.every((v, a) => v >= 1.5 && v <= dims[a] - 2.5)) {
        linearErr = Math.max(linearErr, Math.abs(la[i].cubic - (0.1 + 0.05 * c[0] + 0.03 * c[1] + 0.04 * c[2])));
        linearChecked++;
      }
    });

    // a constant stays that constant everywhere, borders included (the weights sum to one)
    const ca = run(new Float32Array(n).fill(0.75));
    const constErr = Math.max(...ca.map(o => Math.abs(o.cubic - 0.75)));
    return { randomErr, differsFromLinear, linearErr, linearChecked, constErr, N };
  });
  // The hardware blends the taps with 8-bit weights: a tolerance of ~1/256 of the value range.
  expect(r.randomErr, 'GPU tricubic vs CPU B-spline').toBeLessThan(6e-3);
  expect(r.differsFromLinear, 'it is not the trilinear value').toBeGreaterThan(r.N / 2);
  expect(r.linearChecked).toBeGreaterThan(20);
  expect(r.linearErr, 'linear function reproduced').toBeLessThan(6e-3);
  expect(r.constErr, 'partition of unity').toBeLessThan(3e-3);
});

const grab = (page: Page) => page.evaluate(() => {
  const nv = (window as any).__nv;
  const gl = nv.gl as WebGL2RenderingContext;
  nv.drawScene();
  const { width: w, height: h } = gl.canvas;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let s = '';
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
  return btoa(s);
}).then(b => Buffer.from(b, 'base64'));

// case-c has an oblique affine, case-d a 61 x 62 x 57 grid: neither cubic nor a power of two (the brick mips).
for (const c of ['case-a', 'case-b', 'case-c', 'case-d']) {
  test(`empty-space skipping changes no pixel, idle or dragged (${c})`, async ({ page }, info) => {
    await openHarness(page, { case: c, preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
    const frames = await page.evaluate(async () => {
      const nv = (window as any).__nv;
      const host = (window as any).__cineHost();
      const gl = nv.gl as WebGL2RenderingContext;
      const grabNow = () => {
        nv.drawScene();
        const { width: w, height: h } = gl.canvas;
        const px = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return px;
      };
      const diff = (a: Uint8Array, b: Uint8Array) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };
      const out: Record<string, number> = {};
      for (const [name, az, el, zoom] of [['front', 135, 20, 1], ['side', 60, 40, 1.6], ['top', 200, 75, 1]] as const) {
        nv.scene.volScaleMultiplier = zoom; nv.scene.renderElevation = el; nv.scene.renderAzimuth = az;
        nv.drawScene();
        await host.whenSettled();
        const moving = host.moving;
        host.bricksEnabled = true; const idleOn = grabNow();
        host.bricksEnabled = false; const idleOff = grabNow();
        host.bricksEnabled = true;
        out[`${name}Idle`] = diff(idleOn, idleOff);
        // dragged: a changed view, grabbed before the refine timer can fire (all in this one task)
        nv.scene.renderAzimuth = az + 3;
        host.bricksEnabled = true; const lodOn = grabNow(); const lodMoving = host.moving;
        host.bricksEnabled = false; const lodOff = grabNow();
        host.bricksEnabled = true;
        out[`${name}Lod`] = diff(lodOn, lodOff);
        out[`${name}Flags`] = (moving ? 1 : 0) + (lodMoving ? 2 : 0);
        await host.whenSettled();
      }
      return out;
    });
    for (const v of ['front', 'side', 'top']) {
      expect(frames[`${v}Flags`], `${v}: idle frame idle, dragged frame dragged`).toBe(2);
      expect(frames[`${v}Idle`], `${v}: idle frame, bytes that differ`).toBe(0);
      expect(frames[`${v}Lod`], `${v}: dragged frame, bytes that differ`).toBe(0);
    }
  });
}

test('the idle image is stable and does not depend on what was drawn before it', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  await page.evaluate(async () => { const nv = (window as any).__nv; nv.scene.renderAzimuth = 150; nv.drawScene(); await (window as any).__cineHost().whenSettled(); });
  const a = await grab(page);
  const b = await grab(page);
  expect(a.equals(b), 'two idle frames of one view').toBe(true);
  // rotate away (dragged frames), settle, and come back
  await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    for (let i = 0; i < 5; i++) { nv.scene.renderAzimuth = 150 + 10 * (i + 1); nv.drawScene(); }
    await host.whenSettled();
    nv.scene.renderAzimuth = 150; nv.drawScene();
    await host.whenSettled();
  });
  const c = await grab(page);
  expect(c.equals(a), 'the same view after a drag').toBe(true);
  const stats = await page.evaluate(() => (window as any).__cineHost().lodStats);
  expect(stats.lodFrames).toBeGreaterThanOrEqual(5);
  expect(stats.refines).toBeGreaterThanOrEqual(2);
});

test('a drag draws the coarse frame and the refine draws the idle one, a still view never changes', async ({ page }) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light' });
  const r = await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    nv.scene.renderAzimuth = 150; nv.drawScene(); await host.whenSettled();
    const before = { ...host.lodStats };
    nv.drawScene(); nv.drawScene();
    const still = { ...host.lodStats };
    nv.scene.renderAzimuth = 160; nv.drawScene();
    const moving = host.moving;
    const t0 = performance.now();
    await host.whenSettled();
    return { before, still, moving, after: { ...host.lodStats }, settledMs: performance.now() - t0, movingAfter: host.moving };
  });
  expect(r.still.lodFrames).toBe(r.before.lodFrames);
  expect(r.still.hdFrames).toBe(r.before.hdFrames + 2);
  expect(r.moving).toBe(true);
  expect(r.movingAfter).toBe(false);
  expect(r.after.lodFrames).toBe(r.still.lodFrames + 1);
  expect(r.after.refines).toBe(r.before.refines + 1);
});

test('opacity is step-corrected: oversampling and the coarse step keep the brightness', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  const means = await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    const gl = nv.gl as WebGL2RenderingContext;
    const mean = () => {
      nv.drawScene();
      const { width: w, height: h } = gl.canvas;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let sum = 0, n = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] === px[0] && px[i + 1] === px[1] && px[i + 2] === px[2]) continue; // background
        sum += px[i] + px[i + 1] + px[i + 2]; n++;
      }
      return sum / (3 * n);
    };
    nv.scene.renderAzimuth = 135; nv.drawScene(); await host.whenSettled();
    const out: Record<string, number> = {};
    for (const os of [1, 2, 3]) { (window as any).__setCineParams({ oversample: os }); out[`os${os}`] = mean(); }
    (window as any).__setCineParams({ oversample: 2 });
    nv.scene.renderAzimuth = 136; out.lod = mean(); // dragged: the coarse step
    await host.whenSettled();
    (window as any).__setCineParams({ hd: 0 }); out.plain = mean();
    return out;
  });
  for (const k of ['os2', 'os3', 'lod'] as const) {
    expect(Math.abs(means[k] - means.os1) / means.os1, `${k} vs one step per voxel`).toBeLessThan(0.04);
  }
  expect(Math.abs(means.plain - means.os1) / means.os1, 'HD vs the plain look').toBeLessThan(0.06);
});

test('a recoloured overlay is step-corrected once: same colour and extent at oversample 1, 2 and the coarse step, and the planning-safe silhouette', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  const r = await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    const gl = nv.gl as WebGL2RenderingContext;
    const grabNow = () => {
      nv.drawScene();
      const { width: w, height: h } = gl.canvas;
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const setView = async () => { nv.scene.renderAzimuth = 135; nv.scene.renderElevation = 20; nv.drawScene(); await host.whenSettled(); };
    // the overlay region: pixels that change when the (semi-transparent) label overlay is switched off
    const region = async (frame: () => Uint8Array) => {
      nv.setOpacity(2, 0); const off = frame(); nv.setOpacity(2, 0.7); const on = frame();
      const mask: boolean[] = []; let n = 0, sum = 0;
      for (let i = 0; i < on.length; i += 4) {
        const d = Math.abs(on[i] - off[i]) + Math.abs(on[i + 1] - off[i + 1]) + Math.abs(on[i + 2] - off[i + 2]);
        const m = d > 40; mask.push(m);
        if (m) { n++; sum += on[i] + on[i + 1] + on[i + 2]; }
      }
      return { mask, n, mean: sum / Math.max(1, 3 * n) };
    };
    await setView();
    const out: Record<string, any> = {};
    for (const os of [1, 2]) { (window as any).__setCineParams({ oversample: os }); out[`os${os}`] = await region(grabNow); }
    (window as any).__setCineParams({ oversample: 2 });
    out.lod = await region(() => { nv.scene.renderAzimuth = 135.001; const f = grabNow(); nv.scene.renderAzimuth = 135; return f; });
    await host.whenSettled();
    await (window as any).__applyPreset('planning-safe');
    await setView();
    out.safe = await region(grabNow);
    const inter = (a: boolean[], b: boolean[]) => { let i = 0, u = 0; a.forEach((v, k) => { if (v && b[k]) i++; if (v || b[k]) u++; }); return i / Math.max(1, u); };
    return {
      n: { os1: out.os1.n, os2: out.os2.n, lod: out.lod.n, safe: out.safe.n },
      mean: { os1: out.os1.mean, os2: out.os2.mean, lod: out.lod.mean },
      iouSafe: inter(out.os2.mask, out.safe.mask), iou12: inter(out.os1.mask, out.os2.mask), iouLod: inter(out.os2.mask, out.lod.mask),
    };
  });
  expect(r.n.os2, 'the overlay is visible').toBeGreaterThan(200);
  // 2% between idle sampling rates, 2.5% for the coarse dragged step (measured 2.07%): sampling noise of the step-corrected overlay colour.
  expect(Math.abs(r.mean.os2 - r.mean.os1) / r.mean.os1, 'os2 vs os1 overlay colour').toBeLessThan(0.02);
  expect(Math.abs(r.mean.lod - r.mean.os1) / r.mean.os1, 'dragged vs os1 overlay colour').toBeLessThan(0.025);
  expect(r.iou12, 'overlay extent os1 vs os2').toBeGreaterThan(0.95);
  expect(r.iouLod, 'overlay extent dragged vs idle').toBeGreaterThan(0.93);
  expect(r.iouSafe, 'overlay extent vs planning-safe').toBeGreaterThan(0.9);
});

test('the refined frame arrives less than 150 ms after the interaction ends (real GPU)', async ({ page }, info) => {
  test.skip(info.project.name !== 'gpu', 'a time budget only means something on a real GPU');
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', nozerofill: '1' });
  const settle = await page.evaluate(async () => {
    const nv = (window as any).__nv;
    const host = (window as any).__cineHost();
    const gl = nv.gl as WebGL2RenderingContext;
    const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    const times: number[] = [];
    for (let k = 0; k < 4; k++) {
      await new Promise<void>(res => { let n = 0; const step = () => { nv.setRenderAzimuthElevation(100 + 2 * n, 20); if (++n < 30) requestAnimationFrame(step); else res(); }; requestAnimationFrame(step); });
      sync();
      const t0 = performance.now();
      nv.setRenderAzimuthElevation(200 + k, 20);
      await host.whenSettled();
      sync();
      times.push(performance.now() - t0);
    }
    return times;
  });
  expect(Math.min(...settle), `settle times ${settle.map(Math.round)}`).toBeLessThan(150);
  expect(Math.max(...settle.slice(1)), `settle times ${settle.map(Math.round)}`).toBeLessThan(150);
});
