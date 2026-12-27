// @vitest-environment node
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { activateCine, buildCineFragment, CINE_PROGRESSIVE_SAMPLES, deactivateCine, extraOverlaysHidden, getCineParams, getCineProgressive, getCineStatus, LOD_MOVING, LOD_SETTLE_MS, markCineVolumeDirty, setCineGateMask, setCineParams, setCineProgressive } from './cineProgram.ts';
import { fakeGl } from '../features/viewer/fakeGl.ts';
import { patchVolumeDepthShader } from './viewerDepth.ts';

const niivue = (file: string) => new URL(`../../node_modules/@niivue/niivue/${file}`, import.meta.url);

async function plainShader(): Promise<string> {
  const source = await readFile(niivue('src/shader-srcs.ts'), 'utf8');
  const shaders = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  return patchVolumeDepthShader(shaders.fragRenderShader);
}

test('the cinematic fragment wraps niivueMain with exactly one new main and keeps depth untouched', async () => {
  const frag = buildCineFragment(await plainShader());
  assert.equal(frag.split('void niivueMain() {').length, 2);
  assert.equal(frag.split('void main() {').length, 2);
  assert.match(frag, /void main\(\) \{[\s\S]*if \(!skipNii\) niivueMain\(\);\s*else \{ fColor = vec4\(0\.0\); if \(tissueBg\) gl_FragDepth = 1\.0; \}/);
  // gl_FragDepth is written by niivueMain alone (planning-safe parity of tract occlusion), except under a tissue preset.
  const ours = frag.slice(frag.lastIndexOf('void main() {'));
  const depthWrites = ours.split('\n').filter(l => l.includes('gl_FragDepth'));
  assert.equal(depthWrites.length, 2);
  for (const l of depthWrites) assert.match(l, /if \(tissueBg( \|\| volOn)?\)/);
  assert.match(frag, /if \(meridianDrs\.z > 0\.0\) discard;/);
  assert.match(ours, /else if \(meridianSampleIndex > 0\) sp \+= deltaStep \* abs\(ran\);/);
  assert.match(ours, /meridianHD\.z > 0\.5 && \(\(inBg && tissueBg\) \|\| inVol\)/);
  assert.match(ours, /if \(c\.a > 0\.004\) \{\s*vec4 g = texture\(meridianGrad, sp\.xyz\);/);
  assert.doesNotMatch(frag, /meridianStepShadow/);
  assert.match(frag, /meridianIndirectGI\(/);
  assert.match(frag, /meridianLinearAccum\(/);
  assert.match(frag, /exp\(-0\.60 \* sum\)/);
  assert.match(frag, /const float rad = 0\.36;/);
  // Every sample is gated by NiiVue's baked occupancy, so nothing shows where planning-safe shows nothing,
  // except a layer that has a tissue preset: that gate is the preset's own transfer function.
  assert.match(ours, /bk\.a >= 0\.01/);
  assert.match(ours, /tissueBg \? meridianLayerColor\(0, pkT\.r\)\.a > 0\.0 : bk\.a >= 0\.01/);
  assert.match(ours, /ok\.a >= 0\.01/);
  // The original shader text is otherwise byte-identical: the only edits are the two fast-pass steps (they take the
  // empty-space jump), the background loop's stop for a depth-only frame, and the declarations before niivueMain.
  const plain = await plainShader();
  // The skip helpers sit right before meridianPlainMain (the original main); the wrapper after it becomes niivueMain.
  const skipStart = frag.indexOf('uniform bool meridianDepthOnly');
  const skipEnd = frag.indexOf('void meridianPlainMain() {');
  const noSkip = (frag.slice(0, skipStart) + frag.slice(skipEnd))
    .replace('colAcc.a > earlyTermination || meridianDepthOnly', 'colAcc.a > earlyTermination')
    .replace(/for \(float ks = meridianSkipSteps\(samplePos\.xyz, dir, deltaDirFast\.a, false, true, false, false\); ks > 0\.0; ks -= 1\.0\) samplePos \+= deltaDirFast;/, 'samplePos += deltaDirFast;')
    .replace(/for \(float ks = \(drawOpacity > 0\.0 \? 1\.0 : meridianSkipSteps\(samplePos\.xyz, dir, deltaDirFast\.a, true, false, false, false\)\); ks > 0\.0; ks -= 1\.0\) samplePos \+= deltaDirFast;/, 'samplePos += deltaDirFast;');
  const cineStart = noSkip.indexOf('\nuniform int meridianLook;');
  assert.ok(cineStart > 0);
  const blank = (t: string) => t.replace('void main() {', 'void niivueMain() {').replace(/\n{2,}/g, '\n');
  assert.equal(blank(noSkip.slice(0, cineStart)), blank(plain), 'niivueMain and everything before it is the plain shader, byte for byte');
});

test('volumetric overlays: own transfer function, one accumulator, per-layer material, unchanged background-only path', async () => {
  const frag = buildCineFragment(await plainShader());
  const ours = frag.slice(frag.lastIndexOf('void main() {'));
  // Per-layer material replaces the background-only uniform.
  assert.match(frag, /uniform vec4 meridianLayerMat\[4\];/);
  assert.doesNotMatch(frag, /meridianBgMat/);
  assert.match(ours, /meridianLayerMat\[0\]\.y/);
  assert.match(ours, /meridianLayerMat\[i\]\.y/);
  // A volumetric overlay is gated by its own TF alpha, never by NiiVue's baked overlay alpha, and uses its own normal.
  assert.match(ours, /vec4 c = meridianLayerColor\(i, pkT\[i\]\);\s*if \(c\.a <= 0\.0\) continue;/);
  assert.match(ours, /meridianPackNormal\(i, sp\.xyz, mag\)/);
  // The legacy overlay loop skips layers that have a preset (they would otherwise be drawn twice, as a binarised shell).
  assert.match(ours, /meridianLayerOpt\[i\]\.z > 0\.5\) continue;/);
  // One front-to-back accumulator with combined alpha 1 - prod(1 - a_i) and alpha-weighted colour.
  assert.match(ours, /vT \*= 1\.0 - c\.a;/);
  assert.match(ours, /float aS = 1\.0 - vT;/);
  assert.match(ours, /vSumRgb \/ vSumA \* aS/);
  // The background alpha keeps its single backOpacity factor only without volumetric overlays.
  assert.match(ours, /fColor\.a = volOn \? bgAcc\.a \/ 0\.95 : \(bgAcc\.a \/ 0\.95\) \* backOpacity;/);
  // The background fades as a whole (ghosting): its own accumulated alpha enters the accumulator scaled by its opacity.
  assert.match(ours, /float aEff = op0 \* \(nOwn - bgOwn\) \/ max\(1\.0 - op0 \* bgOwn, 1e-4\);/);
  // Mesh see-through: the volumetric rule only when volumetric layers are active, the plain one otherwise.
  assert.match(ours, /if \(volOn\) meshSeen = meridianMeshSeenVol\(/);
  assert.match(ours, /else meshSeen = meridianMeshSeen\(dBg, dOv,/);
  // Empty-space skipping counts volumetric overlays (brick alpha) wherever the march could draw one.
  assert.match(frag, /\(useVol && o\.a > 0\.0\)/);
});

test('background ghosting maths: the shared accumulator holds op * ownAlpha, and op = 1 is the plain per-sample alpha', () => {
  // The shader's per-sample update (aEff) written out: with transmittance chained 1 - aEff, the background alone
  // accumulates exactly op * bgOwn at every step (the plain path's final alpha * backOpacity), whatever the samples.
  for (const op of [1, 0.75, 0.3, 0.05]) {
    let own = 0;
    let t = 1;
    for (const raw of [0.1, 0.4, 0.05, 0.9, 0.3]) {
      const next = own + (1 - own) * raw;
      const aEff = op * (next - own) / Math.max(1 - op * own, 1e-4);
      own = next;
      t *= 1 - aEff;
      assert.ok(Math.abs((1 - t) - op * own) < 1e-9, `op ${op}`);
      if (op === 1) assert.ok(aEff >= 0 && aEff <= 1);
    }
  }
  // An overlay in front of the ghost: the combined sample alpha is 1 - prod(1 - a_i) and the colour alpha-weighted.
  const a = [0.5, 0.3];
  const aS = 1 - a.reduce((t, x) => t * (1 - x), 1);
  assert.ok(Math.abs(aS - 0.65) < 1e-12);
  const rgb = ([1, 0, 0].map((c, k) => (c * a[0] + [0, 1, 0][k] * a[1]) / (a[0] + a[1]) * aS));
  assert.ok(Math.abs(rgb[0] + rgb[1] - aS) < 1e-12);
});

test('a drifted NiiVue / viewerDepth shader fails loudly instead of compiling a wrong program', async () => {
  const plain = await plainShader();
  for (const [from, to] of [
    ['bool skipSample', 'bool skipSamp1e'],
    ['uniform float backOpacity;', 'uniform float backOpacity2;'],
    ['uniform vec2 renderDrawAmbientOcclusionXY;', 'uniform vec2 renderDrawAmbientOcclusionZ;'],
    ['uniform bool meridianOverlayHide;', 'uniform bool meridianOverlayShow;'],
    ['out vec4 fColor;', 'out vec4 fColour;'],
    ['ivec2 meridianFragPx(', 'ivec2 meridianFragPx2('],
  ]) {
    assert.ok(plain.includes(from), `fixture still has ${from}`);
    assert.throws(() => buildCineFragment(plain.replace(from, to)), /cine anchor/, from);
  }
  assert.throws(() => buildCineFragment(plain.replace('void main() {', 'void main () {')), /cine anchor/);
  assert.throws(() => buildCineFragment(plain + '\nvoid niivueMain() {}'), /cine main anchor/);
  assert.throws(() => buildCineFragment(`${plain}\nvoid main() {}`), /cine main anchor/);
});

test('NiiVue 0.69.0 internals the cinematic program relies on are still there', async () => {
  const pkg = JSON.parse(await readFile(niivue('package.json'), 'utf8'));
  assert.equal(pkg.version, '0.69.0');
  const dist = await readFile(niivue('dist/index.js'), 'utf8');
  for (const token of [
    '  drawImage3D(', '  drawMesh3D(', '  refreshLayers(', '  mm2frac(', '  frac2mm(', '  colormap(lutName',
    'renderVolumeShader', 'img2RASstep', 'img2RASstart', 'dimsRAS', 'mm000', 'mm100', 'mm010', 'mm001',
    'gl.uniform1i(shader.uniforms.drawing, 7)', 'colormapNegative', 'colormapLabel',
  ]) assert.ok(dist.includes(token), token);
  // Units 11-15 are ours (bricks, TF, AO, value pack, gradient), rebound every frame. NiiVue touches them only
  // transiently, for grow-cut (its TEXTURE11..15_GC_* constants); anything else binding them would clobber the
  // cinematic textures.
  const named = [...dist.matchAll(/TEXTURE1[1-5]\w*/g)].map(m => m[0]);
  assert.ok(named.length > 0 && named.every(n => /^TEXTURE1[1-5]_GC_/.test(n)), `units 11-15 used outside grow-cut: ${named}`);
  assert.doesNotMatch(dist, /gl\.TEXTURE1[1-5]\b|TEXTURE0 \+ 1[1-5]\b/);
  // Overlays are merged into one baked texture (the reason overlay normals come from its alpha).
  assert.ok(dist.includes('TEXTURE2_OVERLAY_VOL'));
});

// --- host lifecycle against a recording GL --------------------------------------------------------
const lut = new Uint8ClampedArray(1024).fill(255);
const vol = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `${id}.nii.gz`, img: new Int16Array(24).map((_, i) => i), hdr: { datatypeCode: 4, scl_slope: 1, scl_inter: 0 },
  dimsRAS: [3, 2, 3, 4], img2RASstart: [0, 0, 0], img2RASstep: [1, 2, 6], cal_min: 0, cal_max: 23,
  colormap: 'gray', opacity: 1, colormapType: 0, mm000: 0, mm100: 1, mm010: 2, mm001: 3, ...over,
});

async function hostNv() {
  const gl = fakeGl();
  const source = await plainShader();
  const mk = (type: number, src: string) => ({ type, src });
  const program = { shaders: [mk(gl.VERTEX_SHADER, 'void main() {}'), mk(gl.FRAGMENT_SHADER, source)] };
  class Shader { program: any; uniforms = {}; constructor(_gl: unknown, v: string, f: string) { this.program = { shaders: [mk(gl.VERTEX_SHADER, v), mk(gl.FRAGMENT_SHADER, f)] }; } }
  const base = Object.assign(new Shader(gl, 'v', source), { program });
  const nv: any = {
    gl, volumes: [vol('bg'), vol('ov', { img: new Uint8Array(24).map((_, i) => i % 3) })],
    scene: { clipPlaneDepthAziElevs: [[2, 0, 0]] }, opts: { smoothDrawing: 0 },
    renderShader: base, renderVolumeShader: base, colormap: () => lut, mm2frac: () => [0, 0, 0],
    refreshLayers: () => {}, drawScene: () => {},
    volumeTexture: {}, overlayTexture: {},
    __meridianPatchShader: (s: unknown) => s,
  };
  return { gl, nv, base, host: () => nv.__meridianCine };
}

test('leaving the look frees the value pack and gradient; coming back rebuilds them', async () => {
  const { gl, nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  assert.equal(getCineStatus(nv).state, 'active');
  assert.ok(gl.live.size >= 3);
  deactivateCine(nv);
  assert.equal(gl.live.size, 0, 'textures leaked after deactivate');
  assert.equal(getCineStatus(nv).state, 'off');
  assert.equal(activateCine(nv), true);
  assert.ok(gl.live.size >= 3);
});

test('a transient state (no volumes, unsupported background) skips the frame without failing', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const volumes = nv.volumes;
  nv.volumes = [];
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  nv.volumes = [vol('rgb', { hdr: { datatypeCode: 2304 } })];
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  nv.volumes = volumes;
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  assert.equal(getCineStatus(nv).layers, 2);
});

test('a real failure falls back, is not retried on the same volumes, and is retried once they change', async () => {
  const { gl, nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const errors: unknown[][] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    gl.state.failOn = 'drawArrays';
    nv.volumes[1].cal_max = 40; // a window change rewrites that channel on the next frame
    nv.__meridianCine.prepare();
    assert.equal(getCineStatus(nv).state, 'fallback');
    assert.match(getCineStatus(nv).reason ?? '', /drawArrays/);
    assert.equal(gl.live.size, 0);
    const before = gl.counts.drawArrays;
    assert.equal(activateCine(nv), false, 'same volumes: no retry');
    assert.equal(gl.counts.drawArrays, before);
    nv.volumes = [vol('bg2'), vol('ov2', { img: new Uint8Array(24).map((_, i) => i % 3) })];
    gl.state.failOn = null;
    assert.equal(activateCine(nv), true, 'new volume set: retried');
    assert.equal(getCineStatus(nv).state, 'active');
  } finally {
    console.error = log;
  }
  assert.equal(errors.length, 1, 'logged once');
});

test('the cinematic shader shades the clip-plane cut face and has no clip fallback', async () => {
  const frag = buildCineFragment(await plainShader());
  assert.ok(frag.includes('meridianCutNormal') && frag.includes('cutFace'));
  const src = await readFile(new URL('./cineProgram.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('clip plane active'));
});

test('features the recolour pass does not draw keep NiiVue colour for that frame, with a reason', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  nv.scene.clipPlaneDepthAziElevs = [[0.3, 0, 0]];
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  assert.equal(getCineStatus(nv).reason, null, 'a clip plane keeps the cinematic look');
  nv.scene.clipPlaneDepthAziElevs = [[2, 0, 0]];
  nv.opts.smoothDrawing = 0.5;
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).reason, 'smooth drawing active');
  nv.opts.smoothDrawing = 0;
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).reason, null);
});

