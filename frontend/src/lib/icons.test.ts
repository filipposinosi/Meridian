/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';
import solar from '../generated/solarIcons.json';

const sources = import.meta.glob('/src/**/*.{ts,tsx,css,html}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('bundled Solar icon subset', () => {
  it('contains every solar: icon referenced in src (run `npm run gen:icons` if this fails)', () => {
    const have = new Set([...Object.keys(solar.icons), ...Object.keys((solar as { aliases?: object }).aliases ?? {})]);
    const missing = new Set<string>();
    for (const [file, text] of Object.entries(sources)) {
      if (file.includes('/generated/') || file.endsWith('icons.test.ts')) continue;
      for (const m of text.matchAll(/solar:([a-z0-9]+(?:-[a-z0-9]+)*)/g)) {
        if (!have.has(m[1])) missing.add(`${m[1]} (${file})`);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
