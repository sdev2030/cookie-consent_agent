// Build script: bundle TS entry points with esbuild, copy manifest + HTML shells.
// Output in dist/ loads directly as an unpacked Chrome extension (chrome://extensions).

import { build } from 'esbuild';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');

// Clean dist/ first so removed source files cannot leave stale artifacts behind.
rmSync(distDir, { recursive: true, force: true });

const ENTRIES = [
  ['src/content/main.ts', 'dist/content/main.js'],
  ['src/background/sw.ts', 'dist/background/sw.js'],
  ['src/popup/popup.ts', 'dist/popup/popup.js'],
];

const COPIES = [
  ['manifest.json', 'dist/manifest.json'],
  ['src/popup/popup.html', 'dist/popup/popup.html'],
];

for (const [entry, outfile] of ENTRIES) {
  await build({
    entryPoints: [join(root, entry)],
    outfile: join(root, outfile),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    minify: false, // keep the shipped code auditable
    logLevel: 'info',
  });
}

for (const [from, to] of COPIES) {
  await mkdir(dirname(join(root, to)), { recursive: true });
  await copyFile(join(root, from), join(root, to));
}

// Validate that every file the manifest references actually shipped.
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const referenced = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  ...(manifest.content_scripts ?? []).flatMap((cs) => cs.js ?? []),
].filter(Boolean);
for (const rel of referenced) {
  if (!existsSync(join(distDir, rel))) {
    throw new Error(`build: manifest references dist/${rel}, but that file was not produced`);
  }
}

console.log('build complete -> dist/');
