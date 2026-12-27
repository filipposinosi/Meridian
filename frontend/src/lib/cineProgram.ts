// The cinematic ray-caster program: NiiVue's own (viewerDepth-patched) plain raycast shader with
// its main() renamed niivueMain, plus a new main() that runs niivueMain first and then recomputes
// the COLOUR only, marching the per-layer value pack (features/viewer/layerTextures.ts) through
// each layer's own colormap as the transfer function, with matte shading, contrast and gamma.
//
// Invariants (the reasons this wraps instead of replacing NiiVue's shader):
//  - gl_FragDepth is written by niivueMain alone, so tract/mesh occlusion is planning-safe's by
//    construction. The one exception is a background with a tissue preset: what is visible is the
//    preset's choice, so the depth is its first drawn sample (or the overlays', whichever is nearer).
//  - Nothing is shown where planning-safe shows nothing: every sample is gated by NiiVue's baked
//    occupancy (volume.a / overlay.a >= 0.01).
//  - 2D is untouched: no NiiVue texture or colormap is modified, and units 12-15 are invisible to
//    the slice shaders.
//  - The planning-safe program stays exactly as viewerDepth builds it; looks swap which program
//    NiiVue draws with.
//
// Any failure (anchor drift, compile/link, missing uniform, texture build, GL error on the first
// frames) is logged once, planning-safe is restored, and the status says why. Never a black viewport.
import cinematicPreset from '../features/viewer/presets/cinematic.json';
import { bindDrawingSampler, copyProgramUniforms, getGlassVolumes } from './viewerDepth';
import { MESH_COLOR_UNIT, MESH_DEPTH_UNIT } from './meshPrepass';
import { clampDynScale, type DynamicResolution } from './dynamicResolution';
import { resolveTissueLayer, setTissueGateMask } from '../features/viewer/tissue';
import { mergeBox, type CarveBox } from './glassCarve';
import {
  BRICK_LEVELS, CINE_MAX_LAYERS, GATE_EDGE, CINE_UNITS, CUBIC_GLSL, LAYER_TF_GLSL, LayerTextures, hasVolumetricOverlay, layerGates, layerMaterials, layerUniforms, overlayAffine, permuteToRAS, selectCineLayers, volumesSignature, type CineLayer,
} from '../features/viewer/layerTextures';

export interface CineParams {
  /** Mid-grey pivot contrast applied to every layer's TF colour (3D only). 1 = off. */
  contrast: number;
  /** Gamma applied before contrast. 1 = off. */
  gamma: number;
  /** Matte shading: ambient + diffuse * wrapped N.L (a surface facing the viewer is about 1). */
  ambient: number;
  diffuse: number;
  /** Ambient occlusion strength (baked from the layers' opacity; darkens creases, never alpha or depth). 0 = off. */
  ao: number;
  /** Soft cast shadow toward the key light, one short ray per pixel. 0 = off. */
  shadow: number;
  /** Blinn-Phong highlight on every recoloured layer's lit surface (fixed shininess), 0..1. 0 = off. */
  specular: number;
  /** Fresnel rim light, pow(1 - |N.V|, 3), brightening the silhouette toward the light colour, 0..1. 0 = off. */
  rim: number;
  /** Fades colour toward the background with normalised ray depth from the first hit (never alpha), 0..1. 0 = off. */
  depthCue: number;
  /** ACES filmic tone map of the shaded colour, exposure applied before the curve, 0.5..2. */
  exposure: number;
  /**
   * HD sampling: 1 = tricubic B-spline values (on the smoothed gradient), stable per-pixel ray jitter and
   * step-corrected opacity, with a coarser, cheaper frame while the view is being dragged. 0 = the
   * plain trilinear one-voxel-step look (also the reference the HD path is compared against).
   */
  hd: number;
  /** Ray steps per voxel on the idle (settled) frame, 1..4. A dragged view takes coarser steps (LOD_MOVING). */
  oversample: number;
  /**
   * 1 = layers with a tissue preset (features/viewer/tissue.ts) are drawn through that preset's colour / opacity
   * transfer function; 0 = every layer keeps its own colormap as the transfer function (the colormap alone drives the layer).
   */
  tissue: number;
  /** Subsurface scattering internal warm glow strength, 0..1. */
  subsurface: number;
  /** Gradient boundary emphasis, modulating homogeneous regions, 0..1. */
  boundary: number;
  /** Inward distance-from-hull peel depth in millimetres, 0..40. */
  peelMm: number;
  /** Key light azimuth in degrees, -180..180. */
  lightAzimuth: number;
  /** Key light elevation in degrees, -90..90. */
  lightElevation: number;
}

// Single source of the look's defaults: the cinematic preset.
const DEFAULT_CINE_PARAMS: CineParams = cinematicPreset.cine;

export interface CineStatus {
  state: 'off' | 'active' | 'fallback';
  /** Why the cinematic program is not in use (fallback only). */
  reason: string | null;
  /** GPU bytes held by the cinematic textures. */
  bytes: number;
  /** Layers recoloured (background + overlays, capped). */
  layers: number;
  /** The AO bake failed: the look runs without AO / shadow (their controls are inert). */
  aoFailed?: boolean;
  sample?: number;
  maxSamples?: number;
  converged?: boolean;
}

// GGX peak (rough 0.45, normal incidence) is about 0.0776, the Blinn dual lobe peaked at about 1.0; 1 / 0.0776 = 12.9.
export const SPEC_NORM = 12.9;

