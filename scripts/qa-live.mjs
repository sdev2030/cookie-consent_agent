// QA harness: loads dist/ into headless Chromium and diagnoses run recording +
// consistency across loads. Serves local fixture pages that mimic CMP behavior
// (banner timing, post-consent reloads), visits them plus optional real sites,
// and captures the extension's agentRuns log after every load.
//
// Usage:
//   node scripts/qa-live.mjs                # fixtures + ikea.com
//   node scripts/qa-live.mjs --no-real      # fixtures only
//   node scripts/qa-live.mjs --url https://example.com   # extra real site(s)
//
// Output: stdout summary + qa-report.json (gitignored).

import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const CHROME = '/home/sub2030/.cache/ms-playwright/chromium-1243/chrome-linux-arm64/chrome';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8765;

// ---------------------------------------------------------------- fixtures --

/**
 * Fixture page mimicking a CMP:
 *  - banner injected after `delayMs` (unless consent already stored)
 *  - consent buttons store localStorage + remove the banner (post-consent
 *    reloads show no banner, like real sites that set a consent cookie)
 */
function fixturePage(delayMs, { consentKey = 'consent' } = {}) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Fixture Shop</title></head>
<body>
<h1>Fixture Shop</h1>
<p>Main page content. The consent banner, if any, appears after ${delayMs}ms.</p>
<script>
  setTimeout(function () {
    if (localStorage.getItem('${consentKey}')) return; // post-consent reload: no banner
    var d = document.createElement('div');
    d.id = 'cookie-banner';
    d.className = 'consent-container';
    d.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:#222;color:#fff;padding:16px;z-index:9999';
    d.innerHTML = '<p>We use cookies to improve your experience.</p>' +
      '<button id="fx-reject">Reject all</button>' +
      '<button id="fx-accept">Accept all</button>';
    document.body.appendChild(d);
    document.getElementById('fx-reject').addEventListener('click', function () {
      localStorage.setItem('${consentKey}', 'rejected');
      d.remove();
    });
    document.getElementById('fx-accept').addEventListener('click', function () {
      localStorage.setItem('${consentKey}', 'accepted');
      d.remove();
    });
  }, ${delayMs});
</script>
</body></html>`;
}

const FIXTURES = {
  // Banner at 800ms: arrives BEFORE the extension's 1200ms auto-run.
  // Distinct consent keys per fixture: scenarios share one origin, so a
  // shared localStorage key would let one scenario's consent suppress the
  // next scenario's banner (contaminating the test).
  early: fixturePage(800, { consentKey: 'consent-early' }),
  // Banner at 3000ms: arrives AFTER the auto-run scan (late CMP).
  late: fixturePage(3000, { consentKey: 'consent-late' }),
  // Never shows a banner (control).
  plain: '<!doctype html><html><body><h1>No banner here</h1></body></html>',
};

function startServer() {
  const server = createServer((req, res) => {
    const name = (req.url ?? '/').replace(/^\//, '').split('?')[0] || 'early';
    const html = FIXTURES[name];
    if (!html) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

// ----------------------------------------------------------------- harness --

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const REAL_SITES = args.includes('--no-real')
  ? []
  : ['https://www.ikea.com', ...args.flatMap((a, i) => (a === '--url' ? [args[i + 1]] : []))];

let context = null;
let profile = '';

async function cleanup() {
  await context?.close().catch(() => {});
  if (profile) await rm(profile, { recursive: true, force: true }).catch(() => {});
}

/** Read the extension's run log via a popup-page context. */
async function readRuns(extId) {
  const p = await context.newPage();
  try {
    await p.goto(`chrome-extension://${extId}/popup/popup.html`, { timeout: 10000 });
    return await p.evaluate(
      () =>
        new Promise((res) => {
          chrome.storage.local.get('agentRuns', (r) => res(r.agentRuns ?? []));
        }),
    );
  } finally {
    await p.close().catch(() => {});
  }
}

function summarizeRun(run) {
  if (!run) return null;
  return {
    runId: run.runId,
    domain: run.domain,
    trigger: run.trigger ?? 'auto',
    outcome: run.outcome,
    finishReason: (run.finishReason ?? '').slice(0, 140),
    steps: run.steps.map((s) => `${s.iteration}:${s.tool}(${s.historyMessages}msg)`),
  };
}

/**
 * Visit a URL, optionally reload it, and capture the run log after each load.
 * Waits for each new run to leave 'running' (or 60s elapses).
 */
