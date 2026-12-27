import { withUnlitMeshes } from '../features/viewer/meshLighting';
import { bindGlassCarve, disposeGlassCarve } from './glassCarve';
import { DynamicResolution } from './dynamicResolution';
import { MESH_COLOR_UNIT, MESH_DEPTH_UNIT, MeshPrepass, meshPrepassNeeded } from './meshPrepass';

/** Depth is written by the visible voxel raycast, never a smoothed proxy. */
export function isBinaryMaskLayer(path: string): boolean {
  return /lesion|tumou?r[_-]?core|oedema|edema|necros|necrotic|gliomoda[_-]enhancing/i.test(path);
}

export function isDiscreteVolume(name: string): boolean {
  return isBinaryMaskLayer(name) || /network|dseg|parcell|aseg|(?:^|[/_-])(?:roi|mask)(?:[/_.-]|$)/i.test(name);
}

/** True when every voxel is 0 or one shared nonzero value (any binary mask). */
export function isBinaryImage(img: ArrayLike<number> | undefined | null): boolean {
  if (!img || !img.length) return false;
  let label = 0;
  for (let i = 0; i < img.length; i++) {
    const v = img[i];
    if (v === 0) continue;
    if (label === 0) label = v;
    else if (v !== label) return false;
  }
  return label !== 0;
}

/** Name heuristics first; otherwise scan voxels once and cache on the volume. */
export function isDiscreteLayer(volume: any): boolean {
  if (!volume) return false;
  if (isDiscreteVolume(volume.name ?? '')) return true;
  if (volume.__meridianBinary === undefined) volume.__meridianBinary = isBinaryImage(volume.img);
  return volume.__meridianBinary;
}

/**
 * Patch NiiVue 0.69's shared render tail, preserving anatomy lighting/color while shading masks.
 * Depth is NiiVue's own first hit at every background opacity (nearest overlay/drawing
 * hit included). A mesh that rule hides behind a faded volume is composited by the
 * shader itself from the offscreen mesh pass (meshPrepass.ts), so tracts show through
 * continuously as the opacity drops instead of popping in below 1.
 * Discrete overlays sample actual voxels, avoiding interpolated alpha outside
 * their boundary (and a depth silhouette larger than their visible surface).
 * Fail explicitly if an upstream shader changes rather than silently losing depth.
 */