const CINE_UNIFORMS = `
uniform int meridianLook;
uniform int meridianLayers;
uniform bool meridianAnyDiscrete;
uniform bool meridianHasExtra;
uniform bool meridianExtraHidden;
uniform vec2 meridianTone;
uniform vec2 meridianLight;
uniform vec2 meridianAOP;
// Feel sliders: x specular, y rim, z depth cue, w exposure. meridianBack: the 3D background colour.
uniform vec4 meridianFx;
uniform vec3 meridianBack;
// Per layer tissue material: x specular strength, y ambient occlusion multiplier (0, 1 = none), z roughness, w sss.
uniform vec4 meridianLayerMat[${CINE_MAX_LAYERS}];
// 1 when at least one overlay layer has a tissue preset (a volumetric overlay): it is marched with the background
// into one accumulator. 0 = the background-only march, numerically unchanged.
uniform bool meridianVolAny;
uniform vec4 meridianOptics;
uniform vec2 meridianLightAngles;
// HD frame state. x: ray step in voxels (opacity is corrected to it), y: fast-pass step in voxels (0 = the
// plain one), z: 1 = tricubic values, w: 1 = stable per-pixel jitter (0 = the plain look).
uniform vec4 meridianHD;
uniform int meridianSampleIndex;
uniform highp sampler2D meridianAccum;
uniform highp sampler3D meridianPack;
uniform highp sampler3D meridianGrad;
uniform highp sampler3D meridianAO;
${LAYER_TF_GLSL}
// Per-layer brain gate. x mode (0 none, 1 mask distance field in meridianAO.b, 2 hull peel on meridianAO.g), y peel
// fraction, z bypassT: a sample whose pack value u is at or above it is never gated; w this layer's cut on the distance
// field (1 = the mask itself, lower = dilated), with a soft edge just outside it.
uniform vec4 meridianLayerGate[${CINE_MAX_LAYERS}];
float meridianGate(int i, vec3 p, float u) {
  vec4 g = meridianLayerGate[i];
  if (g.x < 0.5 || u >= g.z) return 1.0;
  // Inside the mask the field is exactly 1, so a 0 mm cut (w = 1) would erode the half-res-interpolated rim: the soft
  // edge spans two edge widths below the cut instead, 50 % at one edge width (0.8 mm) outside the layer's dilation.
  if (g.x < 1.5) return smoothstep(g.w - ${(2 * GATE_EDGE).toFixed(4)}, g.w, texture(meridianAO, p).b);
  return smoothstep(g.y - 0.04, g.y + 0.04, texture(meridianAO, p).g);
}
${CUBIC_GLSL}
float meridianSampleBg(vec3 p, bool useCubic) {
  return useCubic ? meridianCubic(meridianPack, p).r : texture(meridianPack, p).r;
}
// Does the background's tissue transfer function draw anything at this point? A tissue preset decides what is
// visible from its own function, not from NiiVue's baked alpha (which follows the layer's colormap and could
// call a voxel the preset shows empty).
bool meridianTissueOcc(vec3 p) {
  return meridianLayerColor(0, texture(meridianPack, p).r).a > 0.0;
}
// Stable per-pixel noise (integer hash, no sin(): that pattern bands on GPUs). Constant across frames, so a
// still image never shimmers.
float meridianNoise(vec2 fc) {
  uvec2 q = uvec2(ivec2(fc));
  uint h = q.x * 1597334673u ^ q.y * 3812015801u;
  h = (h ^ (h >> 16)) * 2146121005u;
  h = (h ^ (h >> 15)) * 2221713035u;
  h ^= h >> 16;
  return float(h >> 8) * (1.0 / 16777216.0);
}
vec2 meridianRand2(vec2 fc, int s) {
  float n = meridianNoise(fc);
  return fract(vec2(n) + float(s) * vec2(0.7548776662466927, 0.5698402909980532));
}
// Controllable 3-point studio lighting in view space: v toward the viewer, u up on screen, s to the side.
vec3 meridianLightDir(float rake) {
  vec3 v = -normalize(rayDir);
  vec3 u = vec3(0.0, 0.0, 1.0) - v * v.z;
  float ul = length(u);
  u = ul > 1e-3 ? u / ul : vec3(0.0, 1.0, 0.0);
  vec3 s = normalize(cross(u, v));
  float az = meridianLightAngles.x * rake;
  float el = clamp(meridianLightAngles.y * rake, -1.45, 1.45);
  float ce = cos(el), se = sin(el);
  return normalize(v * (ce * cos(az)) + s * (ce * sin(az)) + u * se);
}

// Matte, two-sided, wrapped diffuse. Homogeneous interiors (surf ~ 0) stay flat.
vec3 meridianMatte(vec3 rgb, vec3 n, float surf, vec3 L, vec3 V) {
  if (dot(n, V) < 0.0) n = -n;
  float wrap = max((dot(n, L) + 0.5) / 1.5, 0.0);
  // Dim cool fill from the opposite flank, scaled by the ambient slider, so the shadowed side keeps form.
  vec3 Lf = normalize(V - 0.8 * (L - V * dot(L, V)));
  float fill = max(dot(n, Lf), 0.0);
  vec3 shaded = rgb * (meridianLight.x + meridianLight.y * wrap) + rgb * vec3(0.55, 0.7, 1.0) * (0.45 * meridianLight.x * fill);
  // Interior (surf ~ 0): Henyey-Greenstein phase lobe (g 0.35) instead of a flat unlit colour.
  // HG(c,g) * 4pi = (1-g^2) / (1+g^2-2gc)^1.5 averages ~1 over the sphere. With c = dot(L,V) the denominator is smallest
  // at c = 1, so the lobe peaks when the light is behind the viewer (backscatter, light shining along the view ray);
  // the 0.64 scale keeps the interior's level near today's.
  float hgc = dot(L, V);
  float hg = 0.8775 / pow(max(1.1225 - 0.7 * hgc, 1e-3), 1.5);
  vec3 volLit = rgb * (meridianLight.x + meridianLight.y * hg * 0.64);
  return mix(volLit, shaded, surf);
}

// Multi-bounce occlusion (Jimenez 2016): light bouncing between occluders brightens occluded pixels by the surface
// albedo (the sample's own TF colour), so bright tissue keeps a lifted, coloured crease instead of a flat grey one.
// The same albedo also drives per-channel absorption (blue and green die faster in a crease than red, exponent
// 2.0 * (1 - albedo)), which keeps the warm brown falloff of skin and cortex without any fixed AO tint.
vec3 meridianMultiBounce(float vis, vec3 albedo) {
  vec3 disp = clamp(albedo, 0.0, 1.0);
  vec3 alb = pow(disp, vec3(2.2));  // TF colours are display-referred; Jimenez's fit wants linear albedo
  vec3 a = 2.0404 * alb - 0.3324;
  vec3 b = -4.7951 * alb + 0.6417;
  vec3 c = 2.7552 * alb + 0.6903;
  float x = clamp(vis, 0.0, 1.0);
  float xs = max(x, 1e-4);
  vec3 bounce = max(vec3(x), ((a * x + b) * x + c) * x);
  // Never darker than the previous warm curve, so thin or dark structures are not swallowed.
  return max(bounce * pow(vec3(xs), 2.0 * (1.0 - disp)), pow(vec3(xs), vec3(0.82, 1.22, 1.58)));
}

// GGX microfacet specular (Trowbridge-Reitz D, Smith-Schlick-GGX G, Schlick F with F0 0.04). rough is the layer's
// perceptual roughness (alpha = rough^2): tight on smooth tissue, broad and weaker on rough. SPEC_NORM rescales the
// physical value so the peak at roughness 0.45 matches the former Blinn dual lobe (peak ~1), keeping the look.
const float MERIDIAN_SPEC_NORM = ${SPEC_NORM.toFixed(4)};
float meridianSpec(vec3 n, vec3 L, vec3 V, float surf, float rough) {
  if (dot(n, V) < 0.0) n = -n;
  vec3 hv = L + V;
  vec3 H = dot(hv, hv) > 1e-8 ? normalize(hv) : n;
  float rg = clamp(rough, 0.05, 1.0);
  float NdotL = max(dot(n, L), 0.0);
  float NdotV = max(dot(n, V), 1e-3);
  float NdotH = max(dot(n, H), 0.0);
  float VdotH = max(dot(V, H), 0.0);
  float a2 = pow(rg, 4.0);
  float dd = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / (3.14159265 * dd * dd);
  float k = (rg + 1.0) * (rg + 1.0) / 8.0;
  float G = (NdotL / (NdotL * (1.0 - k) + k)) * (NdotV / (NdotV * (1.0 - k) + k));
  float F = 0.04 + 0.96 * pow(clamp(1.0 - VdotH, 0.0, 1.0), 5.0);
  return surf * min(MERIDIAN_SPEC_NORM * D * G * F / max(4.0 * NdotL * NdotV, 1e-4) * NdotL, 4.0);
}

// Thin-slab forward + back-scattered translucency using meridianAO.r offset along -L and n,
// giving bone, cortical gyri, and soft tissues a warm internal scatter glow scaled by subsurface.
vec3 meridianSubsurface(vec3 rgb, vec3 p, vec3 n, float surf, vec3 L, vec3 V, float sssMul) {
  if (meridianOptics.x <= 0.0 || surf <= 0.0 || sssMul <= 0.0) return vec3(0.0);
  if (dot(n, V) < 0.0) n = -n;
  vec3 outN = n / volScale;
  vec3 inL = -L / volScale;
  float forward = pow(clamp(dot(-L, V), 0.0, 1.0), 3.0) * (1.0 - smoothstep(0.05, 0.6, texture(meridianAO, p + inL * 0.025).r));
  float back = clamp(dot(n, L) * 0.5 + 0.5, 0.0, 1.0) * (1.0 - smoothstep(0.02, 0.4, texture(meridianAO, p + outN * 0.015).r));
  // Per-tissue tint: the tissue's own colour pushed toward saturation (light that scatters inside is filtered by it),
  // with a small warm bias for the haemoglobin / water absorption of the red end.
  vec3 scatterTint = pow(max(rgb, vec3(1e-3)), vec3(0.5)) * vec3(1.1, 0.68, 0.45);
  return rgb * scatterTint * (forward * 0.6 + back * 0.4) * (meridianOptics.x * sssMul * surf);
}

// Multi-scale directional ambient occlusion: samples meridianAO.r at 3 geometric scales along the normal:
// micro (0.015 = ~2mm sulci/sutures), meso (0.042 = ~8mm gyri/orbits), macro (0.095 = ~18mm deep fossae/cavities).
vec3 meridianAOFactor(vec3 p, vec3 n, vec3 V, float surf, float matAo, vec3 albedo) {
  float strength = meridianAOP.x * matAo;
  if (strength <= 0.0 || surf <= 0.0) return vec3(1.0);
  if (dot(n, V) < 0.0) n = -n;
  vec3 out1 = n / volScale;
  float oMicro = texture(meridianAO, p + out1 * 0.015).r;
  float oMeso  = texture(meridianAO, p + out1 * 0.042).r;
  float oMacro = texture(meridianAO, p + out1 * 0.095).r;
  float o = 0.45 * oMicro + 0.35 * oMeso + 0.20 * oMacro;
  return meridianMultiBounce(mix(1.0, 1.0 - clamp(strength * 0.7, 0.0, 0.95) * smoothstep(0.04, 0.4, o), surf), albedo);
}

// Lightweight 3-probe stratified hemisphere indirect GI for progressive passes: measures sky openness (above or via
// adjacent tissue TF occupancy when AO is unavailable) and warm inter-reflection bounce from neighbor anatomy.
vec3 meridianIndirectGI(int layer, vec3 rgb, vec3 p, vec3 n, float surf, vec3 L, float matAo) {
  if (surf <= 0.02) return vec3(0.0);
  vec3 up = abs(n.z) < 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 T = normalize(cross(up, n));
  vec3 B = cross(n, T);
  vec2 r2 = meridianRand2(meridianFragXY(), meridianSampleIndex);
  bool hasAO = meridianAOP.x > 0.0 || meridianAOP.y > 0.0;
  float skyOcc = 0.0;
  vec3 bounceRgb = vec3(0.0);
  for (int k = 0; k < 3; k++) {
    float phi = (float(k) + r2.x) * 2.0943951;
    float u = fract(r2.y + float(k) * 0.3333333);
    float cosTheta = sqrt(1.0 - 0.65 * u);
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    vec3 d = normalize(n * cosTheta + T * (sinTheta * cos(phi)) + B * (sinTheta * sin(phi)));
    vec3 q = p + (d / volScale) * (0.028 + 0.024 * float(k));
    float lWeight = 0.35 + 0.65 * max(dot(d, L), 0.0);
    if (layer >= 0) {
      vec4 bpk = texture(meridianPack, q);
      float bVal = layer == 0 ? bpk.r : (layer == 1 ? bpk.g : (layer == 2 ? bpk.b : bpk.a));
      vec4 bCol = meridianLayerColor(layer, bVal);
      float occ = hasAO ? texture(meridianAO, q).r : clamp(bCol.a, 0.0, 1.0);
      skyOcc += occ;
      bounceRgb += bCol.rgb * clamp(bCol.a, 0.0, 1.0) * lWeight;
    } else {
      float occ = hasAO ? texture(meridianAO, q).r : 0.0;
      skyOcc += occ;
      bounceRgb += rgb * occ * lWeight;
    }
  }
  float skyOpen = clamp(1.0 - skyOcc / 3.0, 0.0, 1.0);
  bounceRgb /= 3.0;
  // Center sky modulation around exposed convex surfaces (0.80) so progressive refinement matches sample 0 exposure.
  vec3 skyDelta = rgb * vec3(0.78, 0.88, 1.05) * ((skyOpen - 0.80) * 0.12 * meridianLight.x);
  vec3 warmBounce = (0.35 + 0.65 * rgb) * bounceRgb * (0.22 * meridianLight.y);
  return (skyDelta + warmBounce) * (surf * clamp(0.35 + 0.65 * matAo, 0.0, 1.0));
}

// One soft shadow ray from the first opaque hit toward the key light through the same occupancy: only
// occupancy above what the start point already has counts, so a lit flat surface never shadows itself.
float meridianShadowFactor(vec3 p, vec3 L, float jitter) {
  if (meridianAOP.y <= 0.0) return 1.0;
  float o0 = texture(meridianAO, p).r;
  if (meridianSampleIndex > 0) {
    vec3 up = abs(L.z) < 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 T = normalize(cross(up, L));
    vec3 B = cross(L, T);
    vec2 r2 = meridianRand2(meridianFragXY(), meridianSampleIndex);
    const float rad = 0.36;
    float sum = 0.0;
    for (int i = 0; i < 12; i++) {
      float t = (float(i) + fract(r2.x + float(i) * 0.6180339887)) / 12.0;
      float ang = 6.2831853 * r2.x + float(i) * 2.3999632;
      float diskR = rad * sqrt(fract(r2.y + float(i) * 0.3819660113));
      vec3 d = normalize(L + T * (diskR * cos(ang)) + B * (diskR * sin(ang)));
      sum += max(0.0, texture(meridianAO, p + (d / volScale) * (0.32 * t)).r - o0 - 0.04);
    }
    // Scale optical depth (0.45 * 16/12 = 0.60) so 12 cone taps preserve sample 0's 16-tap exposure.
    return 1.0 - clamp(meridianAOP.y, 0.0, 1.0) * (1.0 - exp(-0.60 * sum));
  }
  // Coarse frames take every other tap (same ray, twice the spacing, twice the weight).
  float skip = meridianHD.z > 0.5 || meridianHD.w < 0.5 ? 1.0 : 2.0;
  vec3 st = L / volScale * (0.32 / 16.0) * skip;
  float sum = 0.0;
  for (int i = 1; i <= 16; i++) {
    if (float(i) > 16.0 / skip) break;
    sum += skip * max(0.0, texture(meridianAO, p + st * (float(i) + jitter)).r - o0 - 0.04);
  }
  return 1.0 - clamp(meridianAOP.y, 0.0, 1.0) * (1.0 - exp(-0.45 * sum));
}

// Opacity of a ray step of m voxels given the opacity of a one-voxel step: the image does not change
// with the step length (m = 1 is exact, so the plain look is untouched).
float meridianStepAlpha(float a, float m) {
  return m == 1.0 ? a : 1.0 - pow(1.0 - clamp(a, 0.0, 1.0), m);
}

// Specular and rim on a lit surface colour (two-sided, weighted by surfaceness like the diffuse term).
vec3 meridianSurfaceFx(vec3 lit, vec3 n, float surf, vec3 L, vec3 V, float rough) {
  if (meridianFx.x > 0.0) lit += 0.6 * meridianFx.x * meridianSpec(n, L, V, surf, rough);
  if (meridianFx.y > 0.0) {
    // Rim follows the light: strongest when the light is behind the surface relative to the viewer.
    float fres = pow(clamp(1.0 - abs(dot(n, V)), 0.0, 1.0), 3.0);
    float back = 0.35 + 0.65 * clamp(0.5 - 0.5 * dot(L, V), 0.0, 1.0);
    lit = mix(lit, vec3(1.0, 0.98, 0.94), 0.7 * meridianFx.y * surf * fres * back);
  }
  return lit;
}

vec3 meridianGrade(vec3 c) {
  c = pow(clamp(c, 0.0, 1.0), vec3(meridianTone.y));
  return clamp((c - 0.5) * meridianTone.x + 0.5, 0.0, 1.0);
}

// Filmic tone map of the final composited colour, once per pixel: exposure, then the AgX base (Troy Sobotka / Blender:
// log2 encoding over [-12.47393, 4.026069], 6th-order sigmoid fit). The shader's colours are display-referred (gamma 2.2),
// so the input is linearised first; AgX's output is already display-encoded (the base look's own pow 2.2 is the inverse
// of that and is left out). Fitted against the former ACES fit on real brain, skin, bone and CTA pixels so the look
// keeps its character (mid-grey 0.18 at exposure 0.85 within 1 % of ACES):
//  - AGX_GAIN lifts the linearised input to where ACES put mid-grey, and 1 / AGX_WHITE maps AGX_GAIN (white) back to 1.
//  - The full AgX Rec2020 inset/outset desaturates TF colours well beyond ACES (skin shadows went pink, not orange), so
//    the inset is blended to 15 % strength: AGX_IN = I + 0.15 (inset - I), AGX_OUT its exact inverse (neutral-preserving).
//    Bright saturated channels still roll toward white instead of clipping per channel.
const float AGX_GAIN = 2.4;
const float AGX_WHITE = 0.89236;
const mat3 AGX_IN = transpose(mat3(
  0.978494, 0.014268, 0.007238,
  0.020598, 0.964186, 0.015216,
  0.016785, 0.011520, 0.971695));
const mat3 AGX_OUT = transpose(mat3(
  1.022422, -0.015042, -0.007380,
  -0.021567, 1.037655, -0.016088,
  -0.017405, -0.012042, 1.029447));
vec3 meridianAgxCurve(vec3 v) {
  vec3 x = clamp((log2(max(v, vec3(1e-10))) + 12.47393) / 16.5, 0.0, 1.0);
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 meridianToneMap(vec3 c) {
  vec3 lin = pow(clamp(c * meridianFx.w, 0.0, 16.0), vec3(2.2)) * AGX_GAIN;
  return clamp((AGX_OUT * meridianAgxCurve(AGX_IN * lin)) / AGX_WHITE, 0.0, 1.0);
}

vec4 meridianPackNearest(vec3 p) {
  ivec3 sz = textureSize(meridianPack, 0);
  return texelFetch(meridianPack, clamp(ivec3(p * vec3(sz)), ivec3(0), sz - 1), 0);
}

// Does any volumetric overlay's own transfer function draw anything at this point?
bool meridianVolOcc(vec3 p) {
  vec4 pk = texture(meridianPack, p);
  for (int i = 1; i < ${CINE_MAX_LAYERS}; i++) {
    if (i >= meridianLayers) break;
    if (meridianLayerOpt[i].z > 0.5 && meridianLayerColor(i, pk[i]).a > 0.0) return true;
  }
  return false;
}

// A volumetric overlay's own surface normal and gradient magnitude (per pack voxel, the scale the background's
// gradient texture uses): central differences of its pack channel, 2 voxels each side so scanner noise averages out.
vec3 meridianPackNormal(int i, vec3 p, out float mag) {
  vec3 st = 2.0 / vec3(textureSize(meridianPack, 0));
  vec3 g = vec3(
    texture(meridianPack, p + vec3(st.x, 0.0, 0.0))[i] - texture(meridianPack, p - vec3(st.x, 0.0, 0.0))[i],
    texture(meridianPack, p + vec3(0.0, st.y, 0.0))[i] - texture(meridianPack, p - vec3(0.0, st.y, 0.0))[i],
    texture(meridianPack, p + vec3(0.0, 0.0, st.z))[i] - texture(meridianPack, p - vec3(0.0, 0.0, st.z))[i]);
  mag = clamp(5.0 * length(g) / 4.0, 0.0, 1.0);
  g *= texVox / volScale;
  float l = length(g);
  return l > 1e-9 ? g / l : vec3(0.0, 0.0, 1.0);
}

// Mesh see-through when volumetric layers are active (see meridianMeshSeen in viewerDepth.ts for the plain rule):
//   T = min(1 - an, (1 - max opacity of the volumetric layers whose first hit is in front of the mesh)
//                   * (legacy overlay first hit in front of the mesh ? 1 - overlay alpha : 1)).
// lA: per layer ray distance of its first drawn sample (>= len: none).
vec4 meridianMeshSeenVol(vec4 lA, vec3 start, vec3 dir, float len, float dOv, float ovA, float an) {
  ivec2 p = meridianFragPx();
  float md = texelFetch(meridianMeshDepth, p, 0).r;
  if (md >= 1.0 || md <= gl_FragDepth) return vec4(0.0);
  float opMax = 0.0;
  for (int i = 0; i < ${CINE_MAX_LAYERS}; i++) {
    if (i >= meridianLayers || lA[i] >= len) continue;
    if (frac2ndc(start + dir * lA[i]) < md) opMax = max(opMax, meridianLayerOpt[i].x);
  }
  float t = (1.0 - clamp(opMax, 0.0, 1.0)) * (dOv < md ? 1.0 - ovA : 1.0);
  t = min(t, 1.0 - clamp(an, 0.0, 1.0));
  if (t <= 0.0) return vec4(0.0);
  return vec4(texelFetch(meridianMeshColor, p, 0).rgb, t);
}

// Overlays share one baked texture, so their surface normal comes from its alpha, as viewerDepth's
// existing mask lighting does (physical axes: gradient per voxel scaled by voxels per unit).
vec3 meridianOverlayNormal(vec3 p, out float mag) {
  vec3 st = 2.5 / vec3(textureSize(overlay, 0));
  vec3 g = vec3(
    texture(overlay, p + vec3(st.x, 0.0, 0.0)).a - texture(overlay, p - vec3(st.x, 0.0, 0.0)).a,
    texture(overlay, p + vec3(0.0, st.y, 0.0)).a - texture(overlay, p - vec3(0.0, st.y, 0.0)).a,
    texture(overlay, p + vec3(0.0, 0.0, st.z)).a - texture(overlay, p - vec3(0.0, 0.0, st.z)).a);
  mag = length(g);
  g *= texVox / volScale;
  float l = length(g);
  return l > 1e-6 ? g / l : vec3(0.0, 0.0, 1.0);
}

// Reads the prior sample from meridianAccum (aligned to Dres FBO pixels when reduced-res is active, reconstructing
// composite background when reading sample 0's uncomposited offscreen colour) and averages in linear light.
vec3 meridianLinearAccum(vec3 comp) {
  ivec2 px = meridianDrs.z > 0.0 ? ivec2(gl_FragCoord.xy) : meridianFragPx();
  vec4 prev4 = texelFetch(meridianAccum, px, 0);
  vec3 prev = (meridianDrs.z > 0.0 && prev4.a < 0.999)
    ? prev4.rgb * prev4.a + (1.0 - prev4.a) * meridianBack
    : prev4.rgb;
  vec3 prevLin = pow(clamp(prev, 0.0, 1.0), vec3(2.2));
  vec3 compLin = pow(clamp(comp, 0.0, 1.0), vec3(2.2));
  return pow(clamp(mix(prevLin, compLin, 1.0 / float(meridianSampleIndex + 1)), 0.0, 1.0), vec3(1.0 / 2.2));
}

// Exits an empty ray cleanly: preserves prior reduced-res FBO pixels via discard (or fades prior samples toward
// meridianBack when progressive accumulation is active) without touching depth unless this path owns depth.
void meridianFinishEmpty(bool ownEmpty) {
  if (ownEmpty) {
    if (meridianDrs.z > 0.0) {
      if (meridianSampleIndex > 0 && texelFetch(meridianAccum, ivec2(gl_FragCoord.xy), 0).a > 0.0) {
        fColor = vec4(meridianLinearAccum(meridianBack), 1.0);
        gl_FragDepth = 1.0;
        return;
      }
      discard;
    }
    fColor = vec4(0.0);
    gl_FragDepth = 1.0;
  } else if (meridianDrs.z > 0.0 && fColor.a <= 0.0) {
    discard;
  }
}
`;