async function probeSite(extId, label, url, loads) {
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e).slice(0, 160)));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`console: ${m.text().slice(0, 160)}`);
  });

  const out = { label, url, loads: [] };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    out.gotoError = String(e).slice(0, 160);
  }

  for (let i = 1; i <= loads; i++) {
    if (i > 1) {
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (e) {
        out.loads.push({ load: i, reloadError: String(e).slice(0, 160) });
        continue;
      }
    }
    const before = await readRuns(extId);
    const beforeIds = new Set(before.map((r) => r.runId));
    const readFresh = async () => {
      const runs = await readRuns(extId);
      return runs.filter((r) => !beforeIds.has(r.runId));
    };

    // Phase 1: wait for the first new run to appear and finish (cap 60s).
    let fresh = [];
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await sleep(1500);
      fresh = await readFresh();
      if (fresh.length && fresh.every((r) => r.outcome !== 'running')) break;
    }
    // Phase 2: a no-banner 'unhandled' run spawns bounded second-chance
    // retries (+4s, then +9s after each finish). Wait for them so the log is
    // complete; stop once no further retry can be scheduled. Note: runs are
    // stored newest-first, so fresh[0] is the newest and fresh.at(-1) the auto.
    const lastObserve = (run) => [...run.steps].reverse().find((s) => s.tool === 'observe_page');
    const observedNoBanner = (run) =>
      lastObserve(run)?.result.includes('"hasBanner":false') ?? false;
    const auto = fresh.at(-1);
    if (fresh.length && auto.outcome === 'unhandled' && observedNoBanner(auto)) {
      const retryDeadline = Date.now() + 60000;
      while (Date.now() < retryDeadline) {
        await sleep(1500);
        const next = await readFresh();
        if (next.length) fresh = next;
        const newest = fresh[0];
        const done = fresh.every((r) => r.outcome !== 'running');
        if (
          done &&
          newest &&
          (fresh.length >= 3 || newest.outcome !== 'unhandled' || !observedNoBanner(newest))
        ) {
          break;
        }
      }
    }

    out.loads.push({
      load: i,
      recorded: fresh.length > 0,
      newRuns: fresh.length,
      runs: fresh.map(summarizeRun),
      ...(fresh.length ? {} : { note: 'NO new run recorded within 60s' }),
    });
    console.log(
      `  load ${i}: ${
        fresh.length
          ? fresh.map((r) => `${r.trigger ?? 'auto'}:${r.outcome}`).join(' -> ')
          : 'NOT RECORDED'
      }`,
    );
    for (const r of fresh) {
      console.log(
        `     [${r.trigger ?? 'auto'}] ${r.outcome} - ${(r.finishReason ?? '').slice(0, 95)}`,
      );
    }
  }
  out.consoleErrors = consoleErrors.slice(0, 6);
  if (consoleErrors.length) console.log(`  page errors: ${consoleErrors.slice(0, 3).join(' | ')}`);
  await page.close().catch(() => {});
  return out;
}

async function main() {
  const server = await startServer();
  profile = await mkdtemp(join(tmpdir(), 'agent-qa-profile-'));
  context = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME,
    headless: true,
    args: [
      `--disable-extensions-except=${join(ROOT, 'dist')}`,
      `--load-extension=${join(ROOT, 'dist')}`,
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
    ],
  });

  let sw = context.serviceWorkers()[0];
  if (!sw) {
    try {
      sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    } catch {
      sw = null;
    }
  }
  const extId = sw ? new URL(sw.url()).host : null;
  console.log(`extension loaded: ${extId ?? 'ID NOT FOUND'}\n`);
  if (!extId) throw new Error('service worker not found — extension did not load');

  const results = [];
  // Fixture scenarios: the diagnosis core.
  results.push(
    await probeSite(
      extId,
      'fixture-early (banner @800ms, consent persists)',
      `http://127.0.0.1:${PORT}/early`,
      2,
    ),
  );
  results.push(
    await probeSite(
      extId,
      'fixture-late (banner @3000ms, after the 1200ms scan)',
      `http://127.0.0.1:${PORT}/late`,
      1,
    ),
  );
  results.push(
    await probeSite(
      extId,
      'fixture-plain (no banner, control)',
      `http://127.0.0.1:${PORT}/plain`,
      1,
    ),
  );
  // Real site(s).
  for (const url of REAL_SITES) {
    results.push(await probeSite(extId, `real: ${url}`, url, 2));
  }

  await writeFile(join(ROOT, 'qa-report.json'), JSON.stringify({ results }, null, 2));
  console.log('\nreport saved to qa-report.json');
  server.close();
}

await main().catch((err) => {
  console.error('QA harness failed:', String(err).slice(0, 400));
  process.exitCode = 1;
});
await cleanup();
await new Promise((r) => setTimeout(r, 200));
process.exit(process.exitCode ?? 0);
