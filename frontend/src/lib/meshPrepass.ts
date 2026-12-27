// Offscreen colour + depth of the OPAQUE meshes (tracts, non-translucent surfaces), drawn with the real 3D mvp just
// before the volume ray caster. The caster samples it (units below) to composite a mesh that NiiVue's depth rule
// hides behind a faded volume, so tracts show through progressively instead of popping in at opacity < 1.
//
// Never visible on its own and never a failure: if the target cannot be built the feature is off and rendering is
// NiiVue's native one.

/** Texture units of the colour / depth textures. NiiVue touches 0-10, the cinematic program 11-15; 16 and 17 are free. */
export const MESH_COLOR_UNIT = 16;
export const MESH_DEPTH_UNIT = 17;

/**
 * Whether the see-through composite can change a pixel. At background opacity 1 the background factor is 0 wherever the
 * background is in front of a mesh, so only a translucent overlay (opacity < 1, or a drawing below 1) could matter.
 */
export function meshPrepassNeeded(backOpacity: number, overlayOpacities: Iterable<number>, translucentDrawing: boolean): boolean {
  if (backOpacity < 1) return true;
  if (translucentDrawing) return true;
  for (const o of overlayOpacities) if (o > 0 && o < 1) return true;
  return false;
}

export class MeshPrepass {
  private fbo: WebGLFramebuffer | null = null;
  private color: WebGLTexture | null = null;
  private depth: WebGLTexture | null = null;
  private w = 0;
  private h = 0;
  private broken = false;

  constructor(private gl: WebGL2RenderingContext) {}

  /** The textures to bind on MESH_COLOR_UNIT / MESH_DEPTH_UNIT after a successful render. */
  get textures(): { color: WebGLTexture | null; depth: WebGLTexture | null } { return { color: this.color, depth: this.depth }; }

  private free(): void {
    const gl = this.gl;
    if (gl.isContextLost?.()) { this.fbo = this.color = this.depth = null; return; }
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    if (this.color) gl.deleteTexture(this.color);
    if (this.depth) gl.deleteTexture(this.depth);
    this.fbo = this.color = this.depth = null;
    this.w = this.h = 0;
  }

  /** (Re)allocates for the drawing buffer. Restores every binding it touches. False when unusable. */
  private ensure(w: number, h: number): boolean {
    const gl = this.gl;
    if (this.fbo && this.w === w && this.h === h) return true;
    this.free();
    const unit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    const drawFbo = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    let ok = false;
    try {
      gl.activeTexture(gl.TEXTURE0 + MESH_COLOR_UNIT);
      const color = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, color);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.nearest();
      gl.activeTexture(gl.TEXTURE0 + MESH_DEPTH_UNIT);
      const depth = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, depth);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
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
      gl.activeTexture(gl.TEXTURE0 + MESH_COLOR_UNIT);
      if (!ok) gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(unit);
    }
    if (!ok) {
      this.free();
      this.broken = true;
      console.error('[mesh-prepass] offscreen target unavailable: tracts keep NiiVue native occlusion behind a faded volume');
      return false;
    }
    this.w = w; this.h = h;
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
   * Clears the target and runs `draw` into it (same viewport as the caller's current one, so gl_FragCoord addresses
   * the same texel). All GL state the draw may change is restored. Returns false when the feature is unavailable.
   * ponytail: the colour is not multisampled (the on-screen buffer may be); a mesh edge seen through a faded volume is
   * hard-edged. Upgrade: render into a multisampled renderbuffer and resolve with blitFramebuffer into this texture.
   */
  render(draw: () => void): boolean {
    const gl = this.gl;
    if (this.broken || gl.isContextLost?.()) return false;
    if ((gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number) <= MESH_DEPTH_UNIT) { this.broken = true; return false; }
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    if (!(w > 0 && h > 0) || !this.ensure(w, h)) return false;
    const saved = {
      draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      read: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      program: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
      unit: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
      colorMask: gl.getParameter(gl.COLOR_WRITEMASK) as boolean[],
      depthMask: gl.getParameter(gl.DEPTH_WRITEMASK) as boolean,
      depthFunc: gl.getParameter(gl.DEPTH_FUNC) as number,
      clearColor: gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array,
      clearDepth: gl.getParameter(gl.DEPTH_CLEAR_VALUE) as number,
      blendFunc: [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map(p => gl.getParameter(p) as number),
      cullMode: gl.getParameter(gl.CULL_FACE_MODE) as number,
      depthTest: gl.isEnabled(gl.DEPTH_TEST), blend: gl.isEnabled(gl.BLEND), cull: gl.isEnabled(gl.CULL_FACE),
      scissor: gl.isEnabled(gl.SCISSOR_TEST), stencil: gl.isEnabled(gl.STENCIL_TEST),
    };
    let drawn = false;
    try {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.fbo);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      draw();
      drawn = gl.getError() === gl.NO_ERROR;
    } catch (e) {
      console.error('[mesh-prepass] offscreen mesh pass failed, using native occlusion', e);
      this.broken = true;
    } finally {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, saved.draw);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, saved.read);
      gl.useProgram(saved.program);
      gl.bindVertexArray(saved.vao);
      gl.activeTexture(saved.unit);
      gl.colorMask(saved.colorMask[0], saved.colorMask[1], saved.colorMask[2], saved.colorMask[3]);
      gl.depthMask(saved.depthMask);
      gl.depthFunc(saved.depthFunc);
      gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
      gl.clearDepth(saved.clearDepth);
      gl.blendFuncSeparate(saved.blendFunc[0], saved.blendFunc[1], saved.blendFunc[2], saved.blendFunc[3]);
      gl.cullFace(saved.cullMode);
      for (const [cap, on] of [[gl.DEPTH_TEST, saved.depthTest], [gl.BLEND, saved.blend], [gl.CULL_FACE, saved.cull], [gl.SCISSOR_TEST, saved.scissor], [gl.STENCIL_TEST, saved.stencil]] as const) {
        if (on) gl.enable(cap); else gl.disable(cap);
      }
    }
    return drawn;
  }

  dispose(): void { this.free(); }
}