const CINE_MAIN = `
// The enabled clip plane nearest to a texture-space position: its outward normal (pointing into the removed side,
// like the cut face seen from the viewer) flipped to face V. NiiVue removes samples where dot(n, p - 0.5) + w < 0.
vec3 meridianCutNormal(vec3 pos, vec3 V) {
  float best = 1e9;
  vec3 n = vec3(0.0, 0.0, 1.0);
  for (int i = 0; i < MAX_CLIP_PLANES; i++) {
    vec4 cp = clipPlanes[i];
    if (cp.w > 1.0 || dot(cp.xyz, cp.xyz) < 0.5) continue;
    float d = abs(dot(cp.xyz, pos - 0.5) + cp.w);
    if (d < best) { best = d; n = normalize(cp.xyz); }
  }
  return dot(n, V) < 0.0 ? -n : n;
}

void main() {
  bool tissueBg = meridianLayerOpt[0].z > 0.5;
  bool volOn = meridianVolAny;
  float drawOpacity = renderDrawAmbientOcclusionXY.y;
  // When a background tissue preset owns both colour and depth (no volumetric overlays, no drawing layer, no
  // un-hidden extra overlays), niivueMain()'s output is never read, so skip the redundant raymarch pass completely.
  bool skipNii = meridianLook != 0 && meridianLayers >= 1 && tissueBg && !volOn && (!meridianHasExtra || meridianExtraHidden) && drawOpacity <= 0.0;
  if (!skipNii) niivueMain();
  else { fColor = vec4(0.0); if (tissueBg) gl_FragDepth = 1.0; }
  if (meridianLook == 0 || meridianLayers < 1 || (fColor.a <= 0.0 && !tissueBg && !volOn)) {
    if (meridianDrs.z > 0.0 && fColor.a <= 0.0) discard;
    return;
  }
  // Same ray set-up as NiiVue's: same start, direction, clip ranges and jitter.
  vec3 start = meridianRayStart();
  vec3 backPosition = GetBackPosition(start);
  vec3 dir = normalize(backPosition - start);
  float len = length(backPosition - start);
  float lenVox = length((texVox * start) - (texVox * backPosition));
  if ((lenVox < 0.5) || (len > 3.0)) {
    if (meridianDrs.z > 0.0) discard;
    return;
  }
  float sliceSize = len / lenVox;
  vec4 deltaDir = vec4(dir * sliceSize, sliceSize);
  bool hdOn = meridianHD.w > 0.5;
  float stepMul = meridianHD.x;
  vec4 deltaStep = deltaDir * stepMul;
  vec2 sampleRange = vec2(0.0, len);
  bool hasClip = false;
  for (int i = 0; i < MAX_CLIP_PLANES; i++)
    clipSampleRange(dir, vec4(start, 0.0), clipPlanes[i], sampleRange, hasClip);
  bool isClip = (sampleRange.x > 0.0) || ((sampleRange.y < len) && (sampleRange.y > 0.0));
  bool noBg = false;
  if (isClipCutaway && sampleRange.x <= 0.0 && sampleRange.y >= len) {
    if (hasClip) noBg = true;
    else sampleRange = vec2(0.0, 0.0);
  }
  if (!isClipCutaway && sampleRange.x >= sampleRange.y) noBg = true;
  vec2 ovRange = isClipAllVolumes ? sampleRange : vec2(0.0, len);
  bool ovCut = isClipAllVolumes && isClipCutaway;
  bool noOv = isClipAllVolumes && noBg;
  bool anyOv = overlays >= 1.0 || drawOpacity > 0.0;

  // Fast pass to the first occupied sample (1 voxel steps when overlays could be thin).
  float fast = sliceSize * (meridianHD.y > 0.0 ? meridianHD.y : (anyOv ? 1.0 : 1.9));
  vec4 dFast = vec4(dir * fast, fast);
  vec4 sp = vec4(start, 0.0);
  bool found = false;
  while (sp.a <= len) {
    bool inBg = !noBg && !(skipSample(sp.a, sampleRange) ^^ isClipCutaway);
    bool inOv = anyOv && !noOv && !(skipSample(sp.a, ovRange) ^^ ovCut);
    bool inVolF = volOn && !noOv && !(skipSample(sp.a, ovRange) ^^ ovCut);
    if (inBg && (tissueBg ? meridianTissueOcc(sp.xyz) : texture(volume, sp.xyz).a > 0.01)) { found = true; break; }
    if (inOv) {
      if (texture(overlay, sp.xyz).a > 0.001) { found = true; break; }
      if (drawOpacity > 0.0 && texture(drawing, sp.xyz).r > 0.0) { found = true; break; }
    }
    if (inVolF && meridianVolOcc(sp.xyz)) { found = true; break; }
    for (float ks = ((drawOpacity > 0.0 || (!inBg && !inOv && !inVolF)) ? 1.0 : meridianSkipSteps(sp.xyz, dir, dFast.a, anyOv && !noOv, !noBg, tissueBg, volOn && !noOv)); ks > 0.0; ks -= 1.0) sp += dFast;
  }
  if (!found) { meridianFinishEmpty(tissueBg || volOn); return; }
  if (sp.a > dFast.a) sp -= dFast;
  float ran = meridianSampleIndex > 0 ? meridianRand2(meridianFragXY(), meridianSampleIndex).x : meridianNoise(meridianFragXY());
  if (!meridianInside) sp += deltaStep * ran * (isClip ? 1.41 : 1.0);
  else if (meridianSampleIndex > 0) sp += deltaStep * abs(ran);

  vec3 L = meridianLightDir(1.0);
  vec3 Ls = meridianLightDir(2.2);
  vec3 V = -normalize(rayDir);
  vec4 bgAcc = vec4(0.0);
  vec4 ovAcc = vec4(0.0);
  float bgFirst = 2.0 * len;
  float ovFarthest = len;
  bool bgDone = noBg;
  bool ovDone = !anyOv || noOv;
  // Volumetric overlays share the background's accumulator (bgAcc), so they finish with it.
  bool volDone = !volOn || noOv;
  vec4 lFirstA = vec4(2.0 * len);
  float bgOwn = 0.0; // the background's own accumulated alpha (unscaled by its opacity), volumetric mode only
  vec3 hitPos = sp.xyz;
  bool hitSet = false;
  float localShadow = 1.0;
  bool deepShadowDone = false;
  // First drawn background / overlay samples, recorded as NiiVue's loops do (its depth rule, for tissue presets).
  vec4 bgFirstHit = vec4(0.0, 0.0, 0.0, 2.0 * len);
  vec4 ovFirstHit = bgFirstHit;
  float ovFirstD = 2.0 * len; // overlays' own first-hit distance (ovFirstHit may be replaced by the background's below)
  // Only a sample that found nothing can be followed by a jump over empty cells.
  bool mayJump = true;
  while (sp.a <= len) {
    bool inBg = !bgDone && !(skipSample(sp.a, sampleRange) ^^ isClipCutaway);
    bool inOv = !ovDone && !(skipSample(sp.a, ovRange) ^^ ovCut);
    bool inVol = !volDone && !(skipSample(sp.a, ovRange) ^^ ovCut);
    if (bgDone && ovDone && volDone) break;
    if (!inBg && !inOv && !inVol) { sp += dFast; continue; }
    if (mayJump && drawOpacity <= 0.0) {
      float k = meridianSkipSteps(sp.xyz, dir, deltaStep.a, !ovDone, !bgDone, tissueBg, !volDone);
      if (k > 1.0) { for (; k > 0.0; k -= 1.0) sp += deltaStep; continue; }
    }
    vec4 bk = (inBg && !tissueBg) ? texture(volume, sp.xyz) : vec4(0.0);
    vec4 ok = inOv ? texture(overlay, sp.xyz) : vec4(0.0);
    // A tissue layer is occupied where its own transfer function draws something. Its value is fetched once here
    // with the same filter as its colour (tricubic on HD frames, so the gate has no voxel terracing) and reused.
    vec4 pkL = texture(meridianPack, sp.xyz);
    vec4 pkT = (meridianHD.z > 0.5 && ((inBg && tissueBg) || inVol)) ? meridianCubic(meridianPack, sp.xyz) : pkL;
    bool bgHit = inBg && (tissueBg ? meridianLayerColor(0, pkT.r).a > 0.0 : bk.a >= 0.01 && pkL.r >= -0.005);
    bool ovHit = inOv && ok.a >= 0.01;
    // This sample's drawn layers (background + volumetric overlays) when they share one accumulator.
    float vSumA = 0.0;
    vec3 vSumRgb = vec3(0.0);
    float vT = 1.0;
    mayJump = !bgHit && !ovHit;
    vec4 ovSample = vec4(0.0);
    if (bgHit || ovHit) {
      vec4 pkN = meridianAnyDiscrete ? meridianPackNearest(sp.xyz) : pkL;
      if (bgHit) {
        float uSample = meridianLayerOpt[0].y > 0.5 ? pkN.r : (tissueBg ? pkT.r : pkL.r);
        vec4 c = meridianLayerColor(0, uSample);
        if (meridianOptics.z > 0.0) {
          float hullVal = texture(meridianAO, sp.xyz).g;
          float peelFrac = clamp(meridianOptics.z / 35.0, 0.0, 0.96);
          c.a *= smoothstep(peelFrac - 0.04, peelFrac + 0.04, hullVal);
        }
        c.a *= meridianGate(0, sp.xyz, uSample);
        if (c.a > 0.004) {
          vec4 g = texture(meridianGrad, sp.xyz);
          if (meridianOptics.y > 0.0) {
            c.a *= mix(1.0, smoothstep(0.015, 0.26, g.a), meridianOptics.y * 0.85);
          }
          if (c.a > 0.004) {
            // The first drawn sample entered through a clip plane (within a jittered step or two of the range edge):
            // this is the cut face, lit as a surface facing the viewer instead of the interior colour.
            bool cutFace = false;
            if (c.a >= 0.01 && bgFirstHit.a > len) {
              // Independent of step quantisation: the fast pass, its back-step and the out-of-range skips all move in
              // dFast increments, and the jitter adds up to 1.41 deltaSteps.
              float tol = 2.0 * dFast.a + 1.5 * deltaStep.a;
              cutFace = isClipCutaway
                ? (sampleRange.y > 0.0 && sampleRange.y < len && abs(sp.a - sampleRange.y) < tol)
                : (sampleRange.x > 0.0 && abs(sp.a - sampleRange.x) < tol);
            }
            if (c.a >= 0.01) {
              if (!hitSet) {
                hitPos = sp.xyz;
                hitSet = true;
                localShadow = meridianShadowFactor(sp.xyz, Ls, ran);
              }
              if (bgFirst > len) bgFirst = sp.a + sliceSize * stepMul;
              if (bgFirstHit.a > len) bgFirstHit = sp + deltaDir;
              if (lFirstA[0] > len) lFirstA[0] = sp.a + sliceSize;
            }
            float bgRaw = min(c.a / max(meridianLayerOpt[0].x, 1e-4), 1.0); // alpha before the layer opacity (volumetric ghosting below)
            c.a = meridianStepAlpha(c.a, stepMul);
            float surf = smoothstep(0.03, 0.30, g.a);
            vec3 gn = normalize(g.xyz * 2.0 - 1.0);
            if (tissueBg) {
              float uDeep = max(uSample, max(texture(meridianPack, sp.xyz + gn / texVox * 1.4).r, texture(meridianPack, sp.xyz + gn / texVox * 2.6).r));
              c.rgb = meridianLayerColor(0, uDeep).rgb;
            }
            if (cutFace) { gn = meridianCutNormal(sp.xyz, V); surf = 1.0; }
            vec3 giN = gn;
            if (meridianSampleIndex > 0) {
              vec2 r2 = meridianRand2(meridianFragXY(), meridianSampleIndex);
              giN = normalize(gn + 0.18 * vec3(r2.x - 0.5, r2.y - 0.5, (r2.x + r2.y) * 0.5 - 0.5));
            }
            if (!deepShadowDone && (bgAcc.a + (1.0 - bgAcc.a) * c.a) >= 0.45) {
              deepShadowDone = true;
              localShadow = min(localShadow, meridianShadowFactor(sp.xyz, Ls, ran));
            }
            vec3 lit = meridianMatte(c.rgb, gn, surf, L, V) * meridianAOFactor(sp.xyz, giN, V, surf, cutFace ? 0.0 : meridianLayerMat[0].y, c.rgb);
            lit += meridianSubsurface(c.rgb, sp.xyz, giN, surf, L, V, meridianLayerMat[0].w);
            if (meridianSampleIndex > 0) {
              vec3 vn = dot(giN, V) < 0.0 ? -giN : giN;
              lit += meridianIndirectGI(0, c.rgb, sp.xyz, vn, surf, L, meridianLayerMat[0].y);
            }
            if (meridianLayerMat[0].x > 0.0) lit += meridianLayerMat[0].x * meridianSpec(gn, L, V, surf, meridianLayerMat[0].z);
            lit = meridianSurfaceFx(lit, gn, surf, L, V, meridianLayerMat[0].z);
            lit *= meridianMultiBounce(localShadow, c.rgb);
            vec3 rgb = meridianGrade(lit);
            if (volOn) {
              // The background fades as a whole, not per sample: its own accumulated alpha bgOwn (from the unscaled
              // transfer function) enters the shared accumulator as op * bgOwn, so a thick T1 at opacity 0.3 is a
              // 30 % ghost the overlays inside it show through (the plain path's final alpha * backOpacity, kept
              // per sample so the order against the overlays holds). op = 1 reduces to the plain per-sample alpha.
              float op0 = meridianLayerOpt[0].x;
              float nOwn = bgOwn + (1.0 - bgOwn) * meridianStepAlpha(bgRaw, stepMul);
              float aEff = op0 * (nOwn - bgOwn) / max(1.0 - op0 * bgOwn, 1e-4);
              bgOwn = nOwn;
              vSumA += aEff;
              vSumRgb += rgb * aEff;
              vT *= 1.0 - aEff;
            } else {
              bgAcc += (1.0 - bgAcc.a) * vec4(rgb * c.a, c.a);
              if (bgAcc.a > 0.95) bgDone = true;
            }
          }
        }
      }
      if (ovHit) {
        vec4 comb = vec4(0.0);
        for (int i = 1; i < ${CINE_MAX_LAYERS}; i++) {
          if (i >= meridianLayers) break;
          if (meridianLayerOpt[i].z > 0.5) continue; // a volumetric overlay: marched below, not through the baked alpha
          vec4 c = meridianLayerColor(i, meridianLayerOpt[i].y > 0.5 ? pkN[i] : pkL[i]);
          if (c.a > 0.0) {
            float a = c.a + comb.a * (1.0 - c.a);
            comb = vec4((c.rgb * c.a + comb.rgb * comb.a * (1.0 - c.a)) / a, a);
          }
        }
        if (comb.a > 0.004) {
          float mag;
          vec3 n = meridianOverlayNormal(sp.xyz, mag);
          float osurf = smoothstep(0.03, 0.30, mag);
          // Regular overlays (labels, lesions, statistical maps) sit inside the brain where background meridianAO
          // is occluded by construction: shade them with key/fill matte + surface FX without background AO or shadow.
          vec3 ovLit = meridianSurfaceFx(meridianMatte(comb.rgb, n, osurf, L, V), n, osurf, L, V, 0.45);
          ovSample = vec4(meridianGrade(ovLit), comb.a);
          if (meridianHasExtra && !meridianExtraHidden) {
            // Layers beyond the cap (or with an unsupported colormap) are only in the merged baked texel,
            // together with ours and without a way to separate them: show the baked colour under ours.
            float a = ovSample.a + ok.a * (1.0 - ovSample.a);
            ovSample = vec4((ovSample.rgb * ovSample.a + ok.rgb * ok.a * (1.0 - ovSample.a)) / a, a);
          }
        } else if (meridianHasExtra && !meridianExtraHidden) {
          ovSample = ok; // beyond the layer cap or an unsupported colormap: NiiVue's baked colour
        }
      }
    }
    if ((!ovHit || (volOn && ovSample.a <= 0.0)) && inOv && drawOpacity > 0.0) {
      float dv = texture(drawing, sp.xyz).r;
      if (dv > 0.0) ovSample = drawColor(dv, drawOpacity);
    }
    // Volumetric overlays: colour and alpha from the layer's own transfer function at this same sample (not gated by
    // NiiVue's baked overlay alpha), own normal and material, combined with the background sample above.
    if (inVol) {
      for (int i = 1; i < ${CINE_MAX_LAYERS}; i++) {
        if (i >= meridianLayers) break;
        if (meridianLayerOpt[i].z < 0.5) continue;
        vec4 c = meridianLayerColor(i, pkT[i]);
        if (c.a <= 0.0) continue;
        if (meridianOptics.z > 0.0) {
          float hullVal = texture(meridianAO, sp.xyz).g;
          float peelFrac = clamp(meridianOptics.z / 35.0, 0.0, 0.96);
          c.a *= smoothstep(peelFrac - 0.04, peelFrac + 0.04, hullVal);
        }
        c.a *= meridianGate(i, sp.xyz, pkT[i]);
        if (c.a <= 0.004) continue;
        float mag;
        vec3 n = meridianPackNormal(i, sp.xyz, mag);
        if (meridianOptics.y > 0.0) c.a *= mix(1.0, smoothstep(0.015, 0.26, mag), meridianOptics.y * 0.85);
        if (c.a >= 0.01) {
          if (!hitSet) {
            hitPos = sp.xyz;
            hitSet = true;
            localShadow = meridianShadowFactor(sp.xyz, Ls, ran);
          }
          if (bgFirst > len) bgFirst = sp.a + sliceSize * stepMul;
          if (bgFirstHit.a > len) bgFirstHit = sp + deltaDir;
          if (lFirstA[i] > len) lFirstA[i] = sp.a + sliceSize;
        }
        if (c.a > 0.004) {
          c.a = meridianStepAlpha(c.a, stepMul);
          float surf = smoothstep(0.03, 0.30, mag);
          vec3 vn = n;
          if (meridianSampleIndex > 0) {
            vec2 r2 = meridianRand2(meridianFragXY(), meridianSampleIndex);
            vn = normalize(n + 0.18 * vec3(r2.x - 0.5, r2.y - 0.5, (r2.x + r2.y) * 0.5 - 0.5));
          }
          vec3 lit = meridianMatte(c.rgb, n, surf, L, V) * meridianAOFactor(sp.xyz, vn, V, surf, meridianLayerMat[i].y, c.rgb);
          lit += meridianSubsurface(c.rgb, sp.xyz, vn, surf, L, V, meridianLayerMat[i].w);
          if (meridianSampleIndex > 0) {
            vec3 gnV = dot(vn, V) < 0.0 ? -vn : vn;
            lit += meridianIndirectGI(i, c.rgb, sp.xyz, gnV, surf, L, meridianLayerMat[i].y);
          }
          if (meridianLayerMat[i].x > 0.0) lit += meridianLayerMat[i].x * meridianSpec(n, L, V, surf, meridianLayerMat[i].z);
          lit = meridianSurfaceFx(lit, n, surf, L, V, meridianLayerMat[i].z);
          lit *= meridianMultiBounce(localShadow, c.rgb);
          vSumA += c.a;
          vSumRgb += meridianGrade(lit) * c.a;
          vT *= 1.0 - c.a;
        }
      }
    }
    // One front-to-back accumulator: this sample's layers combine to alpha 1 - prod(1 - a_i) with the alpha-weighted colour.
    if (volOn && vSumA > 0.0) {
      float aS = 1.0 - vT;
      bgAcc += (1.0 - bgAcc.a) * vec4(vSumRgb / vSumA * aS, aS);
      if (bgAcc.a > 0.95) { bgDone = true; volDone = true; }
      mayJump = false;
    }
    if (ovSample.a >= 0.01) {
      if (ovFirstHit.a > len) ovFirstHit = sp;
      ovFirstD = min(ovFirstD, sp.a);
      ovSample.a = meridianStepAlpha(ovSample.a * renderOverlayBlend, stepMul);
      ovSample.rgb *= ovSample.a;
      ovAcc = (1.0 - ovAcc.a) * ovSample + ovAcc;
      ovFarthest = sp.a + sliceSize * stepMul;
      if (ovAcc.a > 0.95) ovDone = true;
    }
    sp += deltaStep;
  }
  if (bgAcc.a <= 0.0 && ovAcc.a <= 0.0) { meridianFinishEmpty(tissueBg || volOn); return; }
  // A tissue preset decides what is visible, so tracts are tested against its first drawn sample, or the overlays'
  // if nearer (NiiVue's rule at every background opacity).
  vec4 ovOwnHit = ovFirstHit;
  if ((tissueBg || volOn) && bgFirstHit.a < ovFirstHit.a) ovFirstHit = bgFirstHit;
  if (tissueBg || volOn) gl_FragDepth = ovFirstHit.a < len ? frac2ndc(ovFirstHit.xyz) : 1.0;
  // Tone map each accumulated colour once, after the ray loop (not per sample); the accumulators are premultiplied.
  bgAcc.rgb = meridianToneMap(bgAcc.rgb / max(bgAcc.a, 1e-4)) * bgAcc.a;
  ovAcc.rgb = meridianToneMap(ovAcc.rgb / max(ovAcc.a, 1e-4)) * ovAcc.a;
  fColor = bgAcc;
  // With volumetric overlays the background's opacity is already inside the shared accumulator (ghosting above), so the
  // final alpha must not apply backOpacity a second time (that would fade the overlays inside it too).
  fColor.a = volOn ? bgAcc.a / 0.95 : (bgAcc.a / 0.95) * backOpacity;
  if (ovAcc.a > 0.0) {
    float backNearest = bgFirst < len ? bgFirst : len;
    float overMix = ovAcc.a;
    if (fColor.a <= 0.0) {
      overMix = 1.0;
    } else if (ovFarthest > backNearest) {
      float dx = (ovFarthest - backNearest) / 1.73;
      dx = fColor.a * pow(dx, 0.3);
      overMix *= 1.0 - dx;
    }
    fColor.rgb = mix(fColor.rgb, ovAcc.rgb, overMix);
    fColor.a = max(fColor.a, ovAcc.a);
  }
  // Depth cue: the composite (colour premultiplied by about fColor.a) fades toward the background with the nearest
  // first hit's depth. Colour only: alpha and depth are never touched.
  float tw = clamp(fColor.a, 1e-4, 1.0);
  if (meridianFx.z > 0.0) {
    float d = clamp(min(bgFirst, ovFirstD) / 1.73, 0.0, 1.0);
    fColor.rgb = mix(fColor.rgb, meridianBack * tw, 0.8 * meridianFx.z * d);
  }
  // An opaque mesh the native depth rule hides behind this volume is composited here, with the layers' own opacities
  // (see meridianMeshSeen in viewerDepth.ts). A tissue background uses the first hits computed above.
  vec4 meshSeen = vec4(0.0);
  if (meridianMeshOn) {
    float dBg = tissueBg ? (bgFirstHit.a < len ? frac2ndc(bgFirstHit.xyz) : 2.0) : meridianDBg;
    float dOv = (tissueBg || volOn) ? (ovOwnHit.a < len ? frac2ndc(ovOwnHit.xyz) : 2.0) : meridianDOv;
    if (volOn) meshSeen = meridianMeshSeenVol(lFirstA, start, dir, len, dOv, clamp(ovAcc.a / 0.95, 0.0, 1.0), fColor.a);
    else meshSeen = meridianMeshSeen(dBg, dOv, clamp(ovAcc.a / 0.95, 0.0, 1.0), fColor.a);
  }
  if (meridianSampleIndex > 0) {
    float outA = clamp(fColor.a, 0.0, 1.0);
    vec3 outRgb = outA > 1e-4 ? clamp(fColor.rgb, 0.0, 1.0) : vec3(0.0);
    // The mesh takes meshSeen.a of what lies behind the volume: comp = C*an + T*mesh + (1 - an - T)*back.
    vec3 comp = outRgb * outA + meshSeen.a * meshSeen.rgb + (1.0 - outA - meshSeen.a) * meridianBack;
    fColor = vec4(meridianLinearAccum(comp), 1.0);
  } else if (meshSeen.a > 0.0) {
    meridianMeshOver(fColor, meshSeen);
  }
}
`;