test('NiiVue layer refreshes (setOpacity, addMesh) never repack; an in-place voxel edit repacks only its volume', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const tex = host.textures;
  // updateGLVolume, which setOpacity / addMesh / sorting end in, refreshes every layer.
  const updateGLVolume = () => nv.volumes.forEach((v: unknown, i: number) => nv.refreshLayers(v, i));
  host.prepare();
  const writes = tex.stats.channelWrites.length;
  const bricks = tex.stats.brickBuilds;
  nv.volumes[1].opacity = 0.5; // setOpacity
  updateGLVolume();
  host.prepare();
  updateGLVolume(); // addMesh
  host.prepare();
  assert.deepEqual(tex.stats.channelWrites.slice(writes), []);
  assert.equal(tex.stats.brickBuilds, bricks + 1, 'the opacity change re-baked NiiVue textures: bricks rebuild once; the no-op addMesh refresh does not');
  markCineVolumeDirty(nv, nv.volumes[1]); // resection carve, peel, ...
  host.prepare();
  assert.deepEqual(tex.stats.channelWrites.slice(writes), [1]);
  // A live-registration affine moves the layer without touching voxels: its key changes.
  nv.volumes[1].matRAS = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  updateGLVolume();
  host.prepare();
  assert.deepEqual(tex.stats.channelWrites.slice(writes), [1, 1]);
});

