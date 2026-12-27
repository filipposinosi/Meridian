// Studio lighting for the subject's own surface meshes (skin, NIfTI/segmentation meshes, network
// OBJs): a NiiVue custom mesh shader (public setCustomMeshShader / setMeshShader API). Colour-only:
// no depth writes, the mesh keeps its vertex colour and the `opacity` uniform. View space, with the
// eye on +z (vN faces the viewer with z < 0, see the shader). Planning-safe restores every
// mesh's previous shader index exactly. Streamlines and glass surfaces are never lit.
export const STUDIO_SHADER_NAME = 'MeridianStudio';

// Lights are linear RGB of the brief's sRGB colours (sky #e4ecff, ground #2c2224, key #fff4ea,
// fill #bcd0ff, rim white) scaled by their intensities. Lambert + a soft Blinn lobe
// (roughness 0.64 -> exponent 2/r^4 - 2 ~ 10), ACES filmic at exposure 1.08, then sRGB.
export const STUDIO_FRAG = `#version 300 es
precision highp int;
precision highp float;
uniform float opacity;
in vec4 vClr;
in vec3 vN;
out vec4 color;
vec3 toLinear(vec3 c) { return pow(c, vec3(2.2)); }
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
	vec3 n = normalize(vN);
	// NiiVue's vN faces the viewer with z < 0: make it two-sided, then flip z so the eye is +z.
	if (n.z > 0.0) n = -n;
	n.z = -n.z;
	vec3 albedo = toLinear(vClr.rgb);
	vec3 sky = toLinear(vec3(0.894, 0.925, 1.0)) * 0.7;
	vec3 ground = toLinear(vec3(0.173, 0.133, 0.133)) * 0.7;
	vec3 keyC = toLinear(vec3(1.0, 0.957, 0.918)) * 1.25;
	vec3 fillC = toLinear(vec3(0.737, 0.816, 1.0)) * 0.35;
	vec3 rimC = vec3(0.55);
	vec3 keyL = normalize(vec3(-2.5, 3.0, 4.0));
	vec3 fillL = normalize(vec3(3.0, -1.0, 2.0));
	vec3 rimL = normalize(vec3(0.0, 2.0, -5.0));
	vec3 irradiance = mix(ground, sky, n.y * 0.5 + 0.5)
		+ keyC * max(dot(n, keyL), 0.0)
		+ fillC * max(dot(n, fillL), 0.0)
		+ rimC * max(dot(n, rimL), 0.0);
	vec3 h = normalize(keyL + vec3(0.0, 0.0, 1.0));
	float spec = 0.04 * pow(max(dot(n, h), 0.0), 10.0) * max(dot(n, keyL), 0.0);
	vec3 lit = albedo * irradiance * 0.5 + keyC * spec;
	vec3 mapped = aces(lit * 1.08);
	color = vec4(pow(mapped, vec3(1.0 / 2.2)), opacity);
}`;

/** Register the studio shader once per Niivue instance and return its mesh-shader index. */
export function ensureStudioShader(nv: any): number {
  if (typeof nv.__meridianStudioShader === 'number') return nv.__meridianStudioShader;
  if (typeof nv.setCustomMeshShader !== 'function') throw new Error('NiiVue custom mesh shaders unavailable');
  const index = nv.setCustomMeshShader(STUDIO_FRAG, STUDIO_SHADER_NAME);
  nv.__meridianStudioShader = index;
  return index;
}

const previous = new WeakMap<object, number>();

/** Streamlines (fibre shader) and glass surfaces own their shading. */
function eligible(nv: any, mesh: any): boolean {
  if (!mesh || mesh.offsetPt0) return false;
  if (typeof nv.__meridianGlassShader === 'number' && mesh.meshShaderIndex === nv.__meridianGlassShader) return false;
  return true;
}

/**
 * Light (`on`) or restore (`!on`) the given meshes. Lighting records each mesh's current shader
 * first; restoring puts that exact index back and only if the mesh still has the studio shader.
 * Idempotent; meshes NiiVue no longer holds are skipped.
 */
export function syncMeshLighting(nv: any, meshes: Iterable<any>, on: boolean): void {
  const held = new Set<any>(nv?.meshes ?? []);
  let changed = false;
  let studio = -1;
  for (const mesh of meshes) {
    if (!held.has(mesh)) continue;
    if (on) {
      if (!eligible(nv, mesh)) continue;
      studio = studio >= 0 ? studio : ensureStudioShader(nv);
      if (mesh.meshShaderIndex === studio) continue;
      previous.set(mesh, mesh.meshShaderIndex);
      nv.setMeshShader(mesh.id, studio);
      changed = true;
    } else if (previous.has(mesh)) {
      if (typeof nv.__meridianStudioShader === 'number' && mesh.meshShaderIndex === nv.__meridianStudioShader) {
        nv.setMeshShader(mesh.id, previous.get(mesh)!);
        changed = true;
      }
      previous.delete(mesh);
    }
  }
  if (changed) nv.drawScene?.();
}

/** Run `fn` with every studio-lit mesh back on its previous shader (2D slices must never see studio lighting). */
export function withUnlitMeshes<T>(nv: any, fn: () => T): T {
  const swapped: [any, number][] = [];
  if (typeof nv.__meridianStudioShader === 'number') {
    for (const mesh of nv.meshes ?? []) {
      if (previous.has(mesh) && mesh.meshShaderIndex === nv.__meridianStudioShader) {
        swapped.push([mesh, mesh.meshShaderIndex]);
        mesh.meshShaderIndex = previous.get(mesh)!;
      }
    }
  }
  try { return fn(); } finally { for (const [mesh, i] of swapped) mesh.meshShaderIndex = i; }
}