// niivueMain's two fast passes (background first hit, overlay first hit) step one lattice sample at a time.
const BG_FAST_STEP = 'if (val > 0.01)\n\t\t\tbreak;\n\t\tsamplePos += deltaDirFast; //advance ray position';
const OV_FAST_STEP = 'if (val > 0.001)\n\t\t\tbreak;\n\t\tsamplePos += deltaDirFast; //advance ray position';

// The background loop of niivueMain, up to its early termination. A frame that recolours takes only its depth
// from it (the first hit is recorded before this point), so the colour accumulation can stop right there.
const BG_COLOUR_LOOP = 'colAcc= (1.0 - colAcc.a) * colorSample + colAcc;\n\t\t\tif ( colAcc.a > earlyTermination )';

// Empty-space skipping over the coarse occupancy bricks (layerTextures.ts, unit 11). From a sample whose
// cell is empty (for the channels still being searched), the number of whole steps to the first lattice
// sample outside that cell. The lattice is kept, and the cell's one-voxel
// margin covers a trilinear footprint at its edge, so the samples jumped over are exactly samples that
// the one-step loop would have found empty. The jump is the same repeated float addition the loop does
// (cheap ALU, no fetches), so the sample positions, and with them the image and depth, are bit-identical.
const SKIP_GLSL = `
uniform bool meridianDepthOnly;
uniform highp sampler3D meridianBrick;
uniform bool meridianBrickOn;
uniform int meridianBrickLevels;
float meridianSkipSteps(vec3 pos, vec3 dir, float stepLen, bool useOv, bool useBg, bool tfBg, bool useVol) {
  if (!meridianBrickOn) return 1.0;
  // Coarsest empty cell first (about 32, 16, then 8 voxels): long empty stretches take a few hops.
  for (int lv = ${BRICK_LEVELS - 1}; lv >= 0; lv--) {
    if (lv > meridianBrickLevels) continue;
    vec3 b = vec3(textureSize(meridianBrick, lv));
    vec3 q = pos * b;
    ivec3 c = ivec3(clamp(floor(q), vec3(0.0), b - 1.0));
    vec4 o = texelFetch(meridianBrick, c, lv);
    if ((useOv && o.r > 0.0) || (useBg && (tfBg ? o.b : o.g) > 0.0) || (useVol && o.a > 0.0)) continue;
    vec3 edge = vec3(c) + step(vec3(0.0), dir);
    float t = 1e9;
    if (abs(dir.x) > 1e-6) t = min(t, (edge.x - q.x) / (dir.x * b.x));
    if (abs(dir.y) > 1e-6) t = min(t, (edge.y - q.y) / (dir.y * b.y));
    if (abs(dir.z) > 1e-6) t = min(t, (edge.z - q.z) / (dir.z * b.z));
    return max(1.0, ceil(t / stepLen));
  }
  return 1.0;
}`;