test('a refresh that changes nothing leaves bricks, textures and AO alone (tract edit, mesh add)', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const tex = host.textures;
  host.prepare();
  const s0 = { writes: tex.stats.channelWrites.length, bricks: tex.stats.brickBuilds, ao: tex.stats.aoBakes, grad: tex.stats.gradientPasses };
  for (let i = 0; i < 20; i++) {
    nv.volumes.forEach((v: unknown, k: number) => nv.refreshLayers(v, k));
    assert.equal(host.refreshed, false);
    host.prepare();
  }
  assert.deepEqual({ writes: tex.stats.channelWrites.length, bricks: tex.stats.brickBuilds, ao: tex.stats.aoBakes, grad: tex.stats.gradientPasses }, s0);
  // What the baked textures are built from still invalidates: a new buffer, a window, a layer's grid.
  nv.volumes[1].img = new Uint8Array(24).map((_, i) => i % 5);
  nv.refreshLayers(nv.volumes[1], 1);
  assert.equal(host.refreshed, true);
  host.prepare();
  assert.equal(tex.stats.brickBuilds, s0.bricks + 1);
  nv.volumes[0].cal_max = 30;
  nv.refreshLayers(nv.volumes[0], 0);
  assert.equal(host.refreshed, true);
});

test('an opacity change defers the AO re-bake and the debounce fires', async () => {
  const { nv } = await hostNv();
  let draws = 0;
  nv.drawScene = () => { draws++; };
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const tex = host.textures;
  tex.aoDelayMs = 20;
  host.prepare();
  assert.equal(tex.stats.aoBakes, 1);
  nv.volumes[1].opacity = 0.4;
  nv.volumes.forEach((v: unknown, i: number) => nv.refreshLayers(v, i));
  host.prepare();
  assert.equal(tex.stats.aoBakes, 1, 'deferred while the slider moves');
  await new Promise(r => setTimeout(r, 60));
  assert.ok(draws > 0, 'the deferred bake asked for a redraw');
  host.prepare();
  assert.equal(tex.stats.aoBakes, 2);
});

