// A recording stand-in for WebGL2 so the texture / program lifecycle can be unit tested without a GPU.
// Test-only; never imported by app code.
export function fakeGl() {
  const counts: Record<string, number> = {};
  const live = new Set<object>();
  const framebuffers = new Set<object>();
  const consts: Record<string, number> = { NO_ERROR: 0 };
  let next = 1;
  const state = { failOn: null as string | null };
  const base: Record<string, any> = {
    counts, live, framebuffers, state,
    createTexture: () => { const t = { kind: 'tex' }; live.add(t); return t; },
    deleteTexture: (t: object) => { live.delete(t); },
    createFramebuffer: () => { const f = { kind: 'fb' }; framebuffers.add(f); return f; },
    deleteFramebuffer: (f: object) => { framebuffers.delete(f); },
    createShader: (type: number) => ({ type, src: '' }),
    shaderSource: (s: any, src: string) => { s.src = src; },
    getShaderSource: (s: any) => s.src,
    createProgram: () => { counts.createProgram = (counts.createProgram ?? 0) + 1; return { shaders: [] as any[] }; },
    deleteProgram: () => { counts.deleteProgram = (counts.deleteProgram ?? 0) + 1; },
    attachShader: (p: any, s: any) => { p.shaders.push(s); },
    getAttachedShaders: (p: any) => p.shaders,
    getShaderParameter: (s: any, p: number) => (p === proxy.SHADER_TYPE ? s.type : true),
    getProgramParameter: (_p: any, p: number) => (p === proxy.ACTIVE_UNIFORMS ? 0 : true),
    getUniformLocation: () => ({}),
    getExtension: () => ({}),
    getParameter: () => [0, 0, 0, 0],
    isEnabled: () => false,
    isContextLost: () => false,
    getError: () => 0,
    checkFramebufferStatus: () => proxy.FRAMEBUFFER_COMPLETE,
  };
  const proxy: any = new Proxy(base, {
    get(t, k: string) {
      if (k in t) return t[k];
      if (/^[A-Z][A-Z0-9_]*$/.test(k)) return (consts[k] ??= next++);
      return (...a: unknown[]) => {
        counts[k] = (counts[k] ?? 0) + 1;
        if (state.failOn === k) throw new Error(`fake gl: ${k} failed`);
        return a[0];
      };
    },
  });
  return proxy as WebGL2RenderingContext & { counts: Record<string, number>; live: Set<object>; framebuffers: Set<object>; state: { failOn: string | null } };
}