export function patchVolumeDepthShader(source: string): string {
  if (source.split('vec3 start = vColor;').length !== 2) {
    throw new Error('Unsupported NiiVue raycast shader: ray start anchors changed');
  }
  const marker = 'colAcc.a = (colAcc.a / earlyTermination) * backOpacity;';
  const overDepth = 'if (overFirstHit.a < firstHit.a)';
  const degenerateGuard = 'if ((lenVox < 0.5) || (len > 3.0)) { //length limit for parallel rays';
  for (const anchor of [marker, overDepth, degenerateGuard, 'void main() {']) {
    if (source.split(anchor).length !== 2) throw new Error('Unsupported NiiVue raycast shader: depth patch anchors changed');
  }
  // Illuminated (gradient) shaders: record the background's first hit exactly as the
  // plain shader does (first sample with alpha >= 0.01, taken after advancing one
  // step), so render presets only shade and the depth that tracts/meshes are tested
  // against is the planning-safe depth. NiiVue otherwise records it at any alpha
  // >= 0.0, one step earlier and before gradient-opacity fading: up to ~2 voxels in
  // front of the visible surface, which hid tract segments in every lit preset.
  const gradientHit = /if \(firstHit\.a > len\)\s*firstHit = samplePos;\s*backNearest = min\(backNearest, samplePos\.a\);/g;
  if (source.includes('uniform float gradientAmount') && (source.match(gradientHit)?.length ?? 0) !== 1) {
    throw new Error('Unsupported NiiVue gradient raycast shader: first-hit anchor changed');
  }
  // Alpha gradients shade the existing raycast volume without generating a
  // surface mesh or introducing alpha/depth beyond the mask's visible voxels.
  const lighting = `
// Endoscope: with the eye plane inside the volume box the entry faces are clipped, so no ray
// starts. The box is then drawn without culling; exit-face fragments (gl_FrontFacing under
// NiiVue's FRONT cull) start the ray where it crosses the eye plane (z_ndc = 1, affine along an
// orthographic ray), if that point is inside the box. Entry fragments keep their own start.
vec3 meridianRayStart() {
  if (!meridianInside || !gl_FrontFacing) return vColor;
  float za = frac2ndc(vColor);
  float back = 0.25;
  float slope = (frac2ndc(vColor - rayDir * back / volScale) - za) / back;
  if (slope <= 0.0) discard;
  vec3 s = vColor - rayDir * ((1.0 - za) / slope) / volScale;
  if (any(lessThan(s, vec3(0.0))) || any(greaterThan(s, vec3(1.0)))) discard;
  return s;
}

float meridianSurfaceLight(highp sampler3D image, vec3 position, vec3 direction) {
  vec3 step = 1.5 / vec3(textureSize(image, 0));
  vec3 gradient = vec3(
    texture(image, position + vec3(step.x, 0.0, 0.0)).a - texture(image, position - vec3(step.x, 0.0, 0.0)).a,
    texture(image, position + vec3(0.0, step.y, 0.0)).a - texture(image, position - vec3(0.0, step.y, 0.0)).a,
    texture(image, position + vec3(0.0, 0.0, step.z)).a - texture(image, position - vec3(0.0, 0.0, step.z)).a
  ) / step;
  float magnitude = length(gradient);
  if (magnitude < 0.001) return 1.0;
  float facing = abs(dot(gradient / magnitude, normalize(direction)));
  return 0.35 + 0.65 * facing + 0.12 * pow(facing, 16.0);
}
`;
  // See-through composite of an opaque mesh the native depth rule hides (the volume wrote a nearer depth). The mesh
  // pass (colour + depth) is sampled at this pixel. With an the alpha the volume outputs, the mesh gets the weight
  //   T = min(1 - an, (background first hit in front of the mesh ? 1 - backOpacity : 1)
  //                   * (overlay first hit in front of the mesh ? 1 - overlay alpha : 1)),
  // so the pixel is C*an + T*mesh + (1 - an - T)*BG. NiiVue blends with (SRC_ALPHA, ONE_MINUS_SRC_ALPHA), so the
  // emitted straight colour is (C*an + T*mesh) / (an + T) at alpha an + T. T = 0 (no mesh, mesh not occluded, background
  // opacity 1, opaque overlay) leaves fColor untouched, bit for bit.
  const meshGlsl = `
uniform bool meridianMeshOn;
uniform highp sampler2D meridianMeshColor;
uniform highp sampler2D meridianMeshDepth;
float meridianDBg = 2.0;
float meridianDOv = 2.0;
float meridianOvA = 0.0;
// Reduced-resolution pass (dynamicResolution.ts): xy = tile origin in the drawing buffer, zw = full-resolution pixels
// per pixel of this pass, so the full-resolution mesh textures are addressed with the pixel this one covers. z = 0: off.
uniform vec4 meridianDrs;
vec2 meridianFragXY() {
  return meridianDrs.z > 0.0 ? meridianDrs.xy + gl_FragCoord.xy * meridianDrs.zw : gl_FragCoord.xy;
}
ivec2 meridianFragPx() {
  return ivec2(meridianFragXY());
}
// vec4(mesh rgb, T); T = 0 when the mesh needs no help at this pixel.
vec4 meridianMeshSeen(float dBg, float dOv, float ovA, float an) {
  ivec2 p = meridianFragPx();
  float md = texelFetch(meridianMeshDepth, p, 0).r;
  if (md >= 1.0 || md <= gl_FragDepth) return vec4(0.0);
  float t = (dBg < md ? 1.0 - clamp(backOpacity, 0.0, 1.0) : 1.0) * (dOv < md ? 1.0 - ovA : 1.0);
  t = min(t, 1.0 - clamp(an, 0.0, 1.0));
  if (t <= 0.0) return vec4(0.0);
  return vec4(texelFetch(meridianMeshColor, p, 0).rgb, t);
}
void meridianMeshOver(inout vec4 c, vec4 s) {
  float an = clamp(c.a, 0.0, 1.0);
  c = vec4((c.rgb * an + s.a * s.rgb) / (an + s.a), an + s.a);
}
void meridianMeshApply() {
  if (!meridianMeshOn) return;
  vec4 s = meridianMeshSeen(meridianDBg, meridianDOv, meridianOvA, fColor.a);
  if (s.a > 0.0) meridianMeshOver(fColor, s);
}
`;
  let background = source;
  if (!source.includes('uniform float gradientAmount')) {
    background = background
      .replace('vec4 firstHit = vec4(0.0,0.0,0.0,2.0 * len);', 'vec4 firstHit = vec4(0.0,0.0,0.0,2.0 * len);\n\tfloat meridianBackgroundLight = 1.0;')
      .replace('vec4 colorSample = texture(volume, samplePos.xyz);', `vec4 colorSample = texture(volume, samplePos.xyz);
    if (meridianBackgroundDepth && colorSample.a >= 0.01) {
      if (firstHit.a > len) meridianBackgroundLight = meridianSurfaceLight(volume, samplePos.xyz, dir);
      colorSample.rgb *= meridianBackgroundLight;
    }`);
  }
  // Glossy surfaces replace the overlay colour in 3D only: the overlay march (and so its
  // depth) is untouched, just the final colour mix is skipped while the flag is set.
  const overlayMix = 'fColor.rgb = mix(fColor.rgb, colAcc.rgb, overMix);\n\tfColor.a = max(fColor.a, colAcc.a);';
  if (source.split(overlayMix).length !== 2) {
    throw new Error('Unsupported NiiVue raycast shader: overlay mix anchor changed');
  }
  const patched = background
    .replace(overlayMix, `if (!meridianOverlayHide) {\n\t\t${overlayMix.replace('\n\t', '\n\t\t')}\n\t}`)
    .replace('void main() {', `uniform bool meridianInside;\nuniform bool meridianBackgroundDepth;\nuniform bool meridianDiscreteOverlay;\nuniform bool meridianOverlayHide;\n${lighting}${meshGlsl}\nvoid meridianPlainMain() {`)
    // Depth stays NiiVue's first hit at every opacity; the mesh composite needs the background's first-hit depth.
    .replace(marker, `${marker}\n\tif (meridianMeshOn && firstHit.a < len) meridianDBg = frac2ndc(firstHit.xyz);`)
    // While glass surfaces replace the overlay colour, the overlay writes no depth either: the glass pass
    // depth-tests the surfaces against tracts, so tracts behind or inside a label stay visible (tinted).
    .replace(overDepth, `if (meridianMeshOn && !meridianOverlayHide && overFirstHit.a < len) {\n\t\tmeridianDOv = frac2ndc(overFirstHit.xyz);\n\t\tmeridianOvA = clamp(colAcc.a / earlyTermination, 0.0, 1.0);\n\t}\n\tif (!meridianOverlayHide && overFirstHit.a < len && overFirstHit.a < firstHit.a)`)
    .replace('vec3 start = vColor;', 'vec3 start = meridianRayStart();')
    // Reduced-res volume passes disable GL_BLEND; an overlapping degenerate cube face (lenVox < 0.5 || len > 3.0, e.g.
    // when volumePass disables CULL_FACE inside the volume) must discard rather than overwriting a valid FBO pixel.
    .replace(degenerateGuard, `${degenerateGuard}\n\t\tif (meridianDrs.z > 0.0) discard;`)
    .replace('bool firstDraw = true;', 'bool firstDraw = true;\n\tfloat meridianOverlayLight = 1.0;')
    .replace('vec4 colorSample = texture(overlay, samplePos.xyz);', `vec4 colorSample = texture(overlay, samplePos.xyz);
    if (meridianDiscreteOverlay && colorSample.a >= 0.01) {
      if (overFirstHit.a > len) meridianOverlayLight = meridianSurfaceLight(overlay, samplePos.xyz, dir);
      colorSample.rgb *= meridianOverlayLight;
    }`)
    .split('texture(overlay, samplePos.xyz)').join( '(meridianDiscreteOverlay ? texelFetch(overlay, clamp(ivec3(samplePos.xyz * vec3(textureSize(overlay, 0))), ivec3(0), textureSize(overlay, 0) - 1), 0) : texture(overlay, samplePos.xyz))')
    .split('texture(volume, samplePos.xyz)').join('(meridianBackgroundDepth ? texelFetch(volume, clamp(ivec3(samplePos.xyz * vec3(textureSize(volume, 0))), ivec3(0), textureSize(volume, 0) - 1), 0) : texture(volume, samplePos.xyz))')
    // Illuminated shaders otherwise composite (and record a first hit at) zero-alpha
    // voxels; only voxels the plain shader composites may contribute or occlude.
    .split('if (colorSample.a >= 0.0)').join('if (colorSample.a >= 0.01)')
    .replace(gradientHit, 'if (firstHit.a > len) {\n\t\t\t\tfirstHit = samplePos + deltaDir;\n\t\t\t\tbackNearest = firstHit.a;\n\t\t\t}')
    // NiiVue advances one voxel before recording the overlay hit. The depth
    // must describe the sample that contributed color, not the next sample.
    .replace('overFirstHit = samplePos;', 'overFirstHit = samplePos - deltaDir;');
  return `${patched}\nvoid main() {\n\tgl_FragDepth = 1.0;\n\tmeridianPlainMain();\n\tmeridianMeshApply();\n}\n`;
}