test('whenSettled waits for a deferred AO re-bake to complete', async () => {
  const { nv } = await hostNv();
  let bakesOnSettle = 0;
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const tex = host.textures;
  tex.aoDelayMs = 25;
  nv.drawScene = () => { host.prepare(); };
  host.prepare();
  assert.equal(tex.stats.aoBakes, 1);
  nv.volumes[1].opacity = 0.4;
  nv.volumes.forEach((v: unknown, i: number) => nv.refreshLayers(v, i));
  host.prepare();
  assert.equal(tex.stats.aoBakes, 1);
  assert.equal(tex.aoPending, true);
  let resolved = false;
  const p = host.whenSettled().then(() => { resolved = true; bakesOnSettle = tex.stats.aoBakes; });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(resolved, false, 'still waiting while AO rebake timer is pending');
  await p;
  assert.equal(resolved, true);
  assert.equal(tex.aoPending, false);
  assert.equal(bakesOnSettle, 2);
});

test('activating with nothing recolourable yet succeeds in a skip state and picks up a volume that appears later', async () => {
  const { nv } = await hostNv();
  const volumes = nv.volumes;
  nv.volumes = [];
  assert.equal(activateCine(nv), true);
  assert.notEqual(getCineStatus(nv).state, 'fallback');
  assert.equal(getCineStatus(nv).state, 'active');
  assert.match(getCineStatus(nv).reason ?? '', /no recolourable/);
  nv.volumes = [vol('rgb', { hdr: { datatypeCode: 2304 } })];
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  nv.volumes = volumes; // a supported set arrives, no re-apply
  nv.__meridianCine.prepare();
  assert.equal(getCineStatus(nv).state, 'active');
  assert.equal(getCineStatus(nv).reason, null);
  assert.equal(getCineStatus(nv).layers, 2);
});

test('refreshes while the look is off are not remembered (no references to closed volumes)', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  deactivateCine(nv);
  markCineVolumeDirty(nv, nv.volumes[1]);
  assert.equal((nv.__meridianCine as any).dirty.size, 0);
  assert.equal(activateCine(nv), true);
  markCineVolumeDirty(nv, nv.volumes[1]);
  assert.equal((nv.__meridianCine as any).dirty.size, 1);
  deactivateCine(nv);
  assert.equal((nv.__meridianCine as any).dirty.size, 0);
});


test('a carve box merges per volume, unknown wins, and a boxed edit repacks and re-gradients only that region', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { nv } = await hostNv();
    assert.equal(activateCine(nv), true);
    const host = nv.__meridianCine;
    const tex = host.textures;
    host.prepare();
    const bg = nv.volumes[0];
    const dirty = host.dirty as Map<unknown, unknown>;
    markCineVolumeDirty(nv, bg, { min: [0, 0, 0], max: [1, 0, 0] });
    markCineVolumeDirty(nv, bg, { min: [1, 1, 1], max: [2, 1, 2] });
    assert.deepEqual(dirty.get(bg), { min: [0, 0, 0], max: [2, 1, 2] });
    markCineVolumeDirty(nv, bg); // unknown wins ...
    markCineVolumeDirty(nv, bg, { min: [0, 0, 0], max: [0, 0, 0] });
    assert.equal(dirty.get(bg), null); // ... and stays until consumed
    host.prepare();
    assert.equal(tex.stats.partialWrites, 0, 'unknown box: full repack');
    markCineVolumeDirty(nv, bg, { min: [1, 0, 1], max: [1, 0, 1] });
    assert.equal(host.moving, true, 'a stroke draws the coarse frame');
    host.prepare();
    assert.equal(tex.stats.partialWrites, 1);
    assert.equal(tex.stats.partialGradients, 1);
    vi.advanceTimersByTime(300);
    assert.equal(host.moving, false, 'refined frame after the strokes pause');
    setCineParams(nv, { hd: 0 });
    markCineVolumeDirty(nv, bg, { min: [1, 0, 1], max: [1, 0, 1] });
    assert.equal(host.moving, false, 'LOD off: never coarse');
  } finally {
    vi.useRealTimers();
  }
});

// --- HD sampling and the interactive level of detail ------------------------------------------------------
function recordUniforms(gl: any) {
  const calls: Array<[string, ...number[]]> = [];
  gl.getUniformLocation = (_p: unknown, name: string) => name;
  for (const k of ['uniform1i', 'uniform1f', 'uniform2f', 'uniform4f']) gl[k] = (name: string, ...v: number[]) => { calls.push([name, ...v]); };
  const last = (name: string) => [...calls].reverse().find(c => c[0] === name)?.slice(1);
  return { calls, last };
}

test('setCineParams clamps the HD controls', async () => {
  const { nv } = await hostNv();
  activateCine(nv);
  setCineParams(nv, { hd: 0.4, oversample: 9 });
  assert.equal(getCineParams(nv).hd, 0);
  assert.equal(getCineParams(nv).oversample, 4);
  setCineParams(nv, { hd: 3, oversample: 0 });
  assert.equal(getCineParams(nv).hd, 1);
  assert.equal(getCineParams(nv).oversample, 1);
  setCineParams(nv, { oversample: NaN });
  assert.equal(getCineParams(nv).oversample, 1, 'a non-number keeps the value');
  setCineParams(nv, { tissue: 1 });
  assert.equal(getCineParams(nv).tissue, 1);
  setCineParams(nv, { tissue: 7 });
  assert.equal(getCineParams(nv).tissue, 1, 'clamped to 0/1');
  setCineParams(nv, { tissue: 0 });
  assert.equal(getCineParams(nv).tissue, 0);
});

