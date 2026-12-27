// @vitest-environment node
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isBinaryMaskLayer, isBinaryImage, isDiscreteLayer, isDiscreteVolume, patchVolumeDepthShader, endoscopeMvp, nextZoomScale, installViewerDepth, copyProgramUniforms } from './viewerDepth.ts';

test('mask and network classification preserves anatomical interpolation', () => {
  for (const name of ['lesion.nii.gz', 'tumorcore.nii.gz', 'tumour_core.nii.gz', 'edema.nii.gz', 'necrosis.nii.gz']) {
    assert.equal(isBinaryMaskLayer(name), true, name);
    assert.equal(isDiscreteVolume(name), true, name);
  }
  assert.equal(isDiscreteVolume('TESTPARC_7networks_Default.nii.gz'), true);
  assert.equal(isDiscreteVolume('aparc+aseg.nii.gz'), true);
  assert.equal(isDiscreteVolume('sub-x_brain_mask.nii.gz'), true);
  assert.equal(isDiscreteVolume('roi.nii.gz'), true);
  assert.equal(isDiscreteVolume('sub-x_desc-preproc_T1w.nii.gz'), false);
  assert.equal(isDiscreteVolume('sub-x_dec.nii.gz'), false);
});

test('binary masks are detected from voxels regardless of filename', () => {
  assert.equal(isBinaryImage(new Uint8Array([0, 1, 1, 0])), true);
  assert.equal(isBinaryImage(new Float32Array([0, 255, 0])), true);
  assert.equal(isBinaryImage(new Uint8Array([0, 1, 2])), false);
  assert.equal(isBinaryImage(new Uint8Array([0, 0])), false);
  assert.equal(isDiscreteLayer({ name: 'hippocampus_L.nii.gz', img: new Uint8Array([0, 1]) }), true);
  assert.equal(isDiscreteLayer({ name: 'T1w.nii.gz', img: new Int16Array([0, 120, 340]) }), false);
});

