// @vitest-environment node
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { clampDynScale, DynamicResolution } from './dynamicResolution';

test('clampDynScale quantises to 0.05 steps inside [min, 1]', () => {
  assert.equal(clampDynScale(0.5), 0.5);
  assert.equal(clampDynScale(0.52), 0.5);
  assert.equal(clampDynScale(0.1), 0.35);
  assert.equal(clampDynScale(0.1, 0.1), 0.1);
  assert.equal(clampDynScale(7), 1);
  assert.equal(clampDynScale(NaN), 1);
});

test('begin stays off (and touches nothing) for a tiny tile or a scale above 1', () => {
  const calls: string[] = [];
  const gl: any = new Proxy({}, {
    get: (_t, k) => (k === 'getParameter' ? () => new Int32Array([0, 0, 20, 20]) : k === 'isContextLost' ? () => false : () => { calls.push(String(k)); }),
  });
  const d = new DynamicResolution(gl);
  assert.equal(d.begin(0.5), null);
  assert.equal(d.begin(2), null);
  assert.deepEqual(calls, []);
});

test('lastPass tracks completed reduced-res size and copyLastColor reads from its offscreen FBO', () => {
  const fbo = { id: 'drs-fbo' };
  const prevReadFbo = { id: 'prev-read' };
  let readBinding: any = prevReadFbo;
  const copyCalls: number[][] = [];
  let n = 0;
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
    isContextLost: () => false,
    getParameter: (p: number) => {
      if (p === 1) return new Int32Array([0, 0, 200, 160]);
      if (p === 4) return readBinding;
      if (p === 7) return [true, true, true, true];
      if (p === 9) return new Float32Array([0, 0, 0, 0]);
      if (p === 13) return 100;
      return null;
    },
    isEnabled: () => false,
    getExtension: (ext: string) => (ext === 'EXT_color_buffer_float' ? {} : null),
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
    bindFramebuffer: (target: number, fb: any) => { if (target === 5) readBinding = fb; },
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => 33,
    getError: () => 0,
    disable: () => {},
    enable: () => {},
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
    bindVertexArray: () => {},
    drawArrays: () => {},
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    depthFunc: () => {},
    copyTexSubImage2D: (...args: number[]) => {
      assert.equal(readBinding, fbo, 'copyLastColor must read from the offscreen DRS FBO');
      copyCalls.push(args);
    },
    deleteFramebuffer: () => {},
    deleteTexture: () => {},
    deleteProgram: () => {},
  };

  const d = new DynamicResolution(gl);
  assert.equal(d.lastPass, null);
  const rect = d.begin(0.5);
  assert.deepEqual(rect, [0, 0, 2, 2]);
  assert.equal(d.lastPass, null);
  d.end();
  assert.deepEqual(d.lastPass, { width: 100, height: 80, float: true });
  assert.equal(d.copyLastColor(), true);
  assert.equal(readBinding, prevReadFbo, 'previous READ_FRAMEBUFFER binding is restored');
  assert.deepEqual(copyCalls, [[gl.TEXTURE_2D, 0, 0, 0, 0, 0, 100, 80]]);

  d.begin(0.5);
  d.abort();
  assert.equal(d.lastPass, null);
  assert.equal(d.copyLastColor(), false);
  d.dispose();
  assert.equal(d.lastPass, null);
});

test('end composites with the host COLOR_WRITEMASK and DEPTH_WRITEMASK (depth-only pass)', () => {
  let activeColorMask = [false, false, false, false];
  let activeDepthMask = true;
  let drawColorMask: boolean[] | null = null;
  let drawDepthMask: boolean | null = null;
  let n = 0;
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
    isContextLost: () => false,
    getParameter: (p: number) => {
      if (p === 1) return new Int32Array([0, 0, 200, 160]);
      if (p === 7) return [false, false, false, false];
      if (p === 8) return true;
      if (p === 9) return new Float32Array([0, 0, 0, 0]);
      if (p === 13) return 100;
      return null;
    },
    isEnabled: () => false,
    getExtension: () => null,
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
    createFramebuffer: () => ({ id: 'fbo' }),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => 33,
    getError: () => 0,
    disable: () => {},
    enable: () => {},
    colorMask: (r: boolean, g: boolean, b: boolean, a: boolean) => { activeColorMask = [r, g, b, a]; },
    depthMask: (d: boolean) => { activeDepthMask = d; },
    clearColor: () => {},
    clearDepth: () => {},
    viewport: () => {},
    clear: () => {},
    useProgram: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    uniform2i: () => {},
    bindVertexArray: () => {},
    drawArrays: () => {
      drawColorMask = [...activeColorMask];
      drawDepthMask = activeDepthMask;
    },
    blendFunc: () => {},
    blendFuncSeparate: () => {},
    depthFunc: () => {},
    deleteFramebuffer: () => {},
    deleteTexture: () => {},
    deleteProgram: () => {},
  };

  const d = new DynamicResolution(gl);
  const rect = d.begin(0.5);
  assert.ok(rect);
  // Offscreen FBO draw needs RGBA writes enabled inside the pass.
  assert.deepEqual(activeColorMask, [true, true, true, true]);
  d.end();
  // Compositing back to the host framebuffer must NOT write color during a depth-only pass.
  assert.deepEqual(drawColorMask, [false, false, false, false]);
  assert.equal(drawDepthMask, true);
  assert.deepEqual(activeColorMask, [false, false, false, false]);
});