/**
 * Endoscope camera. NiiVue 0.69 builds an orthographic projection whose eye plane sits 1.8 scale
 * units from the pivot with near = 0.01 and far = 8 scale units (SceneRenderer calculateMvpMatrix,
 * scale = 0.8 * furthestFromPivot / volScaleMultiplier), so zooming moves the eye plane towards
 * the pivot, into the volume box. Once it is inside, the box's entry faces are clipped, no ray
 * starts and the volume goes blank; past ~5x the far plane clips the exit faces too.
 * Returns whether the eye plane is inside the box and, if so, the mvp with the far plane pushed
 * out to cover the whole box. Outside the box the matrix is returned untouched.
 */
export function endoscopeMvp(
  mvp: ArrayLike<number>, model: ArrayLike<number>, boxMin: ArrayLike<number>, boxMax: ArrayLike<number>, scale: number,
): { inside: boolean; mvp: ArrayLike<number> } {
  const near = 0.01 * scale;
  const far = 8 * scale;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? boxMax[0] : boxMin[0];
    const y = c & 2 ? boxMax[1] : boxMin[1];
    const z = c & 4 ? boxMax[2] : boxMin[2];
    const e = model[2] * x + model[6] * y + model[10] * z + model[14];
    if (e < zMin) zMin = e;
    if (e > zMax) zMax = e;
  }
  if (!(zMax > -near)) return { inside: false, mvp };
  const farNew = Math.max(far, -zMin * 1.05);
  if (farNew === far) return { inside: true, mvp };
  // gl-matrix ortho(near = far, far = near) z terms: m10 = 2 / (n - f), m14 = (n + f) / (n - f).
  const nf = 1 / (farNew - near);
  const m10 = 2 * nf;
  const m14 = (near + farNew) * nf;
  const out = Float32Array.from(mvp);
  for (const k of [2, 6, 10]) out[k] = m10 * model[k];
  out[14] = m10 * model[14] + m14;
  return { inside: true, mvp: out };
}

/** Next 3D zoom for a wheel delta: smooth, effectively unbounded, never non-finite (an overflowed scale gives a NaN mvp, a permanent blank). */
export function nextZoomScale(current: number, deltaY: number, deltaMode = 0): number {
  const base = Number.isFinite(current) && current > 0 ? current : 1;
  const dy = Number.isFinite(deltaY) ? (deltaMode === 1 ? deltaY * 33 : deltaY) : 0;
  const next = base * Math.exp(-Math.max(-150, Math.min(150, dy)) * 0.00105);
  return Math.min(1e4, Math.max(0.01, next));
}