test('a changed view draws the coarse frame, then one refined frame once the view has been still', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { gl, nv } = await hostNv();
    let draws = 0;
    nv.drawScene = () => { draws++; nv.__meridianCine.prepare(); nv.__meridianCine.bindUniforms(); };
    const u = recordUniforms(gl);
    assert.equal(activateCine(nv), true);
    const host = nv.__meridianCine;
    // The first frame, and any frame of an unchanged view, is the refined one: step 1/2 (oversample 2), tricubic on.
    host.prepare(); host.bindUniforms();
    assert.deepEqual(u.last('meridianHD'), [0.5, 0, 1, 1]);
    assert.equal(host.moving, false);
    // Dragging: a changed azimuth is a coarse frame (coarser steps and fast pass, trilinear), same jitter.
    nv.scene.renderAzimuth = 10; host.prepare(); host.bindUniforms();
    assert.deepEqual(u.last('meridianHD'), [LOD_MOVING.step, LOD_MOVING.fast, 0, 1]);
    assert.equal(host.moving, true);
    nv.scene.renderAzimuth = 12; host.prepare(); host.bindUniforms();
    assert.equal(host.lodStats.refines, 0);
    // Not yet: the view has to be still for LOD_SETTLE_MS, and longer than a frame while frames are slow.
    vi.advanceTimersByTime(LOD_SETTLE_MS - 5);
    assert.equal(draws, 0);
    const settled = host.whenSettled();
    vi.advanceTimersByTime(60);
    await settled;
    assert.equal(draws, 1, 'exactly one refine frame');
    assert.equal(host.moving, false);
    assert.deepEqual(u.last('meridianHD'), [0.5, 0, 1, 1]);
    assert.equal(host.lodStats.refines, 1);
    // A zoom, a pan, a resize and a clip plane are view changes too.
    for (const change of [
      () => { nv.scene.volScaleMultiplier = 1.4; }, () => { nv.scene.pan2Dxyzmm = [1, 0, 0, 1]; },
      () => { nv.scene.renderElevation = 33; }, () => { (gl as any).canvas = { width: 100, height: 80 }; },
    ]) {
      change(); host.prepare(); host.bindUniforms();
      assert.equal(host.moving, true);
      vi.advanceTimersByTime(150);
      assert.equal(host.moving, false);
    }
  } finally {
    vi.useRealTimers();
  }
});

test('slow frames while dragging do not trigger a refine in the middle of the drag', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { nv } = await hostNv();
    activateCine(nv);
    const host = nv.__meridianCine;
    host.prepare();
    // A drag whose frames take 60 ms each: the next change comes after the plain settle delay.
    for (let i = 1; i <= 6; i++) {
      nv.scene.renderAzimuth = i; host.prepare(); host.bindUniforms();
      vi.advanceTimersByTime(60);
    }
    assert.equal(host.lodStats.refines, 0, 'refined while still dragging');
    assert.equal(host.moving, true);
    vi.advanceTimersByTime(130);
    assert.equal(host.moving, false);
    assert.equal(host.lodStats.refines, 1, 'one refine, after the drag');
  } finally {
    vi.useRealTimers();
  }
});

test('hd off is the plain look: one voxel step, trilinear, the old jitter, never a level of detail', async () => {
  const { gl, nv } = await hostNv();
  const u = recordUniforms(gl);
  activateCine(nv, { hd: 0 });
  const host = nv.__meridianCine;
  host.prepare(); host.bindUniforms();
  assert.deepEqual(u.last('meridianHD'), [1, 0, 0, 0]);
  nv.scene.renderAzimuth = 50; host.prepare(); host.bindUniforms();
  assert.equal(host.moving, false);
  assert.deepEqual(u.last('meridianHD'), [1, 0, 0, 0]);
});

test('a waiter is released when the look is left before the refine timer fires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { nv } = await hostNv();
    activateCine(nv);
    const host = nv.__meridianCine;
    host.prepare();
    nv.scene.renderAzimuth = 5; host.prepare();
    const settled = host.whenSettled();
    // the look goes inactive without deactivate() clearing the timer (a fallback state)
    host.status = { ...host.status, state: 'fallback' };
    vi.advanceTimersByTime(500);
    await settled;
  } finally {
    vi.useRealTimers();
  }
});

test('leaving the look cancels a pending refine and releases a waiter', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { nv } = await hostNv();
    let draws = 0;
    nv.drawScene = () => { draws++; };
    activateCine(nv);
    const host = nv.__meridianCine;
    host.prepare();
    nv.scene.renderAzimuth = 5; host.prepare();
    const settled = host.whenSettled();
    deactivateCine(nv);
    await settled;
    vi.advanceTimersByTime(500);
    assert.equal(draws, 0, 'no draw after the look was left');
  } finally {
    vi.useRealTimers();
  }
});

test('the empty-space bricks are built once, rebuilt when NiiVue re-bakes a layer, and never fail the look', async () => {
  const { gl, nv } = await hostNv();
  const u = recordUniforms(gl);
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const tex = host.textures;
  host.prepare(); host.bindUniforms();
  assert.equal(tex.stats.brickBuilds, 1);
  assert.deepEqual(u.last('meridianBrickOn'), [1]);
  host.prepare();
  assert.equal(tex.stats.brickBuilds, 1, 'not rebuilt per frame');
  nv.refreshLayers(nv.volumes[1], 1);
  host.prepare(); host.bindUniforms();
  assert.equal(tex.stats.brickBuilds, 1, 'a refresh that changed nothing keeps them');
  nv.volumes[1].opacity = 0.6;
  nv.refreshLayers(nv.volumes[1], 1);
  host.prepare(); host.bindUniforms();
  assert.equal(tex.stats.brickBuilds, 2, 'a re-baked layer rebuilds them');
  // A recolour frame takes niivueMain's depth only; a frame that falls back to NiiVue's colour needs all of
  // it and never skips with stale bricks.
  assert.deepEqual(u.last('meridianDepthOnly'), [1]);
  nv.opts.smoothDrawing = 0.5;
  host.prepare(); host.bindUniforms();
  assert.deepEqual(u.last('meridianBrickOn'), [0]);
  assert.deepEqual(u.last('meridianDepthOnly'), [0]);
  nv.opts.smoothDrawing = 0;
  host.prepare(); host.bindUniforms();
  assert.deepEqual(u.last('meridianDepthOnly'), [1]);
  setCineParams(nv, { hd: 0 });
  host.prepare(); host.bindUniforms();
  assert.deepEqual(u.last('meridianDepthOnly'), [0], 'the plain look keeps NiiVue colour loop');
  setCineParams(nv, { hd: 1 });
  nv.scene.clipPlaneDepthAziElevs = [[2, 0, 0]];
  // No baked texture, or a GL problem, only costs speed: the look stays on, without skipping.
  const log = console.error;
  console.error = () => {};
  try {
    nv.volumes[1].opacity = 0.7; // a re-bake
    nv.refreshLayers(nv.volumes[1], 1);
    nv.overlayTexture = null;
    host.prepare(); host.bindUniforms();
    assert.equal(getCineStatus(nv).state, 'active');
    assert.deepEqual(u.last('meridianBrickOn'), [0]);
  } finally {
    console.error = log;
  }
  host.bricksEnabled = false;
  nv.overlayTexture = {};
  nv.refreshLayers(nv.volumes[1], 1);
  const builds = tex.stats.brickBuilds;
  host.prepare(); host.bindUniforms();
  assert.equal(tex.stats.brickBuilds, builds);
  assert.deepEqual(u.last('meridianBrickOn'), [0]);
});

