// @vitest-environment node
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MeshPrepass, meshPrepassNeeded } from './meshPrepass.ts';
import { fakeGl } from '../features/viewer/fakeGl.ts';

test('the prepass is skipped whenever it cannot change a pixel', () => {
  assert.equal(meshPrepassNeeded(1, [], false), false, 'default state');
  assert.equal(meshPrepassNeeded(1, [1, 1, 0], false), false, 'opaque and hidden overlays');
  assert.equal(meshPrepassNeeded(1, [0.7], false), true, 'translucent overlay');
  assert.equal(meshPrepassNeeded(1, [1], true), true, 'translucent drawing');
  assert.equal(meshPrepassNeeded(0.99, [], false), true, 'faded background');
  assert.equal(meshPrepassNeeded(0, [], false), true);
});

test('an incomplete framebuffer disables the feature without drawing', () => {
  const gl: any = fakeGl();
  gl.getParameter = (p: number) => (p === gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS ? 32 : [0, 0, 0, 0]);
  gl.checkFramebufferStatus = () => 0;
  Object.defineProperty(gl, 'drawingBufferWidth', { value: 8 });
  Object.defineProperty(gl, 'drawingBufferHeight', { value: 8 });
  const p = new MeshPrepass(gl);
  let drew = false;
  assert.equal(p.render(() => { drew = true; }), false);
  assert.equal(drew, false);
  assert.equal(p.render(() => { drew = true; }), false, 'stays off');
  assert.equal(gl.framebuffers.size, 0, 'nothing leaked');
});

test('the offscreen pass restores the framebuffer binding it found', () => {
  const gl: any = fakeGl();
  const found = { kind: 'bound' };
  gl.getParameter = (p: number) => (p === gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS ? 32 : p === gl.DRAW_FRAMEBUFFER_BINDING ? found : [0, 0, 0, 0]);
  const binds: unknown[] = [];
  const bind = gl.bindFramebuffer;
  gl.bindFramebuffer = (t: number, f: unknown) => { if (t === gl.DRAW_FRAMEBUFFER) binds.push(f); return bind(t, f); };
  Object.defineProperty(gl, 'drawingBufferWidth', { value: 8 });
  Object.defineProperty(gl, 'drawingBufferHeight', { value: 8 });
  const p = new MeshPrepass(gl);
  assert.equal(p.render(() => {}), true);
  assert.equal(binds[binds.length - 1], found);
  p.dispose();
  assert.equal(gl.framebuffers.size, 0);
});