/** Copy live program state before replacing a shader during an already-loaded scene. */
export function copyProgramUniforms(gl: WebGL2RenderingContext, source: WebGLProgram, target: WebGLProgram): void {
  gl.useProgram(target);
  const setters: Record<number, string> = {
    [gl.FLOAT]: 'uniform1f', [gl.FLOAT_VEC2]: 'uniform2fv', [gl.FLOAT_VEC3]: 'uniform3fv', [gl.FLOAT_VEC4]: 'uniform4fv',
    [gl.INT]: 'uniform1i', [gl.INT_VEC2]: 'uniform2iv', [gl.INT_VEC3]: 'uniform3iv', [gl.INT_VEC4]: 'uniform4iv',
    [gl.BOOL]: 'uniform1i', [gl.BOOL_VEC2]: 'uniform2iv', [gl.BOOL_VEC3]: 'uniform3iv', [gl.BOOL_VEC4]: 'uniform4iv',
    [gl.UNSIGNED_INT]: 'uniform1ui', [gl.UNSIGNED_INT_VEC2]: 'uniform2uiv', [gl.UNSIGNED_INT_VEC3]: 'uniform3uiv', [gl.UNSIGNED_INT_VEC4]: 'uniform4uiv',
    [gl.SAMPLER_2D]: 'uniform1i', [gl.SAMPLER_3D]: 'uniform1i', [gl.SAMPLER_CUBE]: 'uniform1i',
    [gl.SAMPLER_2D_SHADOW]: 'uniform1i', [gl.SAMPLER_CUBE_SHADOW]: 'uniform1i', [gl.SAMPLER_2D_ARRAY]: 'uniform1i', [gl.SAMPLER_2D_ARRAY_SHADOW]: 'uniform1i',
    [gl.INT_SAMPLER_2D]: 'uniform1i', [gl.INT_SAMPLER_3D]: 'uniform1i', [gl.INT_SAMPLER_CUBE]: 'uniform1i', [gl.INT_SAMPLER_2D_ARRAY]: 'uniform1i',
    [gl.UNSIGNED_INT_SAMPLER_2D]: 'uniform1i', [gl.UNSIGNED_INT_SAMPLER_3D]: 'uniform1i', [gl.UNSIGNED_INT_SAMPLER_CUBE]: 'uniform1i', [gl.UNSIGNED_INT_SAMPLER_2D_ARRAY]: 'uniform1i',
    [gl.FLOAT_MAT2]: 'uniformMatrix2fv', [gl.FLOAT_MAT3]: 'uniformMatrix3fv', [gl.FLOAT_MAT4]: 'uniformMatrix4fv',
    [gl.FLOAT_MAT2x3]: 'uniformMatrix2x3fv', [gl.FLOAT_MAT2x4]: 'uniformMatrix2x4fv', [gl.FLOAT_MAT3x2]: 'uniformMatrix3x2fv',
    [gl.FLOAT_MAT3x4]: 'uniformMatrix3x4fv', [gl.FLOAT_MAT4x2]: 'uniformMatrix4x2fv', [gl.FLOAT_MAT4x3]: 'uniformMatrix4x3fv',
  };
  const count = gl.getProgramParameter(source, gl.ACTIVE_UNIFORMS) as number;
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(source, i);
    if (!info) continue;
    for (let element = 0; element < info.size; element++) {
      const name = info.size > 1 ? info.name.replace(/\[0\]$/, `[${element}]`) : info.name;
      const from = gl.getUniformLocation(source, name);
      const to = gl.getUniformLocation(target, name);
      if (from === null || to === null) continue;
      const value = gl.getUniform(source, from);
      const setter = setters[info.type];
      if (!setter) throw new Error(`Unsupported NiiVue uniform type for ${name}: ${info.type}`);
      if (setter.startsWith('uniformMatrix')) (gl as any)[setter](to, false, value);
      else (gl as any)[setter](to, value);
    }
  }
}

/**
 * NiiVue 0.69's Shader finds uniforms with /uniform[^;]+[ ](\w+);/, which keeps only the
 * LAST name of a comma declaration. The illuminated shaders declare
 * `uniform highp sampler3D drawing, gradient;`, so `shader.uniforms.drawing` is undefined,
 * initRenderShader's `uniform1i(uniforms.drawing, 7)` is a no-op, and `drawing` stays on
 * texture unit 0 (the volume). Whenever a drawing bitmap exists (resection creates one)
 * the lit overlay pass then reads volume texels as drawing labels and paints random
 * label colours. Bind it to unit 7 (TEXTURE7_DRAW), as the plain shaders already are.
 */
export function bindDrawingSampler(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  const location = gl.getUniformLocation(program, 'drawing');
  if (location === null) return;
  const previous = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  gl.useProgram(program);
  gl.uniform1i(location, 7);
  gl.useProgram(previous);
}

/**
 * The mesh see-through samplers (colour, depth) live on units 16 and 17. An unset sampler uniform reads unit 0, where
 * the 3D volume sits: two sampler types on one unit make every draw INVALID_OPERATION, so bind them at link time.
 */
export function bindMeshSamplers(gl: WebGL2RenderingContext, program: WebGLProgram): void {
  const color = gl.getUniformLocation(program, 'meridianMeshColor');
  const depth = gl.getUniformLocation(program, 'meridianMeshDepth');
  if (color === null && depth === null) return;
  const previous = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  gl.useProgram(program);
  gl.uniform1i(color, MESH_COLOR_UNIT);
  gl.uniform1i(depth, MESH_DEPTH_UNIT);
  gl.useProgram(previous);
}

