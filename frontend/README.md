# Meridian frontend

React 18 + TypeScript + Vite UI, wrapped by Electron (`electron/main.cjs`).

```bash
npm install
npm run dev:desktop      # backend + Vite + Electron (dev mode, MERIDIAN_DEV=1)
npm run dev              # Vite only (localhost:5173, proxies /api to :8000)
npm run electron:build   # package the desktop app
npm test                 # Vitest
npm run test:desktop     # Electron main-process tests
npm run test:e2e         # Playwright
npm run check:locales    # locale key parity (en, es, it, pt, zh)
```

See `../AGENTS.md` and `../docs/development.md`.
