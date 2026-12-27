// Generates src/generated/solarIcons.json: the subset of @iconify-json/solar
// that the renderer uses, so the app needs no network to draw icons.
// Run: npm run gen:icons   (re-run whenever a new "solar:..." name is added;
// src/lib/icons.test.ts fails if the subset is stale.)
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { getIcons } from '@iconify/utils';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', 'src');
export const OUT = join(SRC, 'generated', 'solarIcons.json');
const NAME_RE = /solar:([a-z0-9]+(?:-[a-z0-9]+)*)/g;

export function collectNames(dir = SRC) {
  const names = new Set();
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(tsx?|jsx?|mts|css|html)$/.test(f) || p === OUT) continue;
      for (const m of readFileSync(p, 'utf8').matchAll(NAME_RE)) names.add(m[1]);
    }
  };
  walk(dir);
  return [...names].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const require = createRequire(import.meta.url);
  const full = JSON.parse(readFileSync(require.resolve('@iconify-json/solar/icons.json'), 'utf8'));
  const names = collectNames();
  const subset = getIcons(full, names);
  if (!subset) throw new Error('getIcons returned null');
  const missing = names.filter((n) => !subset.icons?.[n] && !subset.aliases?.[n]);
  if (missing.length) throw new Error(`Not in @iconify-json/solar: ${missing.join(', ')}`);
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(subset) + '\n');
  console.log(`solar subset: ${names.length} icons -> ${OUT}`);
}