// Tokens the appended main relies on; if NiiVue or viewerDepth renames one, fail loudly here.
const REQUIRED_SOURCE = [
  'void main() {', 'vec3 GetBackPosition(', 'void clipSampleRange(', 'bool skipSample', 'vec4 drawColor(',
  'uniform float backOpacity;', 'uniform float renderOverlayBlend;', 'uniform int backgroundMasksOverlays;',
  'uniform bool isClipAllVolumes;', 'uniform bool isClipCutaway;', 'uniform vec4 clipPlanes[MAX_CLIP_PLANES];',
  'uniform vec2 renderDrawAmbientOcclusionXY;', 'uniform float overlays;', 'uniform vec3 texVox;', 'uniform vec3 volScale;',
  'uniform vec3 rayDir;', 'uniform bool meridianOverlayHide;',
  'uniform bool meridianBackgroundDepth;', 'float frac2ndc(', 'vec3 meridianRayStart(',
  'in vec3 vColor;', 'out vec4 fColor;',
  'void meridianPlainMain() {', 'uniform bool meridianMeshOn;', 'uniform vec4 meridianDrs;', 'ivec2 meridianFragPx(', 'vec2 meridianFragXY(', 'vec4 meridianMeshSeen(', 'void meridianMeshOver(', 'float meridianDBg', 'uniform highp sampler2D meridianMeshColor;', 'uniform highp sampler2D meridianMeshDepth;',
];

/** Builds the cinematic fragment source from viewerDepth's patched plain raycast shader. */
export function buildCineFragment(patchedSource: string): string {
  for (const token of REQUIRED_SOURCE) {
    if (!patchedSource.includes(token)) throw new Error(`Unsupported NiiVue raycast shader: cine anchor "${token}" changed`);
  }
  for (const anchor of [BG_FAST_STEP, OV_FAST_STEP, BG_COLOUR_LOOP]) {
    if (patchedSource.split(anchor).length !== 2) throw new Error('Unsupported NiiVue raycast shader: cine march anchor changed');
  }
  if (patchedSource.split('void main() {').length !== 2 || patchedSource.includes('niivueMain')) {
    throw new Error('Unsupported NiiVue raycast shader: cine main anchor changed');
  }
  // niivueMain's two fast passes skip empty cells (SKIP_GLSL): same samples, same colour and depth, fewer fetches.
  const nii = patchedSource
    .replace(BG_COLOUR_LOOP, BG_COLOUR_LOOP.replace('colAcc.a > earlyTermination', 'colAcc.a > earlyTermination || meridianDepthOnly'))
    .replace(BG_FAST_STEP, BG_FAST_STEP.replace('samplePos += deltaDirFast;', 'for (float ks = meridianSkipSteps(samplePos.xyz, dir, deltaDirFast.a, false, true, false, false); ks > 0.0; ks -= 1.0) samplePos += deltaDirFast;'))
    .replace(OV_FAST_STEP, OV_FAST_STEP.replace('samplePos += deltaDirFast;', 'for (float ks = (drawOpacity > 0.0 ? 1.0 : meridianSkipSteps(samplePos.xyz, dir, deltaDirFast.a, true, false, false, false)); ks > 0.0; ks -= 1.0) samplePos += deltaDirFast;'));
  // The plain main (meridianPlainMain) and its wrapper (plain colour + mesh composite, which stays for the frames that keep
  // NiiVue's colour) both precede the new main; the skip helpers go before the first, which uses them.
  return nii.replace('void meridianPlainMain() {', `${SKIP_GLSL}\nvoid meridianPlainMain() {`).replace('void main() {', 'void niivueMain() {') + CINE_UNIFORMS + CINE_MAIN;
}

const UNIFORMS = [
  'meridianLook', 'meridianLayers', 'meridianAnyDiscrete', 'meridianHasExtra', 'meridianExtraHidden', 'meridianLayerMap[0]', 'meridianLayerOpt[0]',
  'meridianTone', 'meridianLight', 'meridianAOP', 'meridianFx', 'meridianBack', 'meridianLayerMat[0]', 'meridianLayerGate[0]', 'meridianVolAny', 'meridianHD', 'meridianBrick', 'meridianDepthOnly', 'meridianBrickOn', 'meridianBrickLevels', 'meridianPack', 'meridianTF', 'meridianGrad', 'meridianAO',
  'meridianOptics', 'meridianLightAngles',
  'meridianSampleIndex', 'meridianAccum',
] as const;

export const ACCUM_UNIT = 9;

// NiiVue's samplers by unit. Its uniform scan keeps only the last name of a multi-name declaration
// (`uniform highp sampler3D volume, overlay;`), so every sampler is bound explicitly here.
const SAMPLER_UNITS: [string, number][] = [
  ['volume', 0], ['colormap', 1], ['overlay', 2], ['matCap', 5], ['gradient', 6], ['drawing', 7],
  ['paqd', 8], ['meridianAccum', ACCUM_UNIT], ['drawSmoothed', 10],
  ['meridianMeshColor', MESH_COLOR_UNIT], ['meridianMeshDepth', MESH_DEPTH_UNIT],
  ['meridianBrick', CINE_UNITS.brick], ['meridianTF', CINE_UNITS.tf], ['meridianPack', CINE_UNITS.pack], ['meridianGrad', CINE_UNITS.grad], ['meridianAO', CINE_UNITS.ao],
];

function shaderSource(gl: WebGL2RenderingContext, program: WebGLProgram, type: number): string {
  const s = (gl.getAttachedShaders(program) ?? []).find(sh => gl.getShaderParameter(sh, gl.SHADER_TYPE) === type);
  if (!s) throw new Error('Cannot inspect NiiVue raycast shaders');
  return gl.getShaderSource(s) ?? '';
}

const NOTHING_TO_RECOLOUR = 'no recolourable volume yet';

type StatusListener = (status: CineStatus) => void;

export const CINE_PROGRESSIVE_SAMPLES = 12;

export function setCineProgressive(nv: any, enabled: boolean): void {
  if (!nv) return;
  nv.__meridianProgressive = enabled;
  const host = hostOf(nv) ?? (nv.gl ? ensureHost(nv) : null);
  if (host) {
    const changed = host.progressiveEnabled !== enabled;
    host.progressiveEnabled = enabled;
    if (changed) {
      host.resetProgressive();
      if (!enabled && host.active) {
        host.clearProgressiveStatus();
      }
      if (host.active) nv.drawScene?.();
    }
  }
}

/** Brain-mask images permuted to RAS once (their buffer identity keys LayerTextures' prepared-mask memo). */
const permutedMasks = new WeakMap<object, ReturnType<typeof permuteToRAS>>();

/**
 * Sets (or clears, with null) the brain mask that gates tissue presets with a `gate` (tissue.ts). Each layer cuts it at
 * its own preset's `dilateMm`. The mask is permuted to RAS on the CPU (its own grid), turned into a distance field, and resampled on the GPU
 * into the AO texture's B channel (layerTextures.ts setGateMask). While cinematic is inactive a mask is ignored (the owner re-applies it on activation) but a clear still reaches both the
 * tissue window and the GPU mask source, so a subject switch cannot leave the old mask to be baked later. Once active
 * it is kept until replaced, across texture rebuilds. Layers whose mask is cleared or unusable peel instead.
 */
export function setCineGateMask(nv: any, mask: any | null): void {
  const host = hostOf(nv);
  // A clear must reach the tissue window AND the GPU mask source even while cinematic is inactive, else a later activation bakes a stale mask.
  if (!host?.active) {
    if (!mask) { setTissueGateMask(nv, null); host?.setGateMask(null); }
    return;
  }
  let input = null;
  if (mask?.img && mask.hdr && mask.dimsRAS && mask.img2RASstep && mask.img2RASstart) {
    // Evaluated at every write, against the then-current background (a swap or rebuild re-maps the mask).
    const affine = () => overlayAffine(nv, mask);
    if (affine()) {
      // permuteToRAS reads a layer; a pass-through window (u = value) leaves the mask's values as they are.
      // Memoised per mask image, so the RAS buffer keeps its identity and LayerTextures can skip the distance field.
      let own = permutedMasks.get(mask);
      if (!own) {
        own = permuteToRAS({ index: 1, volume: mask, mn: 0, r: 1, calMin: 0, type: 0, opacity: 1, discrete: true, lut: [], shift: 0 });
        permutedMasks.set(mask, own);
      }
      const pix = (mask.pixDimsRAS as number[] | undefined)?.slice(1, 4) as [number, number, number] | undefined;
      input = { data: own.data, dims: own.dims, affine, spacing: pix && pix.every((x: number) => x > 0) ? pix : undefined };
    }
  }
  // Gated MRI presets take their percentile window inside the mask: re-resolve the layers (also on clear).
  setTissueGateMask(nv, mask?.img ? mask : null);
  host.invalidateLayers();
  host.setGateMask(input);
  nv.drawScene?.();
}