/** Instance-local hooks: no global WebGL prototype or geometry downloads. */
export function installViewerDepth(nv: any, skinName = 'outer_skin.ply'): void {
  if (nv.__meridianVoxelDepthInstalled || !nv.gl || typeof nv.drawMesh3D !== 'function') return;
  const gl = nv.gl as WebGL2RenderingContext;
  const originalDrawMesh = nv.drawMesh3D;
  const originalDrawImage = nv.drawImage3D;
  const originalMvp = nv.calculateMvpMatrix;
  const drawMesh = originalDrawMesh.bind(nv);
  const drawImage = originalDrawImage.bind(nv);
  const replacements = new Map<any, any>();
  const patchShader = (original: any): any => {
    if (replacements.has(original)) return replacements.get(original);
    const shaders = gl.getAttachedShaders(original.program) ?? [];
    const vertex = shaders.find(shader => gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.VERTEX_SHADER);
    const fragment = shaders.find(shader => gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER);
    if (!vertex || !fragment) throw new Error('Cannot inspect NiiVue raycast shaders');
    const replacement = new original.constructor(gl, gl.getShaderSource(vertex), patchVolumeDepthShader(gl.getShaderSource(fragment) ?? ''));
    try {
      nv.initRenderShader(replacement, nv.gradientTextureAmount ?? 0);
      copyProgramUniforms(gl, original.program, replacement.program);
      bindDrawingSampler(gl, replacement.program);
      bindMeshSamplers(gl, replacement.program);
    } catch (error) {
      for (const shader of gl.getAttachedShaders(replacement.program) ?? []) gl.deleteShader(shader);
      gl.deleteProgram(replacement.program);
      throw error;
    }
    replacements.set(original, replacement);
    replacements.set(replacement, replacement);
    // Replace stored variants too: changing illumination must retain the fix.
    for (const key of ['renderVolumeShader', 'renderGradientShader', 'renderGradientValuesShader', 'renderSliceShader']) {
      if (nv[key] === original) nv[key] = replacement;
    }
    return replacement;
  };
  let volumePass = false;
  // The matrices of the latest 3D tile: the mesh prepass (drawImage3D only gets the mvp) draws with the same three.
  let lastMats: any[] | null = null;
  const wrappedMvp = function (this: unknown, ...args: any[]) {
    const result = originalMvp.apply(nv, args);
    lastMats = result;
    const box = nv.volumeObject3D;
    if (!box?.extentsMin || !nv.volumes?.length) { nv.__meridianInside = false; return result; }
    const zoom = nv.scene?.volScaleMultiplier ?? 1;
    const e = endoscopeMvp(result[0], result[1], box.extentsMin, box.extentsMax, (0.8 * nv.furthestFromPivot) / zoom);
    nv.__meridianInside = e.inside;
    lastMats = e.mvp === result[0] ? result : [e.mvp, result[1], result[2]];
    return lastMats;
  };
  const prepass = new MeshPrepass(gl);
  // Reduced-resolution volume pass for coarse moving frames (cinematic only; the settled frame never uses it).
  const dres = new DynamicResolution(gl);
  nv.__meridianDynRes = dres;
  let reducedPass = false;
  /**
   * Draws the opaque meshes (the set the real opaque pass draws) into the offscreen target before the volume, when a
   * faded volume could hide them and the volume shader would composite them. False = feature off for this frame.
   */
  const renderMeshPrepass = (mvp: unknown): boolean => {
    if (nv.uiData?.mouseDepthPicker || !lastMats || lastMats[0] !== mvp) return false;
    const volumes: any[] = nv.volumes ?? [];
    if (!volumes.length || !meshPrepassNeeded(volumes[0].opacity ?? 1, volumes.slice(1).map(v => v.opacity ?? 1), !!nv.__meridianDrawn && (nv.drawOpacity ?? 1) < 1)) return false;
    const all = nv.meshes ?? [];
    const glass: Set<any> | undefined = nv.__meridianGlass;
    const solid = glass && glass.size > 0 ? all.filter((mesh: any) => !glass.has(mesh)) : all;
    const opaque = solid.filter((mesh: any) => !isTranslucentSurface(mesh));
    if (!opaque.some((mesh: any) => mesh.visible && (mesh.opacity ?? 1) > 0)) return false;
    const [m, model, normal] = lastMats;
    const xray = nv.opts.meshXRay;
    const ok = prepass.render(() => {
      nv.meshes = opaque;
      nv.opts.meshXRay = 0;
      try { drawSolidPasses(1, m, model, normal, [true, true, true, true], false); } finally { nv.meshes = all; nv.opts.meshXRay = xray; }
    });
    if (!ok) return false;
    const { color, depth } = prepass.textures;
    const unit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    gl.activeTexture(gl.TEXTURE0 + MESH_COLOR_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.activeTexture(gl.TEXTURE0 + MESH_DEPTH_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, depth);
    gl.activeTexture(unit);
    return true;
  };
  const wrappedDrawImage = function (...args: any[]) {
    // The cinematic program (cineProgram.ts) is built from an already patched shader: it keeps its
    // own textures current before the draw and its own uniforms after the shared ones below.
    const cine = nv.__meridianCine;
    let meshOn = false;
    try {
      meshOn = renderMeshPrepass(args[0]);
    } catch (error) {
      console.error('[viewer-depth] Mesh prepass failed, using native occlusion', error);
    }
    try {
      cine?.prepare();
      if (!cine?.owns(nv.renderShader)) nv.renderShader = patchShader(nv.renderShader);
      nv.renderShader.use(gl);
      gl.uniform1i(nv.renderShader.uniforms.meridianInside, nv.__meridianInside ? 1 : 0);
      gl.uniform1i(nv.renderShader.uniforms.meridianBackgroundDepth, isDiscreteLayer(nv.volumes[0]) ? 1 : 0);
      gl.uniform1i(nv.renderShader.uniforms.meridianDiscreteOverlay, nv.volumes.slice(1).some(isDiscreteLayer) ? 1 : 0);
      gl.uniform1i(nv.renderShader.uniforms.meridianOverlayHide, nv.__meridianOverlayHide && !(nv.__meridianDrawn && nv.drawOpacity > 0) ? 1 : 0);
      gl.uniform1i(nv.renderShader.uniforms.meridianMeshOn, meshOn ? 1 : 0);
      gl.uniform1i(nv.renderShader.uniforms.meridianMeshColor, MESH_COLOR_UNIT);
      gl.uniform1i(nv.renderShader.uniforms.meridianMeshDepth, MESH_DEPTH_UNIT);
      if (cine?.owns(nv.renderShader)) cine.bindUniforms();
    } catch (error) {
      if (!nv.__meridianDepthErrorLogged) {
        console.error('[viewer-depth] Raycast depth setup failed', error);
        nv.__meridianDepthErrorLogged = true;
      }
      throw error;
    }
    volumePass = !!nv.__meridianInside;
    // A drawing bitmap that exists but holds nothing (after a carve cleared it, an emptied ROI layer) would still turn
    // the raycaster's empty-space skipping off and add a drawing fetch per sample. NiiVue passes drawOpacity 0 to the
    // shader for "no drawing", which is exactly what a blank one looks like, so the 3D draw sees that. Only an
    // explicit "scanned and blank" (refreshDrawing wrapper) does this; unknown state keeps the drawing.
    const blankDrawing = nv.__meridianDrawn === false && !!nv.drawBitmap && nv.drawOpacity > 0;
    const drawOpacity = nv.drawOpacity;
    if (blankDrawing) nv.drawOpacity = 0;
    // Coarse frames of a moving view: the raycast goes to a smaller offscreen target and is composited back with depth.
    let drs: ReturnType<DynamicResolution['begin']> = null;
    try {
      const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as ArrayLike<boolean> | null;
      const colorWritable = !colorMask || Boolean(colorMask[0] || colorMask[1] || colorMask[2] || colorMask[3]);
      const scale: number | null = colorWritable && !nv.uiData?.mouseDepthPicker && cine?.owns(nv.renderShader) ? cine.dynamicScale() : null;
      if (scale !== null) drs = dres.begin(scale);
    } catch (error) {
      console.error('[viewer-depth] Reduced-resolution pass failed, drawing at full resolution', error);
      drs = null;
    }
    const drsLoc = nv.renderShader.uniforms?.meridianDrs;
    if (drsLoc) gl.uniform4f(drsLoc, drs ? drs[0] : 0, drs ? drs[1] : 0, drs ? drs[2] : 0, drs ? drs[3] : 0);
    reducedPass = !!drs;
    let drawn = false;
    try { const r = drawImage(...args); drawn = true; return r; } finally {
      reducedPass = false;
      if (drs) { if (drawn) dres.end(); else dres.abort(); }
      if (blankDrawing) nv.drawOpacity = drawOpacity;
      if (volumePass) gl.enable(gl.CULL_FACE);
      volumePass = false;
      cine?.verify(drs && drawn ? dres : undefined);
    }
  };

  // NiiVue leaves depth writes disabled after translucent surface meshes.
  // Scope the override to this viewer's 3D mesh pass, including fiber batches.
  let meshPass = false;
  let depthPrepass = false;
  // Glossy-surface pass: translucent meshes drawn last, never writing depth.
  let glassPass = false;
  let glassCull: number = gl.BACK;
  const originalCullFace = gl.cullFace;
  const cullFace = originalCullFace?.bind(gl);
  const wrappedCullFace = function (mode: number) {
    return cullFace!(glassPass ? glassCull : mode);
  };
  const originalDrawElements = gl.drawElements;
  const drawElements = originalDrawElements.bind(gl);
  const wrappedDrawElements = function (...args: Parameters<WebGL2RenderingContext['drawElements']>) {
    // Fibers are opaque in NiiVue's main pass; they sort through depth writes
    // there and need no second traversal of large tractograms.
    if (depthPrepass && (args[0] === gl.LINE_STRIP || args[0] === gl.LINES)) return;
    if (meshPass) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
    } else if (glassPass) gl.depthMask(false);
    // Eye plane inside the volume box: draw both faces (see meridianRayStart).
    if (volumePass) gl.disable(gl.CULL_FACE);
    // Reduced-resolution volume pass: the raw shader output is stored, the composite blends it into the tile.
    if (reducedPass) gl.disable(gl.BLEND);
    return drawElements(...args);
  };
  const originalDrawInstanced = gl.drawElementsInstanced;
  const drawInstanced = originalDrawInstanced.bind(gl);
  const wrappedDrawInstanced = function (...args: Parameters<WebGL2RenderingContext['drawElementsInstanced']>) {
    // Fibers are opaque in NiiVue's main pass; they sort through depth writes
    // there and need no second traversal of large tractograms.
    if (depthPrepass && (args[0] === gl.LINE_STRIP || args[0] === gl.LINES)) return;
    if (meshPass) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
    } else if (glassPass) gl.depthMask(false);
    return drawInstanced(...args);
  };
  // The stencil marks pixels where a tract / opaque mesh was drawn (createStencilContext asks for it).
  const stencil = !!gl.getContextAttributes?.()?.stencil;
  // Last pass: glossy surfaces. Never writes depth. Back faces first (faintly visible through the
  // shell), then front faces. Off tracts the test is ALWAYS, so they show through the anatomy; on a
  // tract pixel (stencil 1) the depth buffer holds the tract's depth and the test is LEQUAL, so only
  // glass in front of the tract tints it. Without a stencil buffer: ALWAYS everywhere.
  const drawGlassPass = (surfaces: any[], alpha: number, m: any, model: any, normal: any) => {
    nv.meshes = surfaces;
    glassPass = true;
    try {
      bindGlassCarve(gl, nv);
      if (stencil) {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      }
      for (const face of [gl.FRONT, gl.BACK]) {
        glassCull = face;
        if (stencil) gl.stencilFunc(gl.EQUAL, 0, 0xff);
        drawMesh(false, alpha, m, model, normal, false);
        if (!stencil) continue;
        gl.stencilFunc(gl.EQUAL, 1, 0xff);
        drawMesh(true, alpha, m, model, normal, false);
      }
    } finally {
      glassPass = false;
      if (stencil) gl.disable(gl.STENCIL_TEST);
      gl.depthMask(true);
    }
  };
  const drawSolidPasses = (alpha: number, m: any, model: any, normal: any, colorMask: boolean[], mark: boolean) => {
    meshPass = true;
    try {
      // Establish the nearest geometry before any translucent color pass, so
      // surface/tract ordering is independent of the order they were loaded.
      depthPrepass = true;
      gl.colorMask(false, false, false, false);
      drawMesh(true, alpha, m, model, normal, false);
      depthPrepass = false;
      gl.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
      if (mark) {
        gl.stencilMask(0xff);
        gl.clearStencil(0);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      }
      drawMesh(true, alpha, m, model, normal, false);
    } finally {
      meshPass = false;
      depthPrepass = false;
      if (mark) gl.disable(gl.STENCIL_TEST);
      gl.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
    }
  };
  const wrappedDrawMesh = function (depthTest: boolean, alpha: number, m: any, model: any, normal: any, is2D = false) {
    const glass: Set<any> | undefined = nv.__meridianGlass;
    const hasGlass = !!glass && glass.size > 0;
    if (is2D) {
      const meshes = nv.meshes;
      // Glass surfaces are 3D-only: 2D slices never see them.
      nv.meshes = meshes.filter((mesh: any) => mesh.name !== skinName && !(hasGlass && glass!.has(mesh)));
      try { return withUnlitMeshes(nv, () => drawMesh(depthTest, alpha, m, model, normal, true)); }
      finally { nv.meshes = meshes; }
    }
    // No ALWAYS-depth repaint: it bypasses the volume and nearest mesh depth.
    if (!depthTest) return;
    const xray = nv.opts.meshXRay;
    const colorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];
    const allMeshes = nv.meshes;
    nv.opts.meshXRay = 0;
    try {
      const surfaces = hasGlass && !nv.__meridianHideGlass ? allMeshes.filter((mesh: any) => glass!.has(mesh) && mesh.visible) : [];
      // Glass is excluded from the depth prepass and the opaque pass. Translucent surface meshes
      // (the skin shell) are drawn after the opaque ones without writing depth (NiiVue's own
      // blend state), so tracts inside them stay visible and are tinted by what lies in front.
      const solid = hasGlass ? allMeshes.filter((mesh: any) => !glass!.has(mesh)) : allMeshes;
      const translucent = solid.filter((mesh: any) => isTranslucentSurface(mesh, alpha));
      nv.meshes = translucent.length ? solid.filter((mesh: any) => !translucent.includes(mesh)) : solid;
      drawSolidPasses(alpha, m, model, normal, colorMask, stencil && surfaces.length > 0);
      if (translucent.length) {
        nv.meshes = translucent;
        drawMesh(true, alpha, m, model, normal, false);
        gl.depthMask(true);
      }
      nv.meshes = allMeshes;
      if (surfaces.length) drawGlassPass(surfaces, alpha, m, model, normal);
    } finally {
      nv.meshes = allMeshes;
      nv.opts.meshXRay = xray;
    }
  };
  // A drawing with any voxel set (ROI art, a resection mirror) stays visible next to glass: remember whether the
  // bitmap has content before originalRefreshDrawing calls drawScene(), and bump __meridianDrawRev so progressive
  // accumulation resets whenever the drawing changes.
  const originalRefreshDrawing = nv.refreshDrawing;
  const wrappedRefreshDrawing = function (this: any, ...args: any[]) {
    const useGrow = Boolean(args[1]) && !!nv.opts?.drawingEnabled && !!nv.opts?.clickToSegment && !!nv.clickToSegmentGrowingBitmap;
    const bitmap: Uint8Array | null = (useGrow ? nv.clickToSegmentGrowingBitmap : nv.drawBitmap) ?? null;
    nv.__meridianDrawn = !!bitmap && hasContent(bitmap);
    nv.__meridianDrawRev = (nv.__meridianDrawRev ?? 0) + 1;
    return originalRefreshDrawing.apply(nv, args);
  };
  if (typeof originalRefreshDrawing === 'function') nv.refreshDrawing = wrappedRefreshDrawing;
  nv.__meridianPatchShader = patchShader;
  nv.drawImage3D = wrappedDrawImage;
  if (typeof originalMvp === 'function') {
    nv.calculateMvpMatrix = wrappedMvp;
    // Picking and unprojection must use NiiVue's own matrix (ray origin at ndc z=0), not the far-extended one.
    nv.__meridianRawMvp = originalMvp.bind(nv);
  }
  nv.drawMesh3D = wrappedDrawMesh;
  gl.drawElements = wrappedDrawElements;
  gl.drawElementsInstanced = wrappedDrawInstanced;
  if (typeof originalCullFace === "function") gl.cullFace = wrappedCullFace;
  nv.__meridianVoxelDepthInstalled = true;
  nv.__meridianVoxelDepthDispose = () => {
    if (!nv.__meridianVoxelDepthInstalled) return;
    // The cinematic program is built on the patched shaders freed below: restore the plain ones first.
    nv.__meridianCine?.dispose();
    nv.__meridianCine = null;
    delete nv.__meridianPatchShader;
    if (nv.drawImage3D === wrappedDrawImage) nv.drawImage3D = originalDrawImage;
    if (nv.refreshDrawing === wrappedRefreshDrawing) nv.refreshDrawing = originalRefreshDrawing;
    delete nv.__meridianDrawn;
    delete nv.__meridianDrawRev;
    if (nv.calculateMvpMatrix === wrappedMvp) nv.calculateMvpMatrix = originalMvp;
    delete nv.__meridianRawMvp;
    lastMats = null;
    prepass.dispose();
    dres.dispose();
    delete nv.__meridianDynRes;
    nv.__meridianInside = false;
    if (nv.drawMesh3D === wrappedDrawMesh) nv.drawMesh3D = originalDrawMesh;
    if (gl.drawElements === wrappedDrawElements) gl.drawElements = originalDrawElements;
    if (gl.drawElementsInstanced === wrappedDrawInstanced) gl.drawElementsInstanced = originalDrawInstanced;
    if (gl.cullFace === wrappedCullFace) gl.cullFace = originalCullFace;
    for (const [original, replacement] of replacements) {
      if (original === replacement) continue;
      // Volume and lighting controls updated the replacement while installed.
      // Restore that live state before handing the original shaders back.
      if (!gl.isContextLost()) copyProgramUniforms(gl, replacement.program, original.program);
      for (const key of ['renderShader', 'renderVolumeShader', 'renderGradientShader', 'renderGradientValuesShader', 'renderSliceShader']) {
        if (nv[key] === replacement) nv[key] = original;
      }
      for (const shader of gl.getAttachedShaders(replacement.program) ?? []) gl.deleteShader(shader);
      gl.deleteProgram(replacement.program);
    }
    replacements.clear();
    disposeGlassCarve(gl, nv);
    nv.__meridianVoxelDepthInstalled = false;
    nv.__meridianDepthErrorLogged = false;
  };
}