test('a drifted raycast shader falls back to planning-safe with the failure reported, not a broken frame', async () => {
  const { nv, base } = await hostNv();
  base.program.shaders[1].src = base.program.shaders[1].src.replace('void main() {', 'void main2() {');
  const log = console.error;
  console.error = () => {};
  try {
    assert.equal(activateCine(nv), false);
  } finally {
    console.error = log;
  }
  assert.equal(getCineStatus(nv).state, 'fallback');
  assert.match(getCineStatus(nv).reason ?? '', /Unsupported NiiVue raycast shader/);
  assert.equal(nv.renderShader, base, 'NiiVue native shader stays in place');
  assert.equal(nv.renderVolumeShader, base);
});

test('a failed AO bake zeroes ao/shadow and keeps the look active', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv, { ao: 1, shadow: 0.5 }), true);
  const host = nv.__meridianCine;
  host.textures.ensureAO = () => { throw new Error('ao boom'); };
  const log = console.error;
  console.error = () => {};
  try { host.prepare(); } finally { console.error = log; }
  assert.equal(getCineStatus(nv).state, 'active');
  assert.equal(getCineParams(nv).ao, 0);
  assert.equal(getCineParams(nv).shadow, 0);
  assert.equal(getCineStatus(nv).aoFailed, true, 'the UI greys out the AO / shadow sliders');
  deactivateCine(nv);
  assert.equal(activateCine(nv), true);
  host.prepare();
  assert.equal(getCineStatus(nv).aoFailed, false, 'leaving the look clears the flag');
});

test('a failed AO bake is not retried every frame (even when a layer is gated)', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv, { ao: 1, shadow: 0.5 }), true);
  const host = nv.__meridianCine;
  let calls = 0;
  host.textures.ensureAO = () => { calls++; throw new Error('ao boom'); };
  const log = console.error;
  console.error = () => {};
  try {
    host.prepare();
    assert.equal(calls, 1);
    host.params.ao = 1; // e.g. a gated layer (or a slider write) would re-enter the bake branch
    host.prepare();
    host.prepare();
  } finally { console.error = log; }
  assert.equal(calls, 1, 'the bake is not attempted again until the look is re-activated');
});

test('a clear reaches the GPU mask source while cinematic is inactive; a mask is ignored', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  const calls: unknown[][] = [];
  host.setGateMask = (...a: unknown[]) => { calls.push(a); };
  deactivateCine(nv);
  setCineGateMask(nv, { img: new Uint8Array(1) });
  assert.equal(calls.length, 0, 'a mask is not applied while inactive');
  setCineGateMask(nv, null);
  assert.deepEqual(calls, [[null]], 'the clear drops the host mask source');
});

// --- extraOverlaysHidden: the baked overlay colour is hidden only when every extra overlay is drawn as glass ---
test('extraOverlaysHidden is false without a glass set', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  const b = { id: 'b', opacity: 1 };
  assert.equal(extraOverlaysHidden([bg, a, b], new Set([a]), null), false);
});

test('extraOverlaysHidden is false when there are no extra overlays', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  assert.equal(extraOverlaysHidden([bg, a], new Set([a]), new Set([a])), false);
});

test('extraOverlaysHidden is true when the one extra visible overlay is drawn as glass', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  const b = { id: 'b', opacity: 1 };
  assert.equal(extraOverlaysHidden([bg, a, b], new Set([a]), new Set([b])), true);
});

test('extraOverlaysHidden is false when only one of two extra overlays is drawn as glass', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  const b = { id: 'b', opacity: 1 };
  const c = { id: 'c', opacity: 1 };
  assert.equal(extraOverlaysHidden([bg, a, b, c], new Set([a]), new Set([b])), false);
});

test('extraOverlaysHidden ignores an extra overlay with opacity 0', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  const glassVol = { id: 'glass', opacity: 1 };
  const hiddenNonGlass = { id: 'off', opacity: 0 };
  assert.equal(extraOverlaysHidden([bg, a, glassVol, hiddenNonGlass], new Set([a]), new Set([glassVol])), true);
});

test('extraOverlaysHidden never counts the background (index 0)', () => {
  const bg = { id: 'bg', opacity: 1 };
  const a = { id: 'a', opacity: 1 };
  const b = { id: 'b', opacity: 1 };
  // bg is not in layerVolumes, but it is index 0: the only extra is b, which is in glass.
  assert.equal(extraOverlaysHidden([bg, a, b], new Set([a]), new Set([b])), true);
});

test('buildCineFragment gates baked overlay fallback on meridianHasExtra so suppressed glass layers do not glow', async () => {
  const frag = buildCineFragment(await plainShader());
  assert.match(frag, /\} else if \(meridianHasExtra && !meridianExtraHidden\) \{\s*ovSample = ok;/);
});

test('setCineProgressive and getCineProgressive toggle progressive accumulation mode', async () => {
  const { nv } = await hostNv();
  assert.equal(getCineProgressive(nv), false);
  assert.equal(activateCine(nv), true);
  assert.equal(getCineProgressive(nv), false);
  setCineProgressive(nv, true);
  assert.equal(getCineProgressive(nv), true);
  setCineProgressive(nv, false);
  assert.equal(getCineProgressive(nv), false);
});

test('boxed dirty edits during moving drag skip prepareBricks to eliminate main-thread stalls', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  host.prepare();
  const initialBricks = host.textures.stats.brickBuilds;

  // Boxed edit on background:
  const box = { min: [0, 0, 0], max: [1, 1, 1] } as any;
  markCineVolumeDirty(nv, nv.volumes[0], box);
  assert.equal(host.moving, true);
  host.prepare();
  // While moving, prepareBricks was skipped:
  assert.equal(host.textures.stats.brickBuilds, initialBricks);

  // Once settled (moving = false):
  host.lod.moving = false;
  host.prepare();
  assert.equal(host.textures.stats.brickBuilds, initialBricks + 1);
});