export function getCineProgressive(nv: any): boolean {
  return hostOf(nv)?.progressiveEnabled ?? !!nv?.__meridianProgressive;
}

/** Idle time after the last view change before the refined (HD) frame is drawn. */
export const LOD_SETTLE_MS = 30;
/** Two content changes closer than this (ms) are one continuous drag (see updateTool). */
const TOOL_BURST_MS = 400;
/** Upper bound of the wait, for slow frames. */
const LOD_SETTLE_MAX_MS = 120;
/**
 * Ray steps while the view is dragged: the recolour march takes coarser steps and trilinear fetches.
 * Opacity is step-corrected, so the look matches the settled frame; NiiVue's own pass (colour, depth) is untouched.
 */
export const LOD_MOVING = { step: 1.15, fast: 2.0 };

/** Dynamic resolution of the moving frames (dynamicResolution.ts): frame-gap budget and bounds. */
export const DYN_RES = {
  /** A smoothed gap between moving frames above this (ms) lowers the scale; below `fastMs` it may rise again. */
  slowMs: 24, fastMs: 14,
  /** Gaps over this are a pause in the gesture, not a frame period; over `gestureMs` the gesture is a new one. */
  pauseMs: 60, gestureMs: 250,
  min: 0.35,
};

/** Pins (number) or releases (null) the moving-frame scale, or switches the reduced-resolution pass off (tests, bench). */
export function setCineDynamicResolution(nv: any, opts: { enabled?: boolean; scale?: number | null; settled?: boolean }): void {
  const host = hostOf(nv);
  if (!host) return;
  if (opts.enabled !== undefined) host.dyn.enabled = opts.enabled;
  if (opts.scale !== undefined) host.dyn.fixed = opts.scale;
  if (opts.settled !== undefined) host.dyn.settled = opts.settled;
}

/** True when every visible overlay the recolour pass leaves to NiiVue's baked colour is drawn as glass instead,
 *  so that baked colour must not show (planning-safe hides it with meridianOverlayHide). */
export function extraOverlaysHidden(volumes: any[], layerVolumes: ReadonlySet<any>, glass: ReadonlySet<any> | null): boolean {
  if (!glass) return false;
  const extras = volumes.filter((v, i) => i > 0 && v.opacity > 0 && !layerVolumes.has(v));
  return extras.length > 0 && extras.every(v => glass.has(v));
}

/** One cinematic program + textures per NiiVue instance. Attached as nv.__meridianCine. */
class CineHost {
  params: CineParams = { ...DEFAULT_CINE_PARAMS };
  status: CineStatus = { state: 'off', reason: null, bytes: 0, layers: 0 };
  progressiveEnabled = false;
  private sampleIndex = 0;
  private accumSig = '';
  private accumTex: WebGLTexture | null = null;
  private accumSize = '';
  private accumRaf: any = null;
  private listeners = new Set<StatusListener>();
  private shader: any = null;
  private base: any = null;
  private loc = new Map<string, WebGLUniformLocation | null>();
  private textures: LayerTextures;
  private layers: CineLayer[] = [];
  private extra = 0;

