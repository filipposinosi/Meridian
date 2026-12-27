import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Production-only CSP (injected into index.html at build time). Dev needs
// inline/eval scripts and a websocket for Vite HMR, so it gets no meta CSP.
// 'wasm-unsafe-eval': NiiVue's zarr codecs (blosc/lz4/zstd) instantiate WASM.
// 'unsafe-inline' is for styles only (React style= attributes).
const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: http://127.0.0.1:*",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const cspPlugin = {
  name: 'meridian-csp',
  apply: 'build',
  transformIndexHtml(html, ctx) {
    if (!/index\.html$/.test(ctx.filename)) return html
    return html.replace('</title>', `</title>\n    <meta http-equiv="Content-Security-Policy" content="${PROD_CSP}" />`)
  },
}

export default defineConfig({
  // Relative asset URLs so the packaged file:// build resolves its own
  // assets (absolute /assets/... would escape to file:/// and blank the app).
  base: './',
  plugins: [react(), cspPlugin],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: getProxyTarget(),
        changeOrigin: true,
        secure: false,
      },
    },
  },
  test: {
    environment: 'jsdom',
    // Lets timing tests widen their budget under v8 coverage instrumentation.
    env: { VITEST_COVERAGE: process.argv.includes('--coverage') ? '1' : '' },
    setupFiles: ['./src/test/setup.ts'],
    // Renderer tests only; electron/*.test.cjs stay on `node --test`.
    include: ['src/**/*.test.{ts,tsx,mts}'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.*', 'src/test/**', 'src/locales/**', 'src/types/**', 'src/main.tsx'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage',
    },
  },
})

function getProxyTarget() {
  // Support explicit MERIDIAN_API_URL (full URL)
  if (process.env.MERIDIAN_API_URL) {
    return process.env.MERIDIAN_API_URL;
  }
  // Support MERIDIAN_BACKEND_PORT (derive URL from port)
  if (process.env.MERIDIAN_BACKEND_PORT) {
    const port = process.env.MERIDIAN_BACKEND_PORT;
    return `http://127.0.0.1:${port}`;
  }
  // Default to 127.0.0.1 (not localhost, to avoid IPv6 resolution issues on Node 17+)
  return 'http://127.0.0.1:8000';
}