test('progressive accumulation advances sample count and cleans up on deactivate', async () => {
  const { gl, nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  setCineProgressive(nv, true);
  const host = nv.__meridianCine;
  host.prepare();
  host.bindUniforms();
  // Simulate frame render and verify
  gl.drawingBufferWidth = 256;
  gl.drawingBufferHeight = 256;
  host.verify();
  assert.equal(getCineStatus(nv).sample, 1);
  assert.equal(getCineStatus(nv).maxSamples, CINE_PROGRESSIVE_SAMPLES);
  assert.equal(getCineStatus(nv).converged, false);
  deactivateCine(nv);
  assert.equal(gl.live.size, 0, 'all textures including accumTex freed on deactivate');
});

test('setCineProgressive before WebGL context attaches persists via __meridianProgressive', async () => {
  const mockNv: any = {};
  setCineProgressive(mockNv, true);
  assert.equal(getCineProgressive(mockNv), true);
  assert.equal(mockNv.__meridianProgressive, true);
  setCineProgressive(mockNv, false);
  assert.equal(getCineProgressive(mockNv), false);
  assert.equal(mockNv.__meridianProgressive, false);
});

test('progressive path tracing enabled before activate accumulates to 12 samples and converges', async () => {
  assert.equal(CINE_PROGRESSIVE_SAMPLES, 12);
  assert.deepEqual(LOD_MOVING, { step: 1.15, fast: 2.0 });
  const { gl, nv } = await hostNv();
  // Call setCineProgressive before activateCine
  setCineProgressive(nv, true);
  assert.equal(getCineProgressive(nv), true);
  assert.equal(activateCine(nv), true);

  const host = nv.__meridianCine;
  assert.equal(host.progressiveEnabled, true);

  let status = getCineStatus(nv);
  assert.equal(status.state, 'active');
  assert.equal(status.sample, 1);
  assert.equal(status.maxSamples, CINE_PROGRESSIVE_SAMPLES);
  assert.equal(status.converged, false);

  gl.drawingBufferWidth = 256;
  gl.drawingBufferHeight = 256;

  // Advance progressive samples up to CINE_PROGRESSIVE_SAMPLES (12)
  for (let s = 1; s <= CINE_PROGRESSIVE_SAMPLES; s++) {
    (host as any).sampleIndex = s - 1;
    host.prepare();
    host.bindUniforms();
    host.verify();
    status = getCineStatus(nv);
    if (s === 1 || s % 2 === 0 || s === CINE_PROGRESSIVE_SAMPLES) {
      assert.equal(status.sample, s);
      assert.equal(status.converged, s >= CINE_PROGRESSIVE_SAMPLES);
    }
  }

  assert.equal(status.sample, CINE_PROGRESSIVE_SAMPLES);
  assert.equal(status.converged, true);

  // Mark moving resets progressive accumulation
  (host as any).markMoving();
  status = getCineStatus(nv);
  assert.equal(status.sample, 1);
  assert.equal(status.converged, false);

  deactivateCine(nv);
  assert.equal(gl.live.size, 0, 'all textures including accumTex freed on deactivate');
});

test('inside-volume view still allows dynamicScale and progressive refinement', async () => {
  const { gl, nv } = await hostNv();
  (gl as any).canvas = { width: 200, height: 160, clientWidth: 100 }; // 2x Retina
  nv.__meridianInside = true;
  assert.equal(activateCine(nv), true);
  setCineProgressive(nv, true);
  const host = nv.__meridianCine;
  host.prepare();
  host.bindUniforms();
  assert.equal(host.dynamicScale(0), 0.5, 'Retina 1x CSS cap applies inside volume too');

  const texCalls: number[] = [];
  const origTexImage2D = gl.texImage2D;
  gl.texImage2D = (_target: number, _level: number, internalformat: number, ...rest: any[]) => {
    texCalls.push(internalformat);
    return origTexImage2D(_target, _level, internalformat, ...rest);
  };
  let copiedFromFbo = 0;
  host.verify({ lastPass: { width: 100, height: 80, float: true }, copyLastColor: () => { copiedFromFbo++; return true; } });
  assert.equal(copiedFromFbo, 1, 'verify copies directly from Dres FBO when lastPass is present');
  assert.ok(texCalls.includes(gl.RGBA16F), 'accumTex matches RGBA16F format of float Dres FBO');
  assert.equal(getCineStatus(nv).sample, 1);
  assert.equal(getCineStatus(nv).maxSamples, 12);
  deactivateCine(nv);
});

test('disabling progressive mode cleanly resets progressive status and redraws', async () => {
  const { gl, nv } = await hostNv();
  let drawn = 0;
  nv.drawScene = () => { drawn++; };
  assert.equal(activateCine(nv), true);
  setCineProgressive(nv, true);
  const host = nv.__meridianCine;
  host.prepare();
  host.bindUniforms();
  gl.drawingBufferWidth = 256;
  gl.drawingBufferHeight = 256;
  host.verify();

  let status = getCineStatus(nv);
  assert.equal(status.sample, 1);
  assert.equal(status.maxSamples, CINE_PROGRESSIVE_SAMPLES);
  assert.equal(status.converged, false);

  drawn = 0;
  setCineProgressive(nv, false);
  assert.equal(drawn, 1, 'nv.drawScene was called upon disabling');
  status = getCineStatus(nv);
  assert.equal(status.sample, undefined);
  assert.equal(status.maxSamples, undefined);
  assert.equal(status.converged, undefined);
  assert.equal(getCineProgressive(nv), false);

  deactivateCine(nv);
});

test('bindUniforms keeps full oversampling step on settled frames', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv, { hd: 1, oversample: 2 }), true);
  setCineProgressive(nv, true);
  const host = nv.__meridianCine;

  const uniformCalls: any[] = [];
  const origUniform4f = nv.gl.uniform4f;
  nv.gl.uniform4f = (loc: any, x: number, y: number, z: number, w: number) => {
    uniformCalls.push([x, y, z, w]);
    return origUniform4f?.(loc, x, y, z, w);
  };

  // sampleIndex = 0 (first frame, uses 1 / oversample = 0.5)
  host.prepare();
  host.bindUniforms();
  assert.deepEqual(uniformCalls[uniformCalls.length - 1], [0.5, 0, 1, 1]);

  // sampleIndex > 0 (subsequent progressive frames, preserves full oversampling = 0.5)
  (host as any).sampleIndex = 1;
  host.prepare();
  host.bindUniforms();
  assert.deepEqual(uniformCalls[uniformCalls.length - 1], [0.5, 0, 1, 1]);

  deactivateCine(nv);
});



