// Meridian — Copyright © 2026 Filippo Sinosi. GPL-3.0-or-later with the section 7(b) term in ATTRIBUTION.txt.
import './lib/icons';
import './lib/fonts';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import App from './components/App';
import { initLoopbackToken } from './lib/apiBase';
import './styles/base.css';
import './styles/layout.css';
import './style.css';
import './locales';

// Fetch the per-launch loopback token from Electron before rendering, so
// every API call the UI makes already carries it (see `lib/apiBase.ts`).
// Outside Electron this resolves to null and relative URLs are used as-is.
async function bootstrap() {
  await initLoopbackToken();
  createRoot(document.getElementById('root')!).render(
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  );
}

void bootstrap();
