// Glossy, semi-transparent "glass" surfaces for the 3D viewer: a NiiVue custom mesh
// shader (public setCustomMeshShader / setMeshShader API, no runtime patching).
//
// Look: a Fresnel rim that brightens (and densifies) toward silhouettes, a soft
// broad specular lobe plus a tight highlight, and back faces that stay faintly
// visible through the shell. The per-mesh tint comes from the vertex colour
// (white/neutral for anatomy, the layer colour for labels); the `opacity` uniform
// is the body opacity (0.4 by default, scaled by the layer opacity). Orthographic view: the eye vector is +z
// in the space of `vN` (NiiVue's normal matrix output).
export const GLASS_SHADER_NAME = 'MeridianGlass';
export const GLASS_DEFAULT_OPACITY = 0.4;

// Resection carve: the RAS mask texture (255 inside carved voxels) and the mm -> texture matrix; vP is NiiVue's mesh-space (mm) position.
const carveDecls = (on: boolean) => (on ? `precision highp sampler3D;
uniform sampler3D carveMask;
uniform mat4 carveMtx;
uniform bool carveOn;
in vec4 vP;
` : '');
const carveTest = (on: boolean) => (on ? '\tif (carveOn && texture(carveMask, (carveMtx * vec4(vP.xyz, 1.0)).xyz).r > 0.5) discard;\n' : '');

const glassFrag = (carve: boolean) => `#version 300 es
precision highp int;
precision highp float;
uniform float opacity;
${carveDecls(carve)}in vec4 vClr;
in vec3 vN;
out vec4 color;
void main() {
${carveTest(carve)}	vec3 n = normalize(vN);
	// NiiVue's vN faces the viewer with z < 0: flip z so the eye is +z (as the studio shader).
	n.z = -n.z;
	// Outward normals: n.z < 0 means this fragment is a far (back) face.
	bool back = n.z < 0.0;
	if (back) n = -n;
	float cosT = clamp(n.z, 0.0, 1.0);
	float edge = 1.0 - cosT;
	// Fresnel: a thin bright band hugging the silhouette, plus a gentle falloff inside it.
	float band = smoothstep(0.35, 1.0, edge);
	float fresnel = 0.04 + 0.96 * pow(edge, 4.0);
	// Rim, glint and sheen scale with the opacity too, so a dimmed or faded layer fades out completely.
	float k = clamp(opacity / ${GLASS_DEFAULT_OPACITY.toFixed(2)}, 0.0, 2.25);
	vec3 tint = vClr.rgb;
	float strength = vClr.a; // per-mesh opacity factor (anatomy shells are fainter than labels)
	vec3 key = normalize(vec3(-0.35, 0.55, 0.78));
	vec3 fillDir = normalize(vec3(0.65, -0.35, 0.7));
	float wrap = clamp(dot(n, key) * 0.5 + 0.5, 0.0, 1.0);
	float diffuse = 0.5 + 0.5 * wrap;
	float fillL = 0.14 * max(dot(n, fillDir), 0.0);
	// Blinn-Phong: soft sheen plus a small bright core.
	vec3 h = normalize(key + vec3(0.0, 0.0, 1.0));
	float nh = max(dot(n, h), 0.0);
	float sheen = 0.20 * pow(nh, 12.0);
	float glint = 1.0 * pow(nh, 120.0);
	vec3 body = tint * (diffuse + fillL);
	vec3 rimColor = mix(tint, vec3(1.0), 0.7);
	vec3 rgb = mix(body, rimColor * 1.15, 0.8 * band) + vec3(sheen + glint);
	float a = opacity * strength * (0.6 + 0.4 * diffuse) + k * (strength * (0.45 * band + 0.25 * fresnel) + 0.5 * glint + 0.3 * sheen);
	if (back) {
		rgb *= 0.7;
		a = strength * (0.45 * opacity + 0.3 * band * k);
	}
	color = vec4(rgb, clamp(a, 0.0, 0.97));
}`;
export const GLASS_FRAG = glassFrag(true);
/** The same shader without the carve test (used when NiiVue's mesh vertex shader no longer exposes `vP`). */
export const GLASS_FRAG_NO_CARVE = glassFrag(false);

/** NiiVue's mesh vertex shader must output the mesh-space position `vP` for the carve test. */
export const vertexExposesPosition = (vertexSource: string | null | undefined): boolean =>
  !!vertexSource && /\bout\s+vec4\s+vP\s*;/.test(vertexSource);

/** Fragment source to register for a given NiiVue mesh vertex shader: carve only when `vP` is there. */
export function chooseGlassFrag(vertexSource: string | null | undefined): { frag: string; carve: boolean } {
  return vertexExposesPosition(vertexSource) ? { frag: GLASS_FRAG, carve: true } : { frag: GLASS_FRAG_NO_CARVE, carve: false };
}

function meshVertexSource(nv: any): string | null {
  const gl = nv.gl as WebGL2RenderingContext;
  const program = nv.meshShaders?.find((m: any) => m.shader?.program)?.shader.program;
  if (!program) return null;
  const vertex = gl.getAttachedShaders(program)?.find(sh => gl.getShaderParameter(sh, gl.SHADER_TYPE) === gl.VERTEX_SHADER);
  return vertex ? gl.getShaderSource(vertex) : null;
}

/**
 * Register the glass shader once per Niivue instance and return its mesh-shader index. If a NiiVue update changed
 * its mesh vertex shader (no `vP`) or the carve uniforms did not survive compilation, the glass renders without
 * carving (console error) rather than with a broken program. `nv.__meridianGlassCarve` tells the carve pass.
 */
export function ensureGlassShader(nv: any): number {
  if (typeof nv.__meridianGlassShader === 'number') return nv.__meridianGlassShader;
  if (typeof nv.setCustomMeshShader !== 'function') throw new Error('NiiVue custom mesh shaders unavailable');
  let { frag, carve } = chooseGlassFrag(meshVertexSource(nv));
  if (!carve) console.error('[glass] NiiVue mesh vertex shader has no `out vec4 vP`; glass surfaces will not follow the resection carve');
  let index = nv.setCustomMeshShader(frag, GLASS_SHADER_NAME);
  if (carve) {
    const u = nv.meshShaders?.[index]?.shader?.uniforms;
    if (!u?.carveMask || !u.carveMtx || !u.carveOn) {
      console.error('[glass] carve uniforms missing after compiling the glass shader; carving disabled');
      carve = false;
      index = nv.setCustomMeshShader(GLASS_FRAG_NO_CARVE, GLASS_SHADER_NAME);
    }
  }
  nv.__meridianGlassShader = index;
  nv.__meridianGlassCarve = carve;
  return index;
}
