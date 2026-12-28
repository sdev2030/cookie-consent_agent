// Release script: validate, build, and package the extension for distribution.
// Usage: pnpm release
// Output: releases/cookie-consent-agent-v<version>.zip
//   - cookie-consent-agent/  (the loadable extension, from dist/)
//   - INSTALL.txt            (plain-language steps for regular users)

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FOLDER = 'cookie-consent-agent';
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (manifest.version !== pkg.version) {
  console.error(
    `release: version mismatch — manifest.json is ${manifest.version}, package.json is ${pkg.version}. Bump both to the same version first.`,
  );
  process.exit(1);
}
const releasesDir = join(root, 'releases');
const zipPath = join(releasesDir, `${FOLDER}-v${manifest.version}.zip`);
const stageDir = join(releasesDir, '.stage');

// Warn (non-blocking) when packaging an uncommitted working tree.
try {
  const dirty = execFileSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  if (dirty) {
    console.warn(
      '\nrelease: warning — the git working tree has uncommitted changes; the zip reflects the current files, not a committed revision.',
    );
  }
} catch {
  // git unavailable — skip the warning
}

// Fail fast if zip is missing before running validation.
try {
  execFileSync('zip', ['--version'], { stdio: 'ignore' });
} catch {
  console.error(
    'release: the `zip` command was not found. Install it (e.g. apt install zip) and retry.',
  );
  process.exit(1);
}

// 1. Validate + build. Fail fast before packaging anything.
for (const task of ['typecheck', 'lint', 'format:check', 'test', 'build']) {
  console.log(`\n==> pnpm ${task}`);
  try {
    run('pnpm', [task]);
  } catch {
    console.error(`\nrelease: validation step "pnpm ${task}" failed. Fix it and retry.`);
    process.exit(1);
  }
}

// 2. Stage: extension files under cookie-consent-agent/ + INSTALL.txt at zip root.
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(join(stageDir, FOLDER), { recursive: true });
cpSync(join(root, 'dist'), join(stageDir, FOLDER), { recursive: true });
writeFileSync(join(stageDir, 'INSTALL.txt'), installGuide(manifest.version));

// 3. Zip. Delete any stale archive first: `zip -r` appends to existing files.
let packaged = true;
try {
  rmSync(zipPath, { force: true });
  run('zip', ['-r', zipPath, FOLDER, 'INSTALL.txt'], { cwd: stageDir });
} catch (e) {
  packaged = false;
  console.error(`release: packaging failed — ${e instanceof Error ? e.message : String(e)}`);
} finally {
  // 4. Always clean up the staging directory, on success or failure.
  rmSync(stageDir, { recursive: true, force: true });
}
if (!packaged) process.exit(1);

const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
const kb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`\nrelease ready: ${zipPath} (${kb} KB)`);
console.log(`sha256: ${sha256}`);

function installGuide(version) {
  return `Cookie Consent Agent v${version} — Installation Guide
=====================================================

What you need: Chrome (or Brave, Edge, Vivaldi — any Chromium browser)
and an LLM server the extension can talk to (see "LLM backend" below).
Time needed: about 2 minutes. No technical knowledge required.

1. Unzip this archive. You will see a "${FOLDER}" folder
   and this INSTALL.txt.
2. Open Chrome and type chrome://extensions in the address bar,
   then press Enter.
3. Turn on "Developer mode" — the switch in the top-right corner.
4. Click the "Load unpacked" button (top-left) and choose the
   "${FOLDER}" folder.
5. Done. The agent runs automatically on pages you visit. Click the
   extension's toolbar icon (puzzle-piece menu) to open its settings
   and to watch the full trace of every run: what the agent thought,
   which buttons it clicked, and what it verified.

LLM backend (important):
- This extension thinks with an LLM instead of hardcoded rules. Out of
  the box it points at http://10.0.0.245:18400/v1 — the maintainer's
  vLLM server serving the model "qwen4-35b". On any machine on that
  local network, everything works with no setup.
- Off that network (or if the server's address changed)? Open the
  extension's popup and change "Base URL" (and "Model", if your server
  serves a different one) to your LLM endpoint. Examples:
    http://<server-ip>:18400/v1    a vLLM server on your network
    http://localhost:11434/v1      Ollama
    http://localhost:1234/v1       LM Studio
  Any OpenAI-compatible endpoint works. Cloud APIs need an API key —
  paste it into the popup's "API key" field.
- Your settings are stored only in your browser.

Good to know:
- Chrome may show a "Developer mode extensions" warning when it
  starts. Click "Cancel"; it is normal for extensions loaded this
  way and does not affect the extension.
- Privacy: the extension sends cookie-banner text (button labels and
  container hints) to your configured LLM endpoint and nowhere else.
  With a local endpoint, nothing leaves your machine.
- If the LLM server is unreachable, the run is logged as "failed" in
  the popup's Agent runs list and the banner is left untouched — the
  agent never guesses.
- To update later: remove the old extension in chrome://extensions,
  then load the new folder the same way.
- To uninstall: chrome://extensions -> Remove.
`;
}
