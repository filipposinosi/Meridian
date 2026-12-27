#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCALE_DIR = path.resolve(__dirname, '../src/locales');
const SRC_DIR = path.resolve(__dirname, '../src');

// Load TypeScript modules via eval (they're just export const)
function loadLocale(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  let obj = {};
  // Simple regex to extract the object
  const match = content.match(/export const \w+ = ({[\s\S]*});/);
  if (!match) throw new Error(`Could not parse ${filePath}`);
  try {
    eval(`obj = ${match[1]}`);
  } catch (e) {
    throw new Error(`Failed to parse ${filePath}: ${e.message}`);
  }
  return obj;
}

function getAllKeys(obj, prefix = '') {
  const keys = {};
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      Object.assign(keys, getAllKeys(value, fullKey));
    } else {
      keys[fullKey] = value;
    }
  }
  return keys;
}

function extractPlaceholders(str) {
  if (typeof str !== 'string') return [];
  const matches = str.match(/\{\{(\w+)\}\}/g) || [];
  return matches.map(m => m.slice(2, -2));
}

function hasEmDash(str) {
  if (typeof str !== 'string') return false;
  return /—| -- /.test(str);
}

// Recursively scan source directory for .ts and .tsx files
function scanSourceFiles(dir) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip node_modules, dist, etc.
      if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist' && entry.name !== 'locales' && entry.name !== 'test') {
        files.push(...scanSourceFiles(fullPath));
      }
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      files.push(fullPath);
    }
  }

  return files;
}

// Scan source code for i18n.t() and t() calls
function scanSourceForKeys() {
  const keysUsedInCode = new Set();
  const files = scanSourceFiles(SRC_DIR);

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');

    // Match a call to the bare identifier `t` (t('key'), i18n.t('key')).
    // The lookbehind rejects identifiers that merely end in "t" (get('key'),
    // setInspectCat('plans'), split('x')) and member calls on other objects (x.t('key')).
    const patterns = [
      /(?<![\w$.])t\(['"]([a-zA-Z][a-zA-Z0-9._]*)['"]/gm,
      /(?<![\w$])i18n\.t\(['"]([a-zA-Z][a-zA-Z0-9._]*)['"]/gm,
    ];

    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(content)) !== null) {
        const key = match[1];
        // Exclude obvious non-translation strings and single letters
        if (key && key.length > 1 && !key.match(/^(div|canvas|webgl|cache|tmp|backendPort|webgl2)$/) && !/^[A-Z]$/.test(key)) {
          keysUsedInCode.add(key);
        }
      }
    }
  }

  return keysUsedInCode;
}

// Load all locales
const en = loadLocale(path.join(LOCALE_DIR, 'en.ts'));
const es = loadLocale(path.join(LOCALE_DIR, 'es.ts'));
const it = loadLocale(path.join(LOCALE_DIR, 'it.ts'));
const pt = loadLocale(path.join(LOCALE_DIR, 'pt.ts'));
const zh = loadLocale(path.join(LOCALE_DIR, 'zh.ts'));

const enKeys = getAllKeys(en);
const esKeys = getAllKeys(es);
const itKeys = getAllKeys(it);
const ptKeys = getAllKeys(pt);
const zhKeys = getAllKeys(zh);

const locales = { es, it, pt, zh };
const localeKeys = { es: esKeys, it: itKeys, pt: ptKeys, zh: zhKeys };

console.log('\n=== LOCALE AUDIT ===\n');

// Scan source code for missing keys
console.log('--- SOURCE CODE SCAN ---');
const usedInCode = scanSourceForKeys();
const missingFromEn = Array.from(usedInCode).filter(k => {
  // Check if key exists directly or as a plural form
  if (enKeys.hasOwnProperty(k)) return false;
  // Check for plural variants
  if (enKeys.hasOwnProperty(`${k}_one`) || enKeys.hasOwnProperty(`${k}_other`)) return false;
  return true;
}).sort();

if (missingFromEn.length > 0) {
  console.log(`\nKEYS USED IN CODE BUT MISSING FROM EN (${missingFromEn.length}):`);
  missingFromEn.forEach(k => console.log(`  - ${k}`));
} else {
  console.log('\nAll keys used in code are present in English.');
}

// Check each locale against English
let totalIssues = missingFromEn.length;