/** A visible, non-fiber surface mesh NiiVue blends (opacity below 1): it must not write depth. */
export function isTranslucentSurface(mesh: any, alpha = 1): boolean {
  return !!mesh?.visible && !mesh.offsetPt0 && (mesh.opacity ?? 1) * alpha < 1;
}

/**
 * Create the canvas's WebGL2 context with a stencil buffer before NiiVue does (its initGL asks for
 * alpha + antialias only); NiiVue's getContext then returns this one. The glass pass uses the
 * stencil to depth-test glass against tracts only. Same antialias rule as attachToCanvas.
 */
export function createStencilContext(canvas: HTMLCanvasElement | null | undefined): void {
  canvas?.getContext('webgl2', { alpha: true, antialias: navigator.hardwareConcurrency > 6, stencil: true });
}

/** Whether any voxel is set (word-wise scan; stops at the first one). */
function hasContent(bitmap: Uint8Array): boolean {
  const words = bitmap.byteOffset % 4 === 0 ? new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length >> 2) : null;
  let i = 0;
  if (words) { for (; i < words.length; i++) if (words[i]) return true; i *= 4; }
  for (; i < bitmap.length; i++) if (bitmap[i]) return true;
  return false;
}

/** Meshes drawn as glossy 3D-only surfaces (never in 2D, depth prepass or the tract probe). */
export function setGlassMeshes(nv: any, meshes: Iterable<any>): void {
  nv.__meridianGlass = new Set(meshes);
}

/** Volumes drawn as glass surfaces: the cinematic recolour skips just these layers (per-layer hiding). */
export function setGlassVolumes(nv: any, volumes: Iterable<any>): void {
  nv.__meridianGlassVolumes = new Set(volumes);
}
export function getGlassVolumes(nv: any): ReadonlySet<any> | null {
  return nv.__meridianGlassVolumes ?? null;
}

/** Hide the overlay raycast colour in 3D (the glass surfaces replace it). Depth is untouched. */
export function setGlassOverlayHidden(nv: any, hidden: boolean): void {
  nv.__meridianOverlayHide = hidden;
}
