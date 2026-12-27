// Reduced-resolution volume pass for the cinematic look while the view is being moved.
//
// begin() redirects NiiVue's raycast of the 3D tile into an offscreen colour + depth target that is `scale` times the tile
// size; end() composites it back into the tile (bilinear colour, nearest depth, depth written, so meshes, tracts and glass
// drawn afterwards at full resolution still depth-test against the volume). Nothing here applies to a settled frame: the
// caller only uses it for coarse "moving" frames, and the settled frame is drawn straight into the tile as always.
//
// Never a failure: if the target cannot be built or a GL error shows up, begin() returns null (the caller draws at full
// resolution) and the feature stays off for the life of the context.

/** Texture units used for the composite (the mesh prepass units; their bindings are saved and restored). */
const COLOR_UNIT = 16;
const DEPTH_UNIT = 17;

/** Where a pixel of the reduced pass lies in the tile: full-resolution coordinate = origin + fragCoord * ratio. */
export type DrsRect = [originX: number, originY: number, ratioX: number, ratioY: number];

/** Quantised, clamped moving-frame scale (0.05 steps), 1 = no reduction. */
export function clampDynScale(s: number, min = 0.35): number {
  if (!Number.isFinite(s)) return 1;
  return Math.min(1, Math.max(min, Math.round(s * 20) / 20));
}