// --- reduced-resolution moving frames and Retina 1x CSS cap (dynamicResolution.ts) ---------------------------
test('dynamicScale keeps 1x settled frames direct (null) and adapts moving frames cleanly', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { gl, nv } = await hostNv();
    (gl as any).canvas = { width: 100, height: 80, clientWidth: 100 }; // 1x display
    assert.equal(activateCine(nv), true);
    const host = nv.__meridianCine;
    host.prepare();
    assert.equal(host.dynamicScale(0), null, '1x settled frame is drawn straight into the tile');
    nv.scene.renderAzimuth = 10; host.prepare();
    assert.equal(host.moving, true);
    assert.equal(host.dynamicScale(1000), 1, 'a 1x gesture starts at 1');
    // Frames at the budget keep the scale; slow frames (30 ms apart) step it down to the floor, never below.
    assert.equal(host.dynamicScale(1016), 1);
    let t = 1016;
    for (let i = 0; i < 40; i++) { t += 30; host.dynamicScale(t); }
    assert.equal(host.dynamicScale(t + 30), 0.35);
    // A pause inside a gesture is not a frame period; a long one starts a new gesture at the initial scale.
    assert.equal(host.dynamicScale(t + 130), 0.35);
    assert.equal(host.dynamicScale(t + 1000), 1);
    // Very short gaps (a fast GPU) give the resolution back up to 1 on 1x displays.
    let s = 1;
    for (let i = 0; i < 30; i++) { t += 1000 + 5 * i; s = host.dynamicScale(t)!; }
    for (let i = 0; i < 60; i++) { t += 6; s = host.dynamicScale(t)!; }
    assert.equal(s, 1);
    // Back to settled: null again, and the next gesture starts over.
    vi.advanceTimersByTime(400);
    assert.equal(host.moving, false);
    assert.equal(host.dynamicScale(t + 2000), null);
    // Switches and pins.
    nv.scene.renderAzimuth = 20; host.prepare();
    host.dyn.fixed = 0.6;
    assert.equal(host.dynamicScale(t + 3000), 0.6);
    host.dyn.fixed = null; host.dyn.enabled = false;
    assert.equal(host.dynamicScale(t + 3016), null);
  } finally {
    vi.useRealTimers();
  }
});

test('dynamicScale caps HiDPI/Retina 3D raycasting at 1x CSS resolution for both settled and moving frames', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { gl, nv } = await hostNv();
    (gl as any).canvas = { width: 200, height: 160, clientWidth: 100 }; // 2x Retina display
    assert.equal(activateCine(nv), true);
    const host = nv.__meridianCine;
    host.prepare();
    assert.equal(host.dynamicScale(0), 0.5, '2x Retina settled frame caps 3D raycasting to 1x CSS (0.5)');
    nv.scene.renderAzimuth = 10; host.prepare();
    assert.equal(host.moving, true);
    assert.equal(host.dynamicScale(1000), 0.5, '2x moving gesture starts at 1x CSS cap (0.5)');
    let t = 1016;
    for (let i = 0; i < 40; i++) { t += 30; host.dynamicScale(t); }
    assert.equal(host.dynamicScale(t + 30), 0.35);
    assert.equal(host.dynamicScale(t + 1000), 0.5);
    // Fast GPU while moving climbs back up, capped at the 1x CSS ceiling (0.5), never full 2x.
    let s = 0.5;
    for (let i = 0; i < 30; i++) { t += 1000 + 5 * i; s = host.dynamicScale(t)!; }
    for (let i = 0; i < 60; i++) { t += 6; s = host.dynamicScale(t)!; }
    assert.equal(s, 0.5);
    vi.advanceTimersByTime(400);
    assert.equal(host.moving, false);
    assert.equal(host.dynamicScale(t + 2000), 0.5);
    // Tool frames on Retina stay at the 1x CSS cap by default.
    markCineVolumeDirty(nv, nv.volumes[0], { min: [1, 0, 1], max: [1, 0, 1] });
    host.prepare();
    assert.equal(host.dynamicScale(t + 2100), 0.5);
  } finally {
    vi.useRealTimers();
  }
});

test('a resection carve stroke is a moving frame: reduced scale, then the full frame', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const { nv } = await hostNv();
    assert.equal(activateCine(nv), true);
    const host = nv.__meridianCine;
    host.prepare();
    markCineVolumeDirty(nv, nv.volumes[0], { min: [1, 0, 1], max: [1, 0, 1] });
    host.prepare();
    assert.equal(host.moving, true);
    assert.equal(host.dynamicScale(0), null, 'tool frames stay full resolution by default');
    host.dyn.tool = true;
    assert.equal(host.dynamicScale(0), 1, 'a 1x display starts at 1');
    vi.advanceTimersByTime(400);
    assert.equal(host.dynamicScale(1000), null);
  } finally {
    vi.useRealTimers();
  }
});

test('a settled frame uses the offscreen target only when the settled switch is on', async () => {
  const { nv } = await hostNv();
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  host.prepare();
  assert.equal(host.dynamicScale(0), null);
  host.dyn.settled = true;
  assert.equal(host.dynamicScale(0), 1);
});

test('ROI drawing updates reset progressive accumulation immediately without camera motion', async () => {
  const { gl, nv } = await hostNv();
  setCineProgressive(nv, true);
  assert.equal(activateCine(nv), true);
  const host = nv.__meridianCine;
  gl.drawingBufferWidth = 256;
  gl.drawingBufferHeight = 256;
  nv.__meridianDrawRev = 1;
  nv.__meridianDrawn = false;
  nv.drawOpacity = 1;

  host.prepare();
  host.bindUniforms();
  host.verify();
  // Simulate several idle accumulation frames without moving the camera.
  host.sampleIndex = 5;
  host.prepare();
  assert.equal(host.sampleIndex, 5);

  // Drawing or showing an ROI bumps __meridianDrawRev / __meridianDrawn: progressive must reset to sample 0 immediately.
  nv.__meridianDrawRev = 2;
  nv.__meridianDrawn = true;
  host.prepare();
  assert.equal(host.sampleIndex, 0);
  host.bindUniforms();
  host.verify();
  assert.equal(getCineStatus(nv).sample, 1);
  assert.equal(getCineStatus(nv).converged, false);
});

test('the hull peel slider applies to every layer, mask-gated ones included; the mask gate keeps its rim', async () => {
  const frag = buildCineFragment(await plainShader());
  const peels = frag.match(/if \(meridianOptics\.z > 0\.0[^)]*\)/g) ?? [];
  assert.deepEqual(peels, ['if (meridianOptics.z > 0.0)', 'if (meridianOptics.z > 0.0)']);
  // Mask gate: soft edge below the cut, so the inside of the mask (field = 1) is never eroded.
  assert.match(frag, /smoothstep\(g\.w - 0\.1000, g\.w, texture\(meridianAO, p\)\.b\)/);
});