  private cancelAccum(): void {
    if (this.accumRaf !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.accumRaf);
      else clearTimeout(this.accumRaf);
      this.accumRaf = null;
    }
  }

  resetProgressive(): void {
    this.cancelAccum();
    this.sampleIndex = 0;
    this.accumSig = '';
  }

  clearProgressiveStatus(): void {
    this.setStatus({
      state: this.status.state,
      reason: this.status.reason,
      bytes: this.status.bytes,
      layers: this.status.layers,
      aoFailed: this.aoFailed,
    });
  }

  private freeAccum(): void {
    this.cancelAccum();
    if (this.accumTex) {
      this.gl.deleteTexture(this.accumTex);
      this.accumTex = null;
      this.accumSize = '';
    }
  }
  /** Volumes whose voxels were edited in place since the last sync (markCineVolumeDirty), with the merged edited box
   *  (RAS voxel indices) or null = unknown: their channels are rewritten, only inside the box when it is known. */
  private dirty = new Map<unknown, CarveBox | null>();
  /** NiiVue re-baked a layer (opacity, colormap, affine, ...): resync, but channels repack only when their key changed. */
  private refreshed = false;
  private sig = '';
  /** Bumped when a layer's tissue preset or modality changes: the textures resync on the next frame. */
  private tissueRev = 0;
  private failedSig: string | null = null;
  /** This frame renders niivueMain's colour only (nothing to recolour, or a feature we do not reproduce). */
  private skip = false;
  private verifyFrames = 0;
  private loggedReason: string | null = null;
  /** Bricks are current for this frame (set by prepare; the skip uniform follows it). */
  private bricksReady = false;
  private bricksBroken = false;
  private aoFailed = false;
  private carveMoving = false;
  /** Empty-space skipping on (tests switch it off to prove the image does not depend on it). */
  bricksEnabled = true;
  /** Interactive level of detail: a dragged view draws the coarse frame, an idle one the refined (HD) frame. */
  private lod = {
    sig: '', moving: false, timer: null as ReturnType<typeof setTimeout> | null, waiters: [] as Array<() => void>,
    /** Time of the last view change and the smoothed gap between changes (the frame period while dragging; kept across drags). */
    last: -Infinity, period: 60,
  };
  /** Redraws caused by a tool or slider (not a view change): two content changes within TOOL_BURST_MS are one drag. */
  private tool = { key: '', meshes: [] as unknown[], at: -Infinity };
  /** Moving frames render the volume at a fraction of the tile (see dynamicScale). `fixed` pins the scale (tests, bench). */
  readonly dyn = { enabled: true, settled: false, tool: false, fixed: null as number | null, scale: 1, ema: 16, last: -Infinity };
  /** Frame counters (tests and the bench). */
  readonly lodStats = { lodFrames: 0, hdFrames: 0, refines: 0 };
  private readonly restoreRefresh: () => void;

  constructor(private nv: any, private gl: WebGL2RenderingContext) {
    this.progressiveEnabled = !!nv?.__meridianProgressive;
    this.textures = new LayerTextures(gl);
    this.textures.aoDelayMs = 150;
    this.textures.onAoDue = () => {
      try { nv.drawScene?.(); } finally { this.flushSettledWaiters(); }
    };
    // NiiVue refreshes every layer on any updateGLVolume (opacity tick, mesh add, sort): that invalidates the
    // bricks (its baked textures) and the atlas / AO keys only. Voxel edits are marked by markCineVolumeDirty.
    const refresh = nv.refreshLayers;
    if (typeof refresh === 'function') {
      // Only while the look is on: otherwise nothing consumes the set and it would pin closed volumes.
      const wrapped = (...args: unknown[]) => {
        // A refresh that changes nothing the textures are built from (mesh add, tract edit, redundant updateGLVolume)
        // leaves the bricks, atlas and AO alone; a voxel edit is announced by markCineVolumeDirty instead.
        if (this.active && this.refreshChanged()) { this.refreshed = true; this.textures.invalidateBricks(); }
        return refresh.apply(nv, args);
      };
      nv.refreshLayers = wrapped;
      this.restoreRefresh = () => { if (nv.refreshLayers === wrapped) nv.refreshLayers = refresh; };
    } else {
      this.restoreRefresh = () => {};
    }
  }

  get active(): boolean { return this.status.state === 'active'; }
  /** True once a brain mask has been resampled into the AO texture (harness readback). */
  get gateBound(): boolean { return this.textures.gateBound; }
  setGateMask(mask: Parameters<LayerTextures['setGateMask']>[0]): void { this.textures.setGateMask(mask); }

  /** What NiiVue's baked layer textures (and the pack) depend on, as of the last sync; null = nothing synced. */
  private syncedState: { sig: string; imgs: unknown[] } | null = null;
  /** True when the volumes differ from what the textures were last synced with (cheap; no colormap lookups). */
  refreshChanged(): boolean {
    const s = this.syncedState;
    if (!s) return true;
    const cur = layerRefreshState(this.nv);
    return cur.sig !== s.sig || cur.imgs.length !== s.imgs.length || cur.imgs.some((m, i) => m !== s.imgs[i]);
  }

  /** The volume's voxels changed in place: its channel is repacked on the next frame. */
  markDirty(volume: unknown, box?: CarveBox): void {
    if (!this.active) return; // nothing consumes the set while off; it would pin closed volumes
    // Unknown (null) wins and stays until consumed; known boxes merge.
    const prev = this.dirty.get(volume);
    this.dirty.set(volume, box && prev !== null ? (prev ? mergeBox(prev, box) : box) : null);
    this.textures.invalidateBricks();
    // A carve stroke draws the coarse frame like a dragged view; the refined one follows once strokes pause.
    if (box) {
      this.carveMoving = true;
      this.markMoving();
    }
  }

  /** A layer's tissue preset / modality changed (or tissue presets were switched on or off): rebuild what depends on them. */
  invalidateLayers(): void {
    this.tissueRev++;
    this.textures.invalidateBricks();
  }
  /**
   * Linear scale (0..1) of this frame's offscreen volume pass relative to the tile while the view is moving; null on every
   * settled, progressive or HD frame (drawn straight into the tile as always). Adaptive: a gesture starts at 1/DPR (0.5 on a 2x display, else 1) and steps down while the
   * smoothed gap between moving frames exceeds the budget (the frame period when GPU bound), back up if it is very short.
   */
  dynamicScale(now: number = performance.now()): number | null {
    const d = this.dyn;
    if (!d.enabled || !this.active || this.skip || this.params.hd < 0.5) {
      d.last = -Infinity;
      return null;
    }
    const c = this.gl.canvas as { width?: number; clientWidth?: number } | null | undefined;
    const cw = typeof c?.width === 'number' && Number.isFinite(c.width) && c.width > 0 ? c.width : 0;
    const clw = typeof c?.clientWidth === 'number' && Number.isFinite(c.clientWidth) && c.clientWidth > 0 ? c.clientWidth : cw;
    const ratio = cw > 0 ? cw / Math.max(1, clw) : 1;
    // Cap 3D raycasting on HiDPI/Retina displays (DPR >= 1.5) to ~1x CSS pixel density while keeping 2D, tracts,
    // and glass sharp at native DPR. 1x displays stay direct (`null`) when settled unless `dyn.settled` is pinned.
    const cap = ratio >= 1.5 ? clampDynScale(1 / ratio, DYN_RES.min) : 1;
    if (!this.lod.moving) {
      d.last = -Infinity;
      if (ratio >= 1.5) return cap;
      return d.settled ? 1 : null;
    }
    // Tool frames stay direct on 1x (full 1x) unless `tool` is on; on Retina keep the 1x CSS cap.
    if (this.carveMoving && !d.tool) {
      d.last = -Infinity;
      return ratio >= 1.5 ? cap : null;
    }
    if (d.fixed !== null) return clampDynScale(d.fixed, 0.1);
    const gap = now - d.last;
    d.last = now;
    if (!(gap < DYN_RES.gestureMs)) {
      d.scale = cap;
      d.ema = DYN_RES.fastMs + 2;
    } else if (gap < DYN_RES.pauseMs) {
      d.ema = 0.85 * d.ema + 0.15 * gap;
      if (d.ema > DYN_RES.slowMs) d.scale = Math.max(DYN_RES.min, d.scale * 0.9);
      else if (d.ema < DYN_RES.fastMs) d.scale = Math.min(cap, d.scale * 1.04);
    }
    return clampDynScale(d.scale, DYN_RES.min);
  }

  /**
   * A continuous parameter drag (feel / opacity / transfer-function slider) or a tract-edit preview changes what is drawn, not
   * the view. The first change draws the full frame; a second one within TOOL_BURST_MS makes the burst a drag, so its frames are
   * coarse (the moving path, reduced resolution) until the input pauses and the full frame follows, as after a camera move.
   * Hover, AO bake completion and the refine frame itself change none of the inputs below.
   */
  private updateTool(): void {
    if (this.params.hd < 0.5 || !this.dyn.enabled || !this.dyn.tool) return;
    const nv = this.nv;
    const meshes: unknown[] = ((nv.meshes ?? []) as any[]).map(m => m?.pts);
    const key = [JSON.stringify(this.params), this.sig, (nv.volumes ?? []).map((v: any) => v.opacity).join(','), JSON.stringify(nv.opts?.backColor ?? [])].join('|');
    const t = this.tool;
    const changed = t.key !== '' && (key !== t.key || meshes.length !== t.meshes.length || meshes.some((m, i) => m !== t.meshes[i]));
    t.key = key;
    t.meshes = meshes;
    if (!changed) return;
    const now = performance.now();
    const burst = now - t.at < TOOL_BURST_MS;
    t.at = now;
    if (burst) this.markMoving();
  }

  /** True while a refined frame is pending after a view change. */
  get moving(): boolean { return this.lod.moving; }

  private isSettling(): boolean {
    if (this.lod.moving) return true;
    return this.active && !this.skip && (this.params.ao > 0 || this.params.shadow > 0) && this.textures.aoPending;
  }

  private flushSettledWaiters(): void {
    if (this.isSettling()) return;
    for (const w of this.lod.waiters.splice(0)) w();
  }

  /** Resolves once the view is idle and any deferred AO rebake + refined frame have been drawn (immediately if already settled). */
  whenSettled(): Promise<void> {
    return this.isSettling() ? new Promise(resolve => { this.lod.waiters.push(resolve); }) : Promise.resolve();
  }

  private clearLod(): void {
    if (this.lod.timer !== null) clearTimeout(this.lod.timer);
    this.lod.timer = null;
    this.lod.sig = '';
    this.lod.moving = false;
    this.carveMoving = false;
    for (const w of this.lod.waiters.splice(0)) w();
  }

  private viewSignature(): string {
    const nv = this.nv;
    const sc = nv.scene ?? {};
    const canvas = this.gl.canvas as HTMLCanvasElement;
    return [sc.renderAzimuth, sc.renderElevation, sc.volScaleMultiplier, Array.from(sc.pan2Dxyzmm ?? []).join(','),
      JSON.stringify(sc.clipPlaneDepthAziElevs ?? []), canvas?.width, canvas?.height].join('|');
  }

  /** A changed view means the user is moving it: coarse frames until it has been still for LOD_SETTLE_MS. */
  private updateLod(): void {
    if (this.params.hd < 0.5) { this.clearLod(); return; }
    const sig = this.viewSignature();
    const changed = this.lod.sig !== '' && sig !== this.lod.sig;
    this.lod.sig = sig;
    if (changed) this.markMoving();
  }

  /** Coarse frames until nothing has asked for movement for a settle delay (view changes and carve strokes). */
  private markMoving(): void {
    if (this.progressiveEnabled && this.active) {
      this.resetProgressive();
      if (this.status.sample !== 1 || this.status.converged !== false) {
        this.setStatus({ ...this.status, sample: 1, maxSamples: CINE_PROGRESSIVE_SAMPLES, converged: false });
      }
    }
    if (this.params.hd < 0.5) return;
    const now = performance.now();
    const gap = now - this.lod.last;
    // Slow frames must not look like "stopped": wait over a frame period for the next change.
    // Gaps longer than a slow frame are separate gestures, not a frame period.
    if (gap < 250) this.lod.period = 0.7 * this.lod.period + 0.3 * gap;
    this.lod.last = now;
    this.lod.moving = true;
    if (this.lod.timer !== null) clearTimeout(this.lod.timer);
    const delay = Math.min(LOD_SETTLE_MAX_MS, Math.max(LOD_SETTLE_MS, 1.2 * this.lod.period));
    this.lod.timer = setTimeout(() => {
      this.lod.timer = null;
      if (!this.active) { for (const w of this.lod.waiters.splice(0)) w(); return; }
      this.lod.moving = false;
      this.carveMoving = false;
      this.lodStats.refines++;
      try { this.nv.drawScene?.(); } finally { this.flushSettledWaiters(); }
    }, delay);
  }
  owns(shader: unknown): boolean { return !!this.shader && shader === this.shader; }

  subscribe(cb: StatusListener): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private setStatus(next: CineStatus): void {
    this.status = next;
    for (const cb of this.listeners) cb(next);
  }

  /** Swaps NiiVue to the cinematic program. Throws (state restored) if it cannot. */
  activate(params: Partial<CineParams>): void {
    Object.assign(this.params, params);
    if (this.active) return;
    const nv = this.nv;
    const gl = this.gl;
    // A real failure is retried only when the volume set has changed since.
    if (this.status.state === 'fallback' && this.failedSig === volumesSignature(nv)) {
      throw new Error(this.status.reason ?? 'cinematic look unavailable');
    }
    const patch = nv.__meridianPatchShader;
    if (typeof patch !== 'function') throw new Error('viewer depth patch is not installed');
    if (!this.shader) {
      const base = patch(nv.renderVolumeShader);
      const vertex = shaderSource(gl, base.program, gl.VERTEX_SHADER);
      const fragment = buildCineFragment(shaderSource(gl, base.program, gl.FRAGMENT_SHADER));
      const shader = new base.constructor(gl, vertex, fragment);
      if (!gl.getProgramParameter(shader.program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(shader.program);
        this.deleteProgram(shader);
        throw new Error(`cinematic program failed to link: ${log}`);
      }
      // NiiVue registers shader.uniforms.clipPlanes ("clipPlanes[0]") and the sampler units here only; without
      // it its draw never uploads the clip planes to this program and the cinematic look ignores the clip.
      if (typeof nv.initRenderShader === 'function') nv.initRenderShader(shader, nv.gradientTextureAmount ?? 0);
      this.loc.clear();
      for (const name of UNIFORMS) this.loc.set(name, gl.getUniformLocation(shader.program, name));
      const missing = UNIFORMS.filter(name => this.loc.get(name) === null);
      if (missing.length) {
        this.deleteProgram(shader);
        throw new Error(`cinematic program is missing uniforms: ${missing.join(', ')}`);
      }
      this.base = base;
      this.shader = shader;
    }
    // Build the textures now, so a failure never reaches the screen.
    // Nothing recolourable yet (no volumes, RGB / label-LUT background) is a skip state, not a failure:
    // frames show NiiVue's colour and prepare() picks the look up once a supported volume set appears.
    const ready = this.ensureTextures();
    copyProgramUniforms(gl, this.base.program, this.shader.program);
    gl.useProgram(this.shader.program);
    for (const [name, unit] of SAMPLER_UNITS) {
      const l = gl.getUniformLocation(this.shader.program, name);
      if (l !== null) gl.uniform1i(l, unit);
    }
    bindDrawingSampler(gl, this.shader.program);
    nv.renderShader = nv.renderVolumeShader = this.shader;
    this.verifyFrames = 2;
    this.loggedReason = null;
    this.skip = !ready;
    const prog = ready && this.progressiveEnabled ? { sample: 1, maxSamples: CINE_PROGRESSIVE_SAMPLES, converged: false } : {};
    this.setStatus({ state: 'active', reason: ready ? null : NOTHING_TO_RECOLOUR, bytes: this.textures.bytes, layers: ready ? this.layers.length : 0, ...prog });
  }

  /**
   * Back to viewerDepth's plain program, carrying over the live uniform state. Asking for planning-safe
   * (or another look) clears an earlier fallback; the fallback path itself keeps it.
   */
  deactivate(keepFallback = false): void {
    const nv = this.nv;
    this.freeAccum();
    // The value pack and gradient are the big allocations: free them whenever the look is left.
    this.textures.release();
    this.clearLod();
    this.bricksReady = this.bricksBroken = this.aoFailed = false;
    this.sig = '';
    this.syncedState = null;
    this.dirty.clear();
    this.refreshed = false;
    if (this.shader && this.base) {
      if (!this.gl.isContextLost() && this.active) copyProgramUniforms(this.gl, this.shader.program, this.base.program);
      if (nv.renderShader === this.shader) nv.renderShader = this.base;
      if (nv.renderVolumeShader === this.shader) nv.renderVolumeShader = this.base;
    }
    if (this.status.state === 'active' || (this.status.state === 'fallback' && !keepFallback)) {
      this.setStatus({ state: 'off', reason: null, bytes: this.textures.bytes, layers: 0 });
    }
  }

  /** Logs once per distinct reason, goes back to planning-safe and records why. */
  fail(reason: string, error?: unknown): void {
    if (this.loggedReason !== reason) {
      console.error('[cine] cinematic look unavailable, using planning-safe:', reason, error ?? '');
      this.loggedReason = reason;
    }
    try { this.deactivate(true); } catch (e) { console.error('[cine] could not restore the plain program', e); }
    this.failedSig = volumesSignature(this.nv);
    this.setStatus({ state: 'fallback', reason, bytes: 0, layers: 0 });
  }

  /** Syncs the textures with the volumes. False when there is nothing recolourable right now. */
  private ensureTextures(): boolean {
    const sig = `${volumesSignature(this.nv)}#${this.params.tissue > 0.5 ? this.tissueRev : 'off'}`;
    if (sig === this.sig && !this.refreshed && this.dirty.size === 0 && this.textures.ready) return true;
    const layers = selectCineLayers(this.nv, this.params.tissue > 0.5 ? v => resolveTissueLayer(this.nv, v) : undefined);
    if (!layers) return false;
    this.textures.sync(this.nv, layers, this.dirty);
    this.dirty.clear();
    this.refreshed = false;
    this.layers = layers;
    this.sig = sig;
    this.syncedState = layerRefreshState(this.nv);
    const overlays = (this.nv.volumes as any[]).filter((v, i) => i > 0 && v.opacity > 0).length;
    this.extra = Math.max(0, overlays - (layers.length - 1));
    return true;
  }

  /** Features niivueMain draws that the recolour pass does not: those frames keep NiiVue's colour. */
  private unsupportedFeature(): string | null {
    const nv = this.nv;
    // smooth drawing and probabilistic-atlas layers (clip planes are drawn: the cut face is shaded in CINE_MAIN)
    if ((nv.opts?.smoothDrawing ?? 0) > 0) return 'smooth drawing active';
    if ((nv.volumes as any[]).some((v, i) => i > 0 && v.hdr?.datatypeCode === 2304)) return 'probabilistic atlas layer';
    return null;
  }

  /** Per frame, before NiiVue's drawImage3D: keep textures current and bound. */
  prepare(): void {
    if (!this.active) return;
    // Errors raised before the first cinematic frame are not this program's.
    if (this.verifyFrames > 0) while (this.gl.getError() !== this.gl.NO_ERROR) { /* drain */ }
    this.skip = false;
    this.bricksReady = false;
    const feature = this.unsupportedFeature();
    if (feature) {
      this.skip = true;
      if (this.status.reason !== feature) this.setStatus({ ...this.status, reason: feature });
      return;
    }
    try {
      // No volumes yet, or one NiiVue is mid-way through replacing: this frame is NiiVue's own colour,
      // and the look stays on (a transient state is not a failure).
      if (!(this.nv.volumes?.length)) {
        this.skip = true;
        if (this.status.reason !== NOTHING_TO_RECOLOUR) this.setStatus({ state: 'active', reason: NOTHING_TO_RECOLOUR, bytes: 0, layers: 0 });
        return;
      }
      const hadBoxedDirty = [...this.dirty.values()].some(b => b !== null);
      if (!this.ensureTextures()) {
        this.skip = true;
        if (this.status.reason !== NOTHING_TO_RECOLOUR) this.setStatus({ state: 'active', reason: NOTHING_TO_RECOLOUR, bytes: 0, layers: 0 });
        return;
      }
      if (!this.aoFailed && (this.params.ao > 0 || this.params.shadow > 0 || this.layers.some(l => l.gate))) {
        // The hull (peel gate) and the brain mask (gate) live in the AO texture. A failed AO bake costs only the AO/shadow terms, never the whole look.
        try { this.textures.ensureAO(this.layers); } catch (e) {
          console.error('[cine] ambient occlusion unavailable, rendering without it:', e);
          this.params.ao = 0;
          this.params.shadow = 0;
          this.aoFailed = true;
        }
      }
      this.updateLod();
      this.updateTool();
      if ((hadBoxedDirty || this.carveMoving) && this.lod.moving) {
        this.bricksReady = false;
      } else {
        this.prepareBricks();
      }
      this.textures.bind();
      if (!this.progressiveEnabled || this.lod.moving || this.params.hd < 0.5 || this.skip) {
        this.resetProgressive();
      } else {
        const pSig = `${this.viewSignature()}|${this.sig}|${this.textures.stats.channelWrites.length}|${this.textures.stats.aoBakes}|${this.textures.stats.gateWrites}${this.textures.gateBound ? 1 : 0}|${this.nv.__meridianDrawRev ?? 0}|${this.nv.__meridianDrawn ? 1 : 0}|${this.nv.drawOpacity ?? 0}|${JSON.stringify(this.params)}|${JSON.stringify(this.nv.opts?.backColor ?? [])}`;
        if (pSig !== this.accumSig) {
          this.resetProgressive();
          this.accumSig = pSig;
        }
      }
      const prog = this.progressiveEnabled
        ? {
            sample: this.sampleIndex + 1,
            maxSamples: CINE_PROGRESSIVE_SAMPLES,
            converged: !this.lod.moving && (this.sampleIndex + 1) >= CINE_PROGRESSIVE_SAMPLES,
          }
        : {};
      if (this.status.bytes !== this.textures.bytes || this.status.layers !== this.layers.length || this.status.reason || !!this.status.aoFailed !== this.aoFailed) {
        this.setStatus({ state: 'active', reason: null, bytes: this.textures.bytes, layers: this.layers.length, aoFailed: this.aoFailed, ...prog });
      }
      if (this.lod.waiters.length) this.flushSettledWaiters();
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e), e);
    }
  }

  /** Empty-space skipping is a pure speed-up: if its textures cannot be built the frame just runs without. */
  private prepareBricks(): void {
    this.bricksReady = false;
    if (this.bricksBroken || !this.bricksEnabled) return;
    try {
      this.textures.ensureBricks(this.nv, this.layers);
      this.bricksReady = true;
    } catch (e) {
      this.bricksBroken = true;
      console.error('[cine] empty-space skipping unavailable, rendering without it:', e);
    }
  }

  /** Sets this frame's cinematic uniforms on the (already in use) program. */
  bindUniforms(): void {
    if (!this.active) return;
    const gl = this.gl;
    const loc = (n: string) => this.loc.get(n) ?? null;
    // niivueMain skips with the bricks too, so this is set on every frame, skipped ones included.
    // A recolour frame needs niivueMain's depth only; a frame that keeps NiiVue's colour needs all of it, and
    // the plain look (hd off) is the reference that stays exactly as it was.
    gl.uniform1i(loc('meridianDepthOnly'), this.skip || this.params.hd < 0.5 ? 0 : 1);
    gl.uniform1i(loc('meridianBrickOn'), this.bricksReady ? 1 : 0);
    gl.uniform1i(loc('meridianBrickLevels'), this.textures.brickLevels);
    if (this.skip) { gl.uniform1i(loc('meridianLook'), 0); return; }
    const glass = getGlassVolumes(this.nv);
    const { map, opt } = layerUniforms(this.layers, glass);
    gl.uniform1i(loc('meridianLook'), 1);
    gl.uniform1i(loc('meridianLayers'), this.layers.length);
    gl.uniform1i(loc('meridianHasExtra'), this.extra > 0 ? 1 : 0);
    gl.uniform1i(loc('meridianExtraHidden'), this.extra > 0 && extraOverlaysHidden(this.nv.volumes ?? [], new Set(this.layers.map(l => l.volume)), glass) ? 1 : 0);
    gl.uniform1i(loc('meridianAnyDiscrete'), this.layers.some(l => l.discrete) ? 1 : 0);
    gl.uniform4fv(loc('meridianLayerMap[0]'), map);
    gl.uniform4fv(loc('meridianLayerOpt[0]'), opt);
    gl.uniform2f(loc('meridianTone'), this.params.contrast, 1 / Math.max(0.05, this.params.gamma));
    gl.uniform2f(loc('meridianLight'), this.params.ambient, this.params.diffuse);
    // Strength 0, or no baked texture yet, switches both off exactly (the shader returns 1.0 early).
    const aoOn = !!this.textures.ao;
    gl.uniform2f(loc('meridianAOP'), aoOn ? this.params.ao : 0, aoOn ? this.params.shadow : 0);
    const { specular, rim, depthCue, exposure, subsurface, boundary, peelMm, oversample, lightAzimuth, lightElevation } = this.params;
    gl.uniform4f(loc('meridianFx'), specular, rim, depthCue, exposure);
    gl.uniform4f(loc('meridianOptics'), subsurface, boundary, peelMm, oversample);
    const azRad = (lightAzimuth * Math.PI) / 180;
    const elRad = (lightElevation * Math.PI) / 180;
    gl.uniform2f(loc('meridianLightAngles'), azRad, elRad);
    const bc = this.nv.opts?.backColor ?? [1, 1, 1];
    gl.uniform3f(loc('meridianBack'), bc[0], bc[1], bc[2]);
    gl.uniform4fv(loc('meridianLayerMat[0]'), layerMaterials(this.layers));
    gl.uniform4fv(loc('meridianLayerGate[0]'), layerGates(this.layers, this.textures.gateBound, aoOn));
    gl.uniform1i(loc('meridianVolAny'), hasVolumetricOverlay(this.layers) ? 1 : 0);
    gl.uniform1i(loc('meridianSampleIndex'), this.sampleIndex);
    gl.uniform1i(loc('meridianAccum'), ACCUM_UNIT);
    if (this.sampleIndex > 0 && this.accumTex) {
      const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
      gl.activeTexture(gl.TEXTURE0 + ACCUM_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
      gl.activeTexture(prevActive);
    }
    if (this.params.hd < 0.5) {
      gl.uniform4f(loc('meridianHD'), 1, 0, 0, 0);
    } else if (this.lod.moving) {
      this.lodStats.lodFrames++;
      gl.uniform4f(loc('meridianHD'), LOD_MOVING.step, LOD_MOVING.fast, 0, 1);
    } else {
      this.lodStats.hdFrames++;
      gl.uniform4f(loc('meridianHD'), 1 / this.params.oversample, 0, 1, 1);
    }
  }

  /** After NiiVue's drawImage3D: a GL error on the first cinematic frames means a bad program. */
  verify(dres?: Pick<DynamicResolution, 'lastPass' | 'copyLastColor'>): void {
    if (!this.active) return;
    if (this.verifyFrames > 0) {
      this.verifyFrames--;
      const gl = this.gl;
      const err = gl.getError();
      if (err !== gl.NO_ERROR) this.fail(`GL error 0x${err.toString(16)} drawing the cinematic program`);
    }
    if (this.active && !this.skip && this.progressiveEnabled && !this.lod.moving && this.params.hd >= 0.5) {
      const gl = this.gl;
      const pass = dres?.lastPass ?? null;
      const w = pass ? pass.width : (gl.drawingBufferWidth || (gl.canvas as any)?.width || 0);
      const h = pass ? pass.height : (gl.drawingBufferHeight || (gl.canvas as any)?.height || 0);
      const floatFmt = !!pass?.float;
      if (w > 0 && h > 0 && typeof gl.copyTexSubImage2D === 'function') {
        const sizeKey = `${w}x${h}:${floatFmt ? '16f' : '8'}`;
        const prevActive = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
        gl.activeTexture(gl.TEXTURE0 + ACCUM_UNIT);
        const targetChanged = !this.accumTex || this.accumSize !== sizeKey;
        if (targetChanged) {
          if (this.accumTex) gl.deleteTexture(this.accumTex);
          this.accumTex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
          if (floatFmt) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
          } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          }
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          this.accumSize = sizeKey;
          // If the backing target resized or changed format mid-accumulation, restart sample numbering cleanly.
          if (this.sampleIndex > 0) this.sampleIndex = 0;
        } else {
          gl.bindTexture(gl.TEXTURE_2D, this.accumTex);
        }
        // Under DynamicResolution (e.g. HiDPI capped settled frames), read directly from the offscreen FBO at (w, h)
        // so progressive passes stay texel-locked instead of drifting by the upsample's half-texel filter offset.
        const copied = pass && dres ? dres.copyLastColor() : false;
        if (!copied) gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
        gl.activeTexture(prevActive);
        const doneSamples = this.sampleIndex + 1;
        const converged = doneSamples >= CINE_PROGRESSIVE_SAMPLES;
        if (doneSamples === 1 || doneSamples % 2 === 0 || converged) {
          this.setStatus({ ...this.status, sample: doneSamples, maxSamples: CINE_PROGRESSIVE_SAMPLES, converged });
        }
        if (doneSamples < CINE_PROGRESSIVE_SAMPLES && this.accumRaf === null) {
          const sched = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: () => void) => setTimeout(fn, 16);
          this.accumRaf = sched(() => {
            this.accumRaf = null;
            if (!this.active || !this.progressiveEnabled || this.lod.moving) return;
            this.sampleIndex++;
            this.nv.drawScene?.();
          });
        }
      }
    }
  }

  private deleteProgram(shader: any): void {
    for (const s of this.gl.getAttachedShaders(shader.program) ?? []) this.gl.deleteShader(s);
    this.gl.deleteProgram(shader.program);
  }

  dispose(): void {
    this.deactivate();
    this.restoreRefresh();
    this.textures.destroy();
    if (this.shader && !this.gl.isContextLost()) this.deleteProgram(this.shader);
    this.shader = this.base = null;
    this.listeners.clear();
  }
}