test('all installed NiiVue volume variants preserve depth and shade masks without shading anatomy twice', async () => {
  const source = await readFile(new URL('../../node_modules/@niivue/niivue/src/shader-srcs.ts', import.meta.url), 'utf8');
  // This installed source is plain JS exports despite its .ts suffix. Evaluate
  // its template concatenation to test actual shader strings, not a file-wide match.
  const shaders = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  for (const key of ['fragRenderShader', 'fragRenderSliceShader', 'fragRenderGradientShader', 'fragRenderGradientValuesShader']) {
    const patched = patchVolumeDepthShader(shaders[key]);
    // Depth is NiiVue's native first hit at every opacity: no faded-background depth discard, no overlay depth exception.
    assert.doesNotMatch(patched, /gl_FragDepth = 1\.0;\s*\n\s*\/\/ Keep overlay depth/, key);
    assert.doesNotMatch(patched, /backOpacity < 1\.0/, key);
    assert.match(patched, /overFirstHit\.a < len && overFirstHit\.a < firstHit\.a\)/, key);
    // Mesh see-through composite: first-hit depths recorded, one wrapper main, depth still initialised to 1.
    assert.match(patched, /if \(meridianMeshOn && firstHit\.a < len\) meridianDBg = frac2ndc\(firstHit\.xyz\);/, key);
    assert.match(patched, /meridianDOv = frac2ndc\(overFirstHit\.xyz\);/, key);
    assert.match(patched, /uniform highp sampler2D meridianMeshColor;/, key);
    assert.match(patched, /uniform highp sampler2D meridianMeshDepth;/, key);
    assert.equal(patched.split('void main() {').length, 2, key);
    assert.match(patched, /void main\(\) \{\s*gl_FragDepth = 1\.0;\s*meridianPlainMain\(\);\s*meridianMeshApply\(\);\s*\}\s*$/, key);
    assert.match(patched, /!meridianOverlayHide && overFirstHit\.a < len/, key);
    assert.match(patched, /meridianDiscreteOverlay \? texelFetch\(overlay/, key);
    assert.match(patched, /meridianBackgroundDepth \? texelFetch\(volume/, key);
    assert.match(patched, /overFirstHit = samplePos - deltaDir/, key);
    assert.match(patched, /if \(meridianDiscreteOverlay && colorSample\.a >= 0\.01\)/, key);
    assert.match(patched, /colorSample\.rgb \*= meridianOverlayLight/, key);
    assert.match(patched, /if \(\(lenVox < 0\.5\) \|\| \(len > 3\.0\)\) \{ \/\/length limit for parallel rays\s+if \(meridianDrs\.z > 0\.0\) discard;/, key);
    if (key === 'fragRenderShader') {
      assert.match(patched, /if \(meridianBackgroundDepth && colorSample\.a >= 0\.01\)/);
      assert.match(patched, /colorSample\.rgb \*= meridianBackgroundLight/);
    }
    if (key.includes('Gradient')) {
      assert.doesNotMatch(patched, /colorSample\.rgb \*= meridianBackgroundLight/, 'native illuminated backgrounds retain their own lighting');
      // Lit presets must occlude exactly like the plain shader (C1): same alpha
      // threshold, first hit taken one step after the sample, no zero-alpha hits.
      assert.doesNotMatch(patched, /colorSample\.a >= 0\.0\)/, key);
      assert.match(patched, /if \(colorSample\.a >= 0\.01\) \{\s*vec4 grad/, key);
      assert.match(patched, /if \(firstHit\.a > len\) \{\s*firstHit = samplePos \+ deltaDir;\s*backNearest = firstHit\.a;/, key);
      assert.doesNotMatch(patched, /backNearest = min\(backNearest, samplePos\.a\)/, key);
    }
  }
  assert.throws(() => patchVolumeDepthShader('void main() {}'), /anchors changed/);
  // Every anchor the mesh composite relies on must be unique: a duplicated one would patch the wrong site.
  assert.throws(() => patchVolumeDepthShader(shaders.fragRenderShader.replace('void main() {', 'void main() {}\nvoid main() {')), /anchors changed/);
  // An upstream change to the gradient first-hit code must fail loudly, not silently
  // bring back the preset-dependent depth.
  const drifted = shaders.fragRenderGradientShader.replace('firstHit = samplePos;', 'firstHit = samplePos ;');
  assert.throws(() => patchVolumeDepthShader(drifted), /first-hit anchor changed/);
  const lenDrifted = shaders.fragRenderShader.replace('if ((lenVox < 0.5) || (len > 3.0)) {', 'if ((lenVox < 0.6) || (len > 3.0)) {');
  assert.throws(() => patchVolumeDepthShader(lenDrifted), /anchors changed/);
});

test('3D nearest-depth prepass is independent of mesh load order and skips X-ray repaint', () => {
  let depth = Infinity;
  let color = '';
  let writes = true;
  let drawDepth = true;
  let depthTest = true;
  let fiberDraws = 0;
  const gl: any = {
    DEPTH_TEST: 1, LEQUAL: 2, COLOR_WRITEMASK: 3, LINE_STRIP: 4, LINES: 5,
    drawElements: (mode: number, distance: number, _type: number, _offset: number) => {
      if (mode === 4) fiberDraws++;
      if (!depthTest || distance <= depth) {
        if (writes) depth = distance;
        if (drawDepth) color = String(distance);
      }
    },
    drawElementsInstanced: (_mode: number, distance: number) => {
      if (!depthTest || distance <= depth) {
        if (writes) depth = distance;
        if (drawDepth) color = 'instanced';
      }
    },
    getParameter: () => [drawDepth, drawDepth, drawDepth, drawDepth],
    colorMask: (value: boolean) => { drawDepth = value; },
    enable: () => { depthTest = true; },
    depthFunc: () => {},
    depthMask: (value: boolean) => { writes = value; },
  };
  const nv: any = {
    gl, opts: { meshXRay: 0.3 }, meshes: [], drawImage3D: () => {},
    drawMesh3D: () => {
      for (const mesh of nv.meshes) {
        // Reproduce NiiVue's state after a translucent surface.
        gl.depthMask(false);
        if (mesh.instanced) gl.drawElementsInstanced(0, mesh.distance, 0, 0, 1);
        else gl.drawElements(mesh.mode ?? 0, mesh.distance, 0, 0);
      }
    },
  };
  const originalMesh = nv.drawMesh3D;
  const originalElements = gl.drawElements;
  const originalInstanced = gl.drawElementsInstanced;
  installViewerDepth(nv);
  const wrapper = nv.drawMesh3D;
  installViewerDepth(nv);
  assert.equal(nv.drawMesh3D, wrapper, 'installation is idempotent');
  for (const meshes of [
    [{ distance: 3 }, { distance: 8 }],
    [{ distance: 8 }, { distance: 3 }],
    [{ distance: 8, instanced: true }, { distance: 3 }],
  ]) {
    depth = Infinity; color = ''; nv.meshes = meshes;
    nv.drawMesh3D(true, 1, null, null, null, false);
    assert.equal(depth, 3);
    assert.equal(color, '3');
    nv.drawMesh3D(false, 0.3, null, null, null, false);
    assert.equal(color, '3', 'X-ray pass must not repaint geometry behind the nearest hit');
  }
  depth = Infinity; color = ''; fiberDraws = 0;
  nv.meshes = [{ distance: 8 }, { distance: 3, mode: gl.LINE_STRIP }];
  nv.drawMesh3D(true, 1, null, null, null, false);
  assert.equal(color, '3');
  assert.equal(fiberDraws, 1, 'large tractograms must not be traversed twice');
  // A nearer visible voxel continues to occlude every mesh.
  depth = 2; color = 'lesion';
  nv.drawMesh3D(true, 1, null, null, null, false);
  assert.equal(color, 'lesion');
  nv.__meridianVoxelDepthDispose();
  assert.equal(nv.drawMesh3D, originalMesh);
  assert.equal(gl.drawElements, originalElements);
  assert.equal(gl.drawElementsInstanced, originalInstanced);
  nv.__meridianVoxelDepthDispose(); // repeated cleanup is safe
  installViewerDepth(nv);
  assert.notEqual(nv.drawMesh3D, originalMesh, 'a new installation works after cleanup');
  nv.__meridianVoxelDepthDispose();
});


test('shader replacement copies current scalar, vector, sampler, matrix and array element state', () => {
  const source = {} as WebGLProgram;
  const target = {} as WebGLProgram;
  const uploaded: Record<string, unknown> = {};
  const infos = [
    { name: 'backOpacity', size: 1, type: 1 },
    { name: 'overlays', size: 1, type: 1 },
    { name: 'texVox', size: 1, type: 2 },
    { name: 'volume', size: 1, type: 3 },
    { name: 'mvpMtx', size: 1, type: 4 },
    { name: 'clipPlanes[0]', size: 2, type: 5 },
  ];
  const values: Record<string, unknown> = {
    backOpacity: 0.7, overlays: 2, texVox: [48, 64, 80], volume: 0,
    mvpMtx: Array.from({ length: 16 }, (_, i) => i % 5 === 0 ? 1 : 0),
    'clipPlanes[0]': [1, 0, 0, -0.2], 'clipPlanes[1]': [0, 1, 0, -0.4],
  };
  let current: unknown;
  const gl: any = {
    FLOAT: 1, FLOAT_VEC3: 2, SAMPLER_3D: 3, FLOAT_MAT4: 4, FLOAT_VEC4: 5, ACTIVE_UNIFORMS: 6,
    useProgram: (program: unknown) => { current = program; },
    getProgramParameter: () => infos.length,
    getActiveUniform: (_program: unknown, index: number) => infos[index],
    getUniformLocation: (program: unknown, name: string) => ({ program, name }),
    getUniform: (program: unknown, location: any) => {
      assert.equal(program, source);
      return values[location.name];
    },
    uniform1f: (location: any, value: unknown) => { uploaded[location.name] = value; },
    uniform1i: (location: any, value: unknown) => { uploaded[location.name] = value; },
    uniform3fv: (location: any, value: unknown) => { uploaded[location.name] = value; },
    uniform4fv: (location: any, value: unknown) => { uploaded[location.name] = value; },
    uniformMatrix4fv: (location: any, transpose: boolean, value: unknown) => {
      assert.equal(transpose, false);
      uploaded[location.name] = value;
    },
  };
  copyProgramUniforms(gl, source, target);
  assert.equal(current, target);
  assert.deepEqual(uploaded, values, 'loaded scene state survives compilation without rebuilding volume textures');
});

test('glossy surfaces: excluded from prepass, 2D and the probe; drawn last, never writing depth', async () => {
  const { setGlassMeshes, setGlassOverlayHidden } = await import('./viewerDepth.ts');
  const drawn: { id: string; pass: string; depthWrite: boolean; cull: number; depthTest: boolean }[] = [];
  let writes = true;
  let cull = 0;
  let depthFunc = 0;
  let colorOn = true;
  const gl: any = {
    DEPTH_TEST: 1, LEQUAL: 2, ALWAYS: 7, FRONT: 20, BACK: 21, COLOR_WRITEMASK: 3, LINE_STRIP: 4, LINES: 5,
    drawElements: () => {},
    drawElementsInstanced: () => {},
    getParameter: () => [colorOn, colorOn, colorOn, colorOn],
    colorMask: (v: boolean) => { colorOn = v; },
    enable: () => {},
    depthFunc: (f: number) => { depthFunc = f; },
    depthMask: (v: boolean) => { writes = v; },
    cullFace: (m: number) => { cull = m; },
  };
  const nv: any = {
    gl, opts: { meshXRay: 0.2 }, meshes: [], drawImage3D: () => {},
    // NiiVue's drawMesh3D: culls BACK, draws each mesh (and, for opacity 1, enables depth writes).
    drawMesh3D: (isDepthTest: boolean, _a: number, _m: unknown, _mo: unknown, _n: unknown, is2D = false) => {
      gl.cullFace(gl.BACK);
      gl.depthFunc(isDepthTest ? gl.LEQUAL : gl.ALWAYS);
      for (const mesh of nv.meshes) {
        gl.depthMask(mesh.opacity >= 1);
        gl.drawElements(0, 3, 0, 0);
        drawn.push({ id: mesh.id, pass: is2D ? '2d' : colorOn ? 'color' : 'prepass', depthWrite: writes, cull, depthTest: depthFunc === gl.LEQUAL });
      }
    },
  };
  installViewerDepth(nv);
  const solid = { id: 'tract', opacity: 1, visible: true };
  const glass = { id: 'glass', opacity: 0.4, visible: true };
  const glassOpaque = { id: 'glass1', opacity: 1, visible: true };
  nv.meshes = [glass, solid, glassOpaque];
  setGlassMeshes(nv, [glass, glassOpaque]);

  nv.drawMesh3D(true, 1, null, null, null, false);
  const order = drawn.map(d => `${d.id}:${d.pass}`);
  assert.deepEqual(order.slice(0, 2), ['tract:prepass', 'tract:color'], 'glass never enters prepass or the opaque pass');
  assert.ok(order.slice(2).every(o => o.startsWith('glass')), 'glass is drawn after everything else');
  const glassDraws = drawn.slice(2);
  assert.ok(glassDraws.every(d => !d.depthWrite), 'glass never writes depth, even at opacity 1');
  assert.ok(glassDraws.every(d => !d.depthTest), 'glass ignores the volume depth (shows through the anatomy)');
  assert.deepEqual([...new Set(glassDraws.map(d => d.cull))], [gl.FRONT, gl.BACK], 'back faces first, then front faces');
  assert.equal(nv.meshes.length, 3, 'mesh list restored');
  assert.equal(nv.opts.meshXRay, 0.2);

  // The tract probe hides glass entirely.
  drawn.length = 0; nv.__meridianHideGlass = true;
  nv.drawMesh3D(true, 1, null, null, null, false);
  assert.ok(drawn.every(d => d.id === 'tract'), 'probe sees tracts only');
  nv.__meridianHideGlass = false;

  // 2D slices never see glass.
  drawn.length = 0;
  nv.drawMesh3D(true, 1, null, null, null, true);
  assert.deepEqual(drawn.map(d => d.id), ['tract']);
  assert.equal(drawn[0].pass, '2d');

  // Glass off: identical to before (single list, no extra passes).
  setGlassMeshes(nv, []);
  drawn.length = 0;
  nv.drawMesh3D(true, 1, null, null, null, false);
  // Opaque meshes: prepass + colour pass. The translucent one (opacity 0.4, e.g. the skin shell) skips the
  // prepass and is drawn last without writing depth, so tracts inside it stay visible.
  assert.deepEqual(drawn.map(d => `${d.id}:${d.pass}`), ['tract:prepass', 'glass1:prepass', 'tract:color', 'glass1:color', 'glass:color']);
  assert.equal(drawn[4].depthWrite, false, 'translucent surface never writes depth');
  assert.equal(drawn[4].depthTest, true, 'translucent surface is still depth-tested');

  // Uniform plumbing defaults leave planning-safe untouched.
  assert.equal(nv.__meridianOverlayHide, undefined);
  setGlassOverlayHidden(nv, true);
  assert.equal(nv.__meridianOverlayHide, true);
  nv.__meridianVoxelDepthDispose();
});

test('glass is depth-tested against tracts only: ALWAYS off tracts, LEQUAL on tract pixels (stencil)', async () => {
  const { setGlassMeshes } = await import('./viewerDepth.ts');
  const drawn: any[] = [];
  let stencilOn = false; let stencilRef = -1; let stencilFn = 0; let depthFunc = 0; let cull = 0; let cleared = false;
  const gl: any = {
    DEPTH_TEST: 1, LEQUAL: 2, ALWAYS: 7, EQUAL: 8, FRONT: 20, BACK: 21, COLOR_WRITEMASK: 3, LINE_STRIP: 4, LINES: 5,
    STENCIL_TEST: 30, STENCIL_BUFFER_BIT: 31, KEEP: 32, REPLACE: 33,
    getContextAttributes: () => ({ stencil: true }),
    drawElements: () => {}, drawElementsInstanced: () => {},
    getParameter: () => [true, true, true, true], colorMask: () => {},
    enable: (c: number) => { if (c === gl.STENCIL_TEST) stencilOn = true; },
    disable: (c: number) => { if (c === gl.STENCIL_TEST) stencilOn = false; },
    depthFunc: (f: number) => { depthFunc = f; }, depthMask: () => {}, cullFace: (m: number) => { cull = m; },
    stencilMask: () => {}, clearStencil: () => {}, clear: (b: number) => { if (b === gl.STENCIL_BUFFER_BIT) cleared = true; },
    stencilFunc: (f: number, ref: number) => { stencilFn = f; stencilRef = ref; }, stencilOp: () => {},
  };
  const nv: any = {
    gl, opts: { meshXRay: 0 }, meshes: [], drawImage3D: () => {},
    drawMesh3D: (isDepthTest: boolean) => {
      gl.cullFace(gl.BACK);
      gl.depthFunc(isDepthTest ? gl.LEQUAL : gl.ALWAYS);
      for (const mesh of nv.meshes) {
        gl.drawElements(0, 3, 0, 0);
        drawn.push({ id: mesh.id, stencil: stencilOn ? `${stencilFn === gl.ALWAYS ? 'mark' : 'eq'}${stencilRef}` : 'off', depthTest: depthFunc === gl.LEQUAL, cull });
      }
    },
  };
  installViewerDepth(nv);
  const tract = { id: 'tract', opacity: 1, visible: true, offsetPt0: [0] };
  const glass = { id: 'glass', opacity: 0.4, visible: true };
  nv.meshes = [tract, glass];
  setGlassMeshes(nv, [glass]);
  nv.drawMesh3D(true, 1, null, null, null, false);
  assert.ok(cleared, 'stencil cleared each frame');
  assert.deepEqual(drawn.map(d => `${d.id}:${d.stencil}:${d.depthTest ? 'leq' : 'always'}`), [
    'tract:off:leq', 'tract:mark1:leq',
    'glass:eq0:always', 'glass:eq1:leq', // back faces
    'glass:eq0:always', 'glass:eq1:leq', // front faces
  ]);
  assert.deepEqual([drawn[2].cull, drawn[4].cull], [gl.FRONT, gl.BACK]);
  assert.equal(stencilOn, false, 'stencil test off after the frame');

  // No glass: no stencil work at all.
  setGlassMeshes(nv, []); drawn.length = 0; cleared = false;
  nv.meshes = [tract];
  nv.drawMesh3D(true, 1, null, null, null, false);
  assert.ok(!cleared && drawn.every(d => d.stencil === 'off'));
  nv.__meridianVoxelDepthDispose();
});

test('glossy overlay-hide patches the shared tail and fail loudly on drift', async () => {
  const source = await readFile(new URL('../../node_modules/@niivue/niivue/src/shader-srcs.ts', import.meta.url), 'utf8');
  const shaders = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  for (const key of ['fragRenderShader', 'fragRenderSliceShader', 'fragRenderGradientShader', 'fragRenderGradientValuesShader']) {
    const patched = patchVolumeDepthShader(shaders[key]);
    assert.match(patched, /uniform bool meridianOverlayHide;/, key);
    assert.match(patched, /if \(!meridianOverlayHide\) \{\s*fColor\.rgb = mix\(fColor\.rgb, colAcc\.rgb, overMix\);\s*fColor\.a = max\(fColor\.a, colAcc\.a\);\s*\}/, key);
  }
  const drifted = shaders.fragRenderShader.replace('fColor.a = max(fColor.a, colAcc.a);', 'fColor.a = max(colAcc.a, fColor.a);');
  assert.throws(() => patchVolumeDepthShader(drifted), /overlay mix anchor changed/);
});

test('endoscope: the matrix is untouched while the eye plane is outside the box and the far plane grows once inside', () => {
  // scale 10: eye plane 18 from the pivot, near 0.1, far 80. Rigid model: identity rotation, z shifted by -18.
  const model = new Float32Array(16); model[0] = model[5] = model[10] = model[15] = 1; model[14] = -18;
  const mvp = Float32Array.from({ length: 16 }, (_, i) => i + 1);
  const outside = endoscopeMvp(mvp, model, [-10, -10, -10], [10, 10, 10], 10);
  assert.equal(outside.inside, false);
  assert.equal(outside.mvp, mvp);
  // Box half-extent 30 > 18: the eye plane is inside; far (80) already covers it, so unchanged.
  const near = endoscopeMvp(mvp, model, [-30, -30, -30], [30, 30, 30], 10);
  assert.equal(near.inside, true);
  assert.equal(near.mvp, mvp);
  // Huge box: far must reach the farthest corner (18 + 500) * 1.05, mapping it to depth -1 and near to +1.
  const big = endoscopeMvp(mvp, model, [-500, -500, -500], [500, 500, 500], 10);
  assert.equal(big.inside, true);
  const z = (eye: number) => big.mvp[10] * (eye + 18) + big.mvp[14];
  assert.ok(Math.abs(z(-0.1) - 1) < 1e-4);
  assert.ok(Math.abs(z(-518 * 1.05) + 1) < 1e-4);
  assert.deepEqual([big.mvp[0], big.mvp[1], big.mvp[3], big.mvp[15]], [1, 2, 4, 16]);
});

test('patched raycast shader starts rays through meridianRayStart and throws if the anchor drifts', async () => {
  const source = await readFile(new URL('../../node_modules/@niivue/niivue/src/shader-srcs.ts', import.meta.url), 'utf8');
  const frag = source.slice(source.indexOf('export const fragRenderShader'));
  assert.throws(() => patchVolumeDepthShader(frag.replace('vec3 start = vColor;', 'vec3 begin = vColor;')), /ray start anchors/);
});

test('wheel zoom is smooth, effectively unbounded and never non-finite', () => {
  assert.ok(nextZoomScale(1, -100) > 1 && nextZoomScale(1, 100) < 1);
  assert.equal(nextZoomScale(1e4, -150), 1e4);
  assert.equal(nextZoomScale(1, 1e9), nextZoomScale(1, 150));
  assert.equal(nextZoomScale(Infinity, -100), nextZoomScale(1, -100));
  assert.equal(nextZoomScale(NaN, -100), nextZoomScale(1, -100));
  assert.equal(nextZoomScale(2, NaN), 2);
  assert.equal(nextZoomScale(0.01, 150), 0.01);
  let z = 1;
  for (let i = 0; i < 100000; i++) z = nextZoomScale(z, -150);
  assert.ok(Number.isFinite(z) && z === 1e4);
});

test('picking uses NiiVue own matrix, not the endoscope far-extended one, so inside-volume rays match', async () => {
  const { getMvpFor3DPane } = await import('../components/resection/niivueAdapter.ts');
  const { unprojectMouseToRay } = await import('../components/resection/voxelMath.ts');
  const raw = new Float32Array(16); raw[0] = raw[5] = 0.01; raw[10] = 0.002; raw[15] = 1;
  const wide = Float32Array.from(raw); wide[10] = 0.0005; wide[14] = 0.3;
  const pane = { devLtwh: [0, 0, 100, 100], cssRect: { left: 0, top: 0, width: 100, height: 100 } } as any;
  const nv: any = { scene: {}, calculateMvpMatrix: () => [wide, null, null], __meridianRawMvp: () => [raw, null, null] };
  const picked = getMvpFor3DPane(nv, pane)!;
  assert.deepEqual(Array.from(picked), Array.from(raw));
  assert.deepEqual(unprojectMouseToRay(picked, pane.cssRect, 30, 60), unprojectMouseToRay(raw, pane.cssRect, 30, 60));
  assert.notDeepEqual(unprojectMouseToRay(wide, pane.cssRect, 30, 60), unprojectMouseToRay(raw, pane.cssRect, 30, 60));
});

test('wrappedDrawImage runs dynamic resolution inside the volume and forwards dres to cine.verify', () => {
  const verifiedArgs: unknown[] = [];
  let drawCount = 0;
  let n = 0;
  const fbo = { id: 'fbo' };
  const gl: any = {
    VIEWPORT: 1, DRAW_FRAMEBUFFER_BINDING: 2, DRAW_FRAMEBUFFER: 3, READ_FRAMEBUFFER_BINDING: 4, READ_FRAMEBUFFER: 5,
    SCISSOR_TEST: 6, COLOR_WRITEMASK: 7, DEPTH_WRITEMASK: 8, COLOR_CLEAR_VALUE: 9, DEPTH_CLEAR_VALUE: 10,
    CURRENT_PROGRAM: 11, VERTEX_ARRAY_BINDING: 12, ACTIVE_TEXTURE: 13, BLEND: 14, CULL_FACE: 15, DEPTH_TEST: 16,
    STENCIL_TEST: 17, BLEND_SRC_RGB: 18, BLEND_DST_RGB: 19, BLEND_SRC_ALPHA: 20, BLEND_DST_ALPHA: 21, DEPTH_FUNC: 22,
    TEXTURE_BINDING_2D: 23, TEXTURE0: 100, TEXTURE_2D: 24, RGBA16F: 25, RGBA: 26, HALF_FLOAT: 27,
    DEPTH_COMPONENT24: 28, DEPTH_COMPONENT: 29, UNSIGNED_INT: 30, COLOR_ATTACHMENT0: 31, DEPTH_ATTACHMENT: 32,
    FRAMEBUFFER_COMPLETE: 33, NO_ERROR: 0, LINK_STATUS: 34, VERTEX_SHADER: 35, FRAGMENT_SHADER: 36,
    NEAREST: 37, CLAMP_TO_EDGE: 38, TEXTURE_MIN_FILTER: 39, TEXTURE_MAG_FILTER: 40, TEXTURE_WRAP_S: 41, TEXTURE_WRAP_T: 42,
    COLOR_BUFFER_BIT: 1, DEPTH_BUFFER_BIT: 2, TRIANGLES: 4, ALWAYS: 519, ONE: 1, ONE_MINUS_SRC_ALPHA: 771, SRC_ALPHA: 770,
    LEQUAL: 515, BACK: 1029, FRONT: 1028,
    isContextLost: () => false,
    getParameter: (p: number) => {
      if (p === 1) return new Int32Array([0, 0, 200, 160]);
      if (p === 7) return [true, true, true, true];
      if (p === 9) return new Float32Array([0, 0, 0, 0]);
      if (p === 13) return 100;
      return null;
    },
    isEnabled: () => false,
    getExtension: () => ({}),
    createShader: () => ({ id: ++n }),
    shaderSource: () => {},
    compileShader: () => {},
    createProgram: () => ({ id: ++n }),
    attachShader: () => {},
    linkProgram: () => {},
    deleteShader: () => {},
    getProgramParameter: () => true,
    getUniformLocation: () => ({ id: ++n }),
    activeTexture: () => {},
    createTexture: () => ({ id: ++n }),
    bindTexture: () => {},
    texImage2D: () => {},
    texParameteri: () => {},
    createFramebuffer: () => fbo,
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => 33,
    getError: () => 0,
    disable: () => {},
    enable: () => {},
    cullFace: () => {},
    colorMask: () => {},
    depthMask: () => {},
    clearColor: () => {},
    clearDepth: () => {},
    viewport: () => {},
    clear: () => {},
    useProgram: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    uniform2i: () => {},
    uniform4f: () => {},
    uniformMatrix4fv: () => {},
    bindVertexArray: () => {},
    drawArrays: () => {},
    drawElements: () => {},
    drawElementsInstanced: () => {},
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    depthFunc: () => {},
    getAttachedShaders: () => [],
    deleteFramebuffer: () => {},
    deleteTexture: () => {},
    deleteProgram: () => {},
  };
  const renderShader: any = { program: { id: 'prog' }, uniforms: { meridianDrs: { id: 'drs' } }, use: () => {} };
  const nv: any = {
    gl, renderShader, opts: {}, volumes: [{ opacity: 1 }], meshes: [], uiData: {},
    __meridianInside: true,
    __meridianCine: {
      owns: (s: unknown) => s === renderShader,
      prepare: () => {},
      bindUniforms: () => {},
      dynamicScale: () => 0.5,
      verify: (dres: unknown) => verifiedArgs.push(dres),
      dispose: () => {},
    },
    drawImage3D: () => { drawCount++; },
    drawMesh3D: () => {},
    calculateMvpMatrix: () => [new Float32Array(16), new Float32Array(16), new Float32Array(16)],
  };
  installViewerDepth(nv);
  nv.drawImage3D(new Float32Array(16), new Float32Array(16));
  assert.equal(drawCount, 1);
  assert.equal(nv.__meridianDynRes.frames, 1, 'dres runs even when __meridianInside is true');
  assert.equal(verifiedArgs.length, 1);
  assert.equal(verifiedArgs[0], nv.__meridianDynRes);
  assert.deepEqual(nv.__meridianDynRes.lastPass, { width: 100, height: 80, float: true });
  nv.__meridianVoxelDepthDispose();
});

test('wrappedRefreshDrawing updates __meridianDrawn and __meridianDrawRev before synchronous drawScene', () => {
  const gl: any = {
    DEPTH_TEST: 1, LEQUAL: 2, COLOR_WRITEMASK: 3, TEXTURE0: 100, TEXTURE_2D: 24,
    RGBA16F: 25, RGBA: 26, HALF_FLOAT: 27, DEPTH_COMPONENT24: 28, DEPTH_COMPONENT: 29,
    UNSIGNED_INT: 30, COLOR_ATTACHMENT0: 31, DEPTH_ATTACHMENT: 32, FRAMEBUFFER_COMPLETE: 33,
    NEAREST: 37, CLAMP_TO_EDGE: 38, TEXTURE_MIN_FILTER: 39, TEXTURE_MAG_FILTER: 40,
    TEXTURE_WRAP_S: 41, TEXTURE_WRAP_T: 42,
    isContextLost: () => false,
    getParameter: (p: number) => p === 1 ? new Int32Array([0, 0, 200, 160]) : p === 7 ? [true, true, true, true] : p === 13 ? 100 : null,
    getExtension: () => ({}),
    createTexture: () => ({}), createFramebuffer: () => ({}),
    deleteTexture: () => {}, deleteFramebuffer: () => {},
    bindTexture: () => {}, bindFramebuffer: () => {}, texParameteri: () => {},
    texImage2D: () => {}, framebufferTexture2D: () => {}, checkFramebufferStatus: () => 33,
    drawElements: () => {}, drawElementsInstanced: () => {}, getAttachedShaders: () => [],
    activeTexture: () => {}, uniform1i: () => {}, uniform1f: () => {}, uniform4f: () => {},
  };
  const seen: Array<{ drawn: boolean; opacity: number; rev: number }> = [];
  const renderShader: any = { program: {}, uniforms: {}, use: () => {} };
  const nv: any = {
    gl,
    renderShader,
    __meridianCine: { owns: (s: unknown) => s === renderShader, prepare: () => {}, bindUniforms: () => {}, dynamicScale: () => null, verify: () => {}, dispose: () => {} },
    opts: {},
    volumes: [{ opacity: 1 }],
    meshes: [],
    uiData: {},
    drawOpacity: 1,
    drawBitmap: new Uint8Array([0, 0, 0, 0]),
    drawImage3D: () => {
      seen.push({ drawn: Boolean(nv.__meridianDrawn), opacity: nv.drawOpacity, rev: nv.__meridianDrawRev });
    },
    drawScene: () => {
      nv.drawImage3D(new Float32Array(16), new Float32Array(16));
    },
    refreshDrawing: (isForceRedraw = true) => {
      if (isForceRedraw) nv.drawScene();
    },
    drawMesh3D: () => {},
    calculateMvpMatrix: () => [new Float32Array(16), new Float32Array(16), new Float32Array(16)],
  };
  installViewerDepth(nv);

  // First refresh with blank bitmap: drawImage3D must immediately see blank state (drawOpacity temporarily 0).
  nv.refreshDrawing(true);
  assert.deepEqual(seen[0], { drawn: false, opacity: 0, rev: 1 });
  assert.equal(nv.drawOpacity, 1);

  // Adding ROI voxel and calling refreshDrawing(true) must update __meridianDrawn BEFORE drawScene runs.
  nv.drawBitmap[2] = 1;
  nv.refreshDrawing(true);
  assert.deepEqual(seen[1], { drawn: true, opacity: 1, rev: 2 });

  // Clearing ROI bitmap must immediately suppress 3D drawing on that very refreshDrawing call.
  nv.drawBitmap.fill(0);
  nv.refreshDrawing(true);
  assert.deepEqual(seen[2], { drawn: false, opacity: 0, rev: 3 });

  nv.__meridianVoxelDepthDispose();
});