const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uColor;
uniform sampler2D uDepth;
uniform vec2 uOrigin;
uniform vec2 uRatio;
uniform ivec2 uSize;
uniform bool uExact;
out vec4 oColor;
vec4 fetchPre(ivec2 p) {
  vec4 c = texelFetch(uColor, p, 0);
  return vec4(c.rgb * c.a, c.a);
}
void main() {
  // Low-resolution coordinate of this pixel centre; interpolating the premultiplied colour keeps silhouettes clean.
  vec2 u = (gl_FragCoord.xy - uOrigin) * uRatio;
  ivec2 hi = uSize - 1;
  if (uExact) {
    // Scale 1: a 1:1 texel copy of the raw shader output, blended exactly as NiiVue's own draw would (SRC_ALPHA).
    ivec2 p = clamp(ivec2(floor(u)), ivec2(0), hi);
    float d1 = texelFetch(uDepth, p, 0).r;
    vec4 c = texelFetch(uColor, p, 0);
    if (c.a <= 0.0 && d1 >= 1.0) discard;
    oColor = c;
    gl_FragDepth = d1;
    return;
  }
  vec2 q = u - 0.5;
  ivec2 i0 = ivec2(floor(q));
  vec2 f = q - vec2(i0);
  ivec2 a = clamp(i0, ivec2(0), hi);
  ivec2 b = clamp(i0 + 1, ivec2(0), hi);
  vec4 m = mix(mix(fetchPre(ivec2(a.x, a.y)), fetchPre(ivec2(b.x, a.y)), f.x),
               mix(fetchPre(ivec2(a.x, b.y)), fetchPre(ivec2(b.x, b.y)), f.x), f.y);
  float d = texelFetch(uDepth, clamp(ivec2(floor(u)), ivec2(0), hi), 0).r;
  if (m.a <= 0.0 && d >= 1.0) discard;
  oColor = m;
  gl_FragDepth = d;
}`;

export class DynamicResolution {
  private fbo: WebGLFramebuffer | null = null;
  private color: WebGLTexture | null = null;
  private depth: WebGLTexture | null = null;
  private prog: WebGLProgram | null = null;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private cap = [0, 0];
  private floatColor = false;
  private lastSize: [number, number] | null = null;
  private broken = false;
  private active: null | {
    fbo: WebGLFramebuffer | null; vp: Int32Array; scissor: boolean; colorMask: boolean[]; depthMask: boolean;
    clearColor: Float32Array; clearDepth: number; size: [number, number]; ratio: [number, number]; exact: boolean;
  } = null;
  /** Frames drawn through the reduced pass (tests and the bench). */
  frames = 0;

  constructor(private gl: WebGL2RenderingContext) {}

  get unavailable(): boolean { return this.broken; }

  /** Metadata of the most recently completed reduced-res offscreen pass, or null if none is current. */
  get lastPass(): { width: number; height: number; float: boolean } | null {
    return this.lastSize ? { width: this.lastSize[0], height: this.lastSize[1], float: this.floatColor } : null;
  }

  /**
   * Copies the colour attachment of the last completed reduced-res pass at its native w x h grid
   * (avoiding the half-texel shift of end()'s bilinear upsample) into the currently bound GL_TEXTURE_2D.
   */
  copyLastColor(): boolean {
    const gl = this.gl, p = this.lastSize;
    if (!p || !this.fbo || !this.color || this.broken || gl.isContextLost?.()) return false;
    if (typeof gl.copyTexSubImage2D !== 'function') return false;
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo);
    try {
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, p[0], p[1]);
      return true;
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
    }
  }

  private free(): void {
    const gl = this.gl;
    if (!gl.isContextLost?.()) {
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      if (this.color) gl.deleteTexture(this.color);
      if (this.depth) gl.deleteTexture(this.depth);
    }
    this.fbo = this.color = this.depth = null;
    this.cap = [0, 0];
    this.floatColor = false;
    this.lastSize = null;
  }

  dispose(): void {
    this.free();
    if (this.prog && !this.gl.isContextLost?.()) this.gl.deleteProgram(this.prog);
    this.prog = null;
  }

  private buildProgram(): boolean {
    const gl = this.gl;
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    const p = gl.createProgram()!;
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error('[dynres] composite program failed to link', gl.getProgramInfoLog(p));
      gl.deleteProgram(p);
      return false;
    }
    this.prog = p;
    for (const n of ['uColor', 'uDepth', 'uOrigin', 'uRatio', 'uSize', 'uExact']) this.loc[n] = gl.getUniformLocation(p, n);
    return true;
  }

  /** (Re)allocates the target for a tile of W x H. Restores the bindings it touches. */
  private ensure(W: number, H: number): boolean {
    const gl = this.gl;
    if (this.fbo && this.cap[0] === W && this.cap[1] === H) return true;
    this.free();
    const unit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    const drawFbo = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prev = [COLOR_UNIT, DEPTH_UNIT].map(u => { gl.activeTexture(gl.TEXTURE0 + u); return gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null; });
    let ok = false;
    try {
      while (gl.getError() !== gl.NO_ERROR) { /* drain */ }
      gl.activeTexture(gl.TEXTURE0 + COLOR_UNIT);
      const color = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, color);
      // Half-float colour (when renderable): the raw shader output is stored unquantised, so the blend into the tile rounds
      // once, as NiiVue's own draw does.
      this.floatColor = !!gl.getExtension('EXT_color_buffer_float');
      if (this.floatColor) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, W, H, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.nearest();
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT);
      const depth = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, depth);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, W, H, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      this.nearest();
      const fbo = gl.createFramebuffer();
      this.color = color; this.depth = depth; this.fbo = fbo;
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
      ok = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE && gl.getError() === gl.NO_ERROR;
    } catch {
      ok = false;
    } finally {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
      gl.activeTexture(gl.TEXTURE0 + COLOR_UNIT); gl.bindTexture(gl.TEXTURE_2D, prev[0]);
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT); gl.bindTexture(gl.TEXTURE_2D, prev[1]);
      gl.activeTexture(unit);
    }
    if (!ok) {
      this.free();
      return false;
    }
    this.cap = [W, H];
    return true;
  }

  private nearest(): void {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /**
   * Redirects the following raycast into the reduced target (the current viewport is the tile). Returns the rect for
   * the shader's `meridianDrs`, or null when the frame stays at full resolution (nothing was changed then).
   */
  begin(scale: number): DrsRect | null {
    const gl = this.gl;
    if (!this.active) this.lastSize = null;
    if (this.broken || this.active || gl.isContextLost?.()) return null;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const W = vp[2], H = vp[3];
    const w = Math.min(W, Math.max(16, Math.round(W * scale))), h = Math.min(H, Math.max(16, Math.round(H * scale)));
    if (!(W > 32 && H > 32) || scale > 1) return null;
    if (!this.prog && !this.buildProgram()) { this.broken = true; return null; }
    if (!this.ensure(W, H)) { this.broken = true; console.error('[dynres] offscreen target unavailable: moving frames stay at full resolution'); return null; }
    this.active = {
      fbo: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      vp: new Int32Array(vp), scissor: gl.isEnabled(gl.SCISSOR_TEST),
      colorMask: gl.getParameter(gl.COLOR_WRITEMASK) as boolean[], depthMask: gl.getParameter(gl.DEPTH_WRITEMASK) as boolean,
      clearColor: gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array, clearDepth: gl.getParameter(gl.DEPTH_CLEAR_VALUE) as number,
      size: [w, h], ratio: [w / W, h / H], exact: w === W && h === H,
    };
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
    gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    return [vp[0], vp[1], W / w, H / h];
  }

  /** Drops an unfinished begin (the draw threw): the viewport and framebuffer are restored, nothing is composited. */
  abort(): void {
    const gl = this.gl, a = this.active;
    if (!a) return;
    this.active = null;
    this.lastSize = null;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, a.fbo);
    gl.viewport(a.vp[0], a.vp[1], a.vp[2], a.vp[3]);
    if (a.scissor) gl.enable(gl.SCISSOR_TEST);
    gl.colorMask(a.colorMask[0], a.colorMask[1], a.colorMask[2], a.colorMask[3]);
    gl.depthMask(a.depthMask);
    gl.clearColor(a.clearColor[0], a.clearColor[1], a.clearColor[2], a.clearColor[3]);
    gl.clearDepth(a.clearDepth);
  }

  /** Composites the reduced pass into the tile (colour over what is there, depth written) and restores all GL state. */
  end(): void {
    const gl = this.gl, a = this.active;
    if (!a) return;
    // What NiiVue's own raycast would have left behind (blend, cull, depth state): captured now, put back after.
    const s = {
      program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
      unit: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
      blend: gl.isEnabled(gl.BLEND), cull: gl.isEnabled(gl.CULL_FACE), depthTest: gl.isEnabled(gl.DEPTH_TEST), stencil: gl.isEnabled(gl.STENCIL_TEST),
      blendFunc: [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map(p => gl.getParameter(p) as number),
      depthFunc: gl.getParameter(gl.DEPTH_FUNC) as number,
    };
    const tex: (WebGLTexture | null)[] = [];
    for (const u of [COLOR_UNIT, DEPTH_UNIT]) { gl.activeTexture(gl.TEXTURE0 + u); tex.push(gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null); }
    this.abort();
    this.active = null;
    try {
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.ALWAYS);
      gl.depthMask(a.depthMask);
      gl.colorMask(a.colorMask[0], a.colorMask[1], a.colorMask[2], a.colorMask[3]);
      gl.enable(gl.BLEND);
      if (a.exact) gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.prog);
      gl.activeTexture(gl.TEXTURE0 + COLOR_UNIT); gl.bindTexture(gl.TEXTURE_2D, this.color);
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT); gl.bindTexture(gl.TEXTURE_2D, this.depth);
      gl.uniform1i(this.loc.uColor, COLOR_UNIT);
      gl.uniform1i(this.loc.uDepth, DEPTH_UNIT);
      gl.uniform2f(this.loc.uOrigin, a.vp[0], a.vp[1]);
      gl.uniform2f(this.loc.uRatio, a.ratio[0], a.ratio[1]);
      gl.uniform2i(this.loc.uSize, a.size[0], a.size[1]);
      gl.uniform1i(this.loc.uExact, a.exact ? 1 : 0);
      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.frames++;
      this.lastSize = a.size;
    } finally {
      gl.bindVertexArray(s.vao);
      gl.useProgram(s.program);
      gl.activeTexture(gl.TEXTURE0 + COLOR_UNIT); gl.bindTexture(gl.TEXTURE_2D, tex[0]);
      gl.activeTexture(gl.TEXTURE0 + DEPTH_UNIT); gl.bindTexture(gl.TEXTURE_2D, tex[1]);
      gl.activeTexture(s.unit);
      const set = (cap: number, on: boolean) => { if (on) gl.enable(cap); else gl.disable(cap); };
      set(gl.BLEND, s.blend); set(gl.CULL_FACE, s.cull); set(gl.DEPTH_TEST, s.depthTest); set(gl.STENCIL_TEST, s.stencil);
      gl.blendFuncSeparate(s.blendFunc[0], s.blendFunc[1], s.blendFunc[2], s.blendFunc[3]);
      gl.depthFunc(s.depthFunc);
      gl.depthMask(a.depthMask);
      gl.colorMask(a.colorMask[0], a.colorMask[1], a.colorMask[2], a.colorMask[3]);
    }
  }
}