function hostOf(nv: any): CineHost | null {
  return nv?.__meridianCine ?? null;
}

function ensureHost(nv: any): CineHost {
  let host = hostOf(nv);
  if (!host) {
    if (!nv.gl) throw new Error('NiiVue has no WebGL context');
    host = new CineHost(nv, nv.gl as WebGL2RenderingContext);
    nv.__meridianCine = host;
  }
  return host;
}

/**
 * Switches the 3D view to the cinematic (recolour) program. Never throws: on any failure the
 * plain program is restored, the reason is logged once and the status becomes 'fallback'.
 * Returns whether the cinematic program is now on screen.
 */
export function activateCine(nv: any, params: Partial<CineParams> = {}): boolean {
  let host: CineHost;
  try { host = ensureHost(nv); } catch (e) {
    console.error('[cine] cannot install the cinematic program', e);
    return false;
  }
  try {
    host.activate(params);
    return true;
  } catch (e) {
    host.fail(e instanceof Error ? e.message : String(e), e);
    return false;
  }
}

export function deactivateCine(nv: any, opts: { keepFallback?: boolean } = {}): void {
  hostOf(nv)?.deactivate(opts.keepFallback ?? false);
}

export function isCineActive(nv: any): boolean {
  return hostOf(nv)?.active ?? false;
}

export function getCineStatus(nv: any): CineStatus {
  return hostOf(nv)?.status ?? { state: 'off', reason: null, bytes: 0, layers: 0 };
}

export function subscribeCineStatus(nv: any, cb: StatusListener): () => void {
  try { return ensureHost(nv).subscribe(cb); } catch { return () => {}; }
}

export function getCineParams(nv: any): CineParams {
  return { ...(hostOf(nv)?.params ?? DEFAULT_CINE_PARAMS) };
}

/** Live contrast / gamma / shading changes (the later UI calls this). Clamped, redraws. */
export function setCineParams(nv: any, patch: Partial<CineParams>): void {
  const host = hostOf(nv) ?? ensureHost(nv);
  const clamp = (v: number, lo: number, hi: number, fallback: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
  const p = host.params;
  if (patch.contrast !== undefined) p.contrast = clamp(patch.contrast, 0.5, 3, p.contrast);
  if (patch.gamma !== undefined) p.gamma = clamp(patch.gamma, 0.3, 3, p.gamma);
  if (patch.ambient !== undefined) p.ambient = clamp(patch.ambient, 0, 1.5, p.ambient);
  if (patch.diffuse !== undefined) p.diffuse = clamp(patch.diffuse, 0, 2, p.diffuse);
  if (patch.ao !== undefined) p.ao = clamp(patch.ao, 0, 1.5, p.ao);
  if (patch.shadow !== undefined) p.shadow = clamp(patch.shadow, 0, 1, p.shadow);
  if (patch.specular !== undefined) p.specular = clamp(patch.specular, 0, 1, p.specular);
  if (patch.rim !== undefined) p.rim = clamp(patch.rim, 0, 1, p.rim);
  if (patch.depthCue !== undefined) p.depthCue = clamp(patch.depthCue, 0, 1, p.depthCue);
  if (patch.exposure !== undefined) p.exposure = clamp(patch.exposure, 0.5, 2, p.exposure);
  if (patch.hd !== undefined) p.hd = clamp(Math.round(patch.hd), 0, 1, p.hd);
  if (patch.oversample !== undefined) p.oversample = clamp(patch.oversample, 1, 4, p.oversample);
  if (patch.tissue !== undefined) p.tissue = clamp(Math.round(patch.tissue), 0, 1, p.tissue);
  if (patch.subsurface !== undefined) p.subsurface = clamp(patch.subsurface, 0, 1, p.subsurface);
  if (patch.boundary !== undefined) p.boundary = clamp(patch.boundary, 0, 1, p.boundary);
  if (patch.peelMm !== undefined) p.peelMm = clamp(patch.peelMm, 0, 40, p.peelMm);
  if (patch.lightAzimuth !== undefined) p.lightAzimuth = clamp(patch.lightAzimuth, -180, 180, p.lightAzimuth);
  if (patch.lightElevation !== undefined) p.lightElevation = clamp(patch.lightElevation, -90, 90, p.lightElevation);
  nv.drawScene?.();
}

/** Everything a NiiVue layer refresh can change without touching `volumesSignature`: grids, windows, buffers. */
export function layerRefreshState(nv: any): { sig: string; imgs: unknown[] } {
  const volumes: any[] = nv.volumes ?? [];
  const sig = [
    volumesSignature(nv),
    nv.opts?.isAlphaClipDark ? 1 : 0,
    ...volumes.map(v => [
      Array.from(v.matRAS ?? []).join(','), v.hdr?.scl_slope, v.hdr?.scl_inter, v.cal_minNeg, v.cal_maxNeg, v.colormapNegative,
      v.isTransparentBelowCalMin ? 1 : 0, v.alphaThreshold ? 1 : 0, v.colormapLabel?.lut?.length ?? 0, v.hdr?.datatypeCode,
    ].join(',')),
  ].join('|');
  return { sig, imgs: volumes.flatMap(v => [v.img, v.colormapLabel]) };
}

/** A volume's voxels were edited in place (resection carve, wand erase, peel, label remap): repack its channel (only inside `box`, RAS voxel indices of the volume, when given). */
export function markCineVolumeDirty(nv: any, volume: unknown, box?: CarveBox): void {
  hostOf(nv)?.markDirty(volume, box);
}

/** The layer's tissue preset or modality changed: resync the cinematic textures on the next frame and redraw. */
export function refreshCineLayers(nv: any): void {
  hostOf(nv)?.invalidateLayers();
  nv.drawScene?.();
}