for (const [lang, keys] of Object.entries(localeKeys)) {
  console.log(`\n--- ${lang.toUpperCase()} ---`);
  let langIssues = 0;

  // Missing keys (zh should only have _other, not _one)
  const missing = Object.keys(enKeys).filter(k => {
    if (lang === 'zh' && /_one$/.test(k)) {
      return false; // Don't flag _one as missing for zh
    }
    return !keys.hasOwnProperty(k);
  });
  if (missing.length > 0) {
    console.log(`\nMISSING KEYS (${missing.length}):`);
    missing.forEach(k => console.log(`  - ${k}`));
    langIssues += missing.length;
  }

  // Extra keys
  const extra = Object.keys(keys).filter(k => !enKeys.hasOwnProperty(k));
  if (extra.length > 0) {
    console.log(`\nEXTRA KEYS (${extra.length}):`);
    extra.forEach(k => console.log(`  - ${k}`));
    langIssues += extra.length;
  }

  // Placeholder mismatches
  const placeholderMismatches = [];
  for (const key of Object.keys(enKeys).filter(k => keys.hasOwnProperty(k))) {
    const enPlaceholders = extractPlaceholders(enKeys[key]).sort();
    const locPlaceholders = extractPlaceholders(keys[key]).sort();
    if (JSON.stringify(enPlaceholders) !== JSON.stringify(locPlaceholders)) {
      placeholderMismatches.push({
        key,
        en: enPlaceholders,
        loc: locPlaceholders
      });
    }
  }
  if (placeholderMismatches.length > 0) {
    console.log(`\nPLACEHOLDER MISMATCHES (${placeholderMismatches.length}):`);
    placeholderMismatches.forEach(m => {
      console.log(`  - ${m.key}`);
      console.log(`    EN:  {{${m.en.join('}}, {{')}}}`);
      console.log(`    ${lang.toUpperCase()}:  {{${m.loc.join('}}, {{')}}}`);
    });
    langIssues += placeholderMismatches.length;
  }

  // Plural suffix consistency
  const enPluralKeys = Object.keys(enKeys).filter(k => /_one$|_other$/.test(k));
  const pluralIssues = [];
  for (const key of enPluralKeys) {
    if (keys.hasOwnProperty(key)) {
      // For zh, only _other should exist
      if (lang === 'zh' && /_one$/.test(key)) {
        // Don't flag as error for zh _one keys, just warning
      }
    }
  }
  if (pluralIssues.length > 0) {
    console.log(`\nPLURAL ISSUES (${pluralIssues.length}):`);
    pluralIssues.forEach(p => console.log(`  - ${p}`));
    langIssues += pluralIssues.length;
  }

  // Em dashes
  const emDashes = [];
  for (const [key, value] of Object.entries(keys)) {
    if (hasEmDash(value)) {
      emDashes.push({ key, value });
    }
  }
  if (emDashes.length > 0) {
    console.log(`\nEM DASHES (${emDashes.length}):`);
    emDashes.forEach(e => {
      console.log(`  - ${e.key}: "${e.value}"`);
    });
    langIssues += emDashes.length;
  }

  // Untranslated (values identical to en, excluding proper nouns)
  const properNouns = /FA|MRtrix|FreeSurfer|Docker|SynthSeg|FastSurfer|BundleSeg|TractSeg|DSI|QSIPrep|QSIRecon|ANTs|FSL|3D Slicer|scilpy|dcm2bids|Niivue|BIDS|DICOM|NIfTI|TCK|TRK|VTK|ROI|CNN|CUDA|GPU|Hz|mm|cm³|ACT|SS3T|GQI|LIT|FSL|RFC/;
  const untranslated = [];
  for (const key of Object.keys(enKeys).filter(k => keys.hasOwnProperty(k))) {
    const enValue = enKeys[key];
    const locValue = keys[key];
    if (typeof enValue === 'string' && typeof locValue === 'string' &&
        enValue === locValue &&
        enValue.length > 3 &&
        !properNouns.test(enValue)) {
      untranslated.push({ key, value: enValue });
    }
  }
  if (untranslated.length > 0) {
    console.log(`\nUNTRANSLATED (${untranslated.length}):`);
    untranslated.slice(0, 20).forEach(u => {
      console.log(`  - ${u.key}: "${u.value}"`);
    });
    if (untranslated.length > 20) {
      console.log(`  ... and ${untranslated.length - 20} more`);
    }
    // Only report untranslated as warning, not error
  }

  console.log(`\nTotal issues for ${lang}: ${langIssues}`);
  totalIssues += langIssues;
}

// Check EN for em dashes
console.log(`\n--- EN (checks only) ---`);
const enEmDashes = [];
for (const [key, value] of Object.entries(enKeys)) {
  if (hasEmDash(value)) {
    enEmDashes.push({ key, value });
  }
}
if (enEmDashes.length > 0) {
  console.log(`\nEM DASHES IN EN (${enEmDashes.length}):`);
  enEmDashes.forEach(e => {
    console.log(`  - ${e.key}: "${e.value}"`);
  });
  totalIssues += enEmDashes.length;
}

console.log(`\n=== SUMMARY ===`);
console.log(`Total critical issues found: ${totalIssues}`);
console.log(`Status: ${totalIssues === 0 ? 'ALL CLEAN' : 'ISSUES FOUND'}\n`);

// Exit with error code if there are issues
process.exit(totalIssues === 0 ? 0 : 1);
