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
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

/** Resolve a Chromium executable: QA_CHROME override, Playwright path, or cache scan. */
function resolveChromeExecutable() {
  if (process.env.QA_CHROME) return process.env.QA_CHROME;
  try {
    const p = chromium.executablePath();
    if (p && existsSync(p)) return p;
  } catch {
    // fall through to cache scan
  }
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(base)) {
    const dirs = readdirSync(base)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    const layouts = [
      ['chrome-linux64', 'chrome'],
      ['chrome-linux', 'chrome'],
      ['chrome-linux-arm64', 'chrome'],
      ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
      ['chrome-win', 'chrome.exe'],
    ];
    for (const dir of dirs) {
      for (const parts of layouts) {
        const candidate = join(base, dir, ...parts);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error(
    'qa-live: could not find a Chromium executable. Set QA_CHROME=/path/to/chrome or install Playwright browsers.',
  );
}

const CHROME = resolveChromeExecutable();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let serverPort = 0;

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
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve(server);
    });
  });
}

// ----------------------------------------------------------------- harness --

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const extraUrls = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--url') continue;
  const url = args[i + 1];
  if (!url || url.startsWith('--')) {
    console.error('qa-live: --url requires a URL argument.');
    process.exit(1);
  }
  extraUrls.push(url);
  i += 1;
}
const REAL_SITES = args.includes('--no-real') ? [] : ['https://www.ikea.com', ...extraUrls];

let context = null;
let profile = '';
let popupPage = null;
let popupUrl = '';

async function cleanup() {
  await context?.close().catch(() => {});
  popupPage = null;
  popupUrl = '';
  if (profile) await rm(profile, { recursive: true, force: true }).catch(() => {});
}

/** Read the extension's run log via a reused popup-page context. */
async function readRuns(extId) {
  const url = `chrome-extension://${extId}/popup/popup.html`;
  if (!popupPage || popupUrl !== url) {
    popupUrl = url;
    popupPage = await context.newPage();
    await popupPage.goto(url, { timeout: 10000 });
  }
  return await popupPage.evaluate(
    () =>
      new Promise((res) => {
        chrome.storage.local.get('agentRuns', (r) => res(r.agentRuns ?? []));
      }),
  );
}

function summarizeRun(run) {
  if (!run) return null;
  return {
    runId: run.runId,
    domain: run.domain,
    trigger: run.trigger ?? 'auto',
    outcome: run.outcome,
    startedAt: run.startedAt,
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
    if (m.type() !== 'error') return;
    const loc = m.location()?.url ?? '';
    if (/favicon\.ico/i.test(loc)) return; // benign favicon 404 noise
    consoleErrors.push(`console: ${m.text().slice(0, 160)}`);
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

    // Phase 1: wait for the auto run to appear and finish (cap 60s).
    let fresh = [];
    const sortedFresh = () => [...fresh].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await sleep(1500);
      fresh = await readFresh();
      const sorted = sortedFresh();
      if (
        sorted.some((r) => (r.trigger ?? 'auto') === 'auto') &&
        sorted.every((r) => r.outcome !== 'running')
      ) {
        break;
      }
    }
    // Phase 2: a no-banner 'unhandled' run spawns bounded hint checks (+4s,
    // then +9s); a retry LLM run only fires when consent hints exist at check
    // time. Wait out the hint-check budget so the log is complete, and stop as
    // soon as a retry handles the banner or the budget can no longer fire.
    const lastObserve = (run) => [...run.steps].reverse().find((s) => s.tool === 'observe_page');
    const observedNoBanner = (run) => lastObserve(run)?.observedHasBanner === false;
    const sorted = sortedFresh();
    const auto = sorted.find((r) => (r.trigger ?? 'auto') === 'auto');
    if (sorted.length && auto && auto.outcome === 'unhandled' && observedNoBanner(auto)) {
      const retryDeadline = Date.now() + 16000;
      while (Date.now() < retryDeadline) {
        await sleep(1500);
        const next = await readFresh();
        if (next.length) fresh = next;
        const sortedNow = sortedFresh();
        const newest = sortedNow.at(-1);
        const done = sortedNow.every((r) => r.outcome !== 'running');
        if (
          done &&
          newest &&
          (sortedNow.length >= 3 || newest.outcome !== 'unhandled' || !observedNoBanner(newest))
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

function assertFixtures(results) {
  const failures = [];
  const fixture = (prefix) => results.find((r) => r.label.startsWith(prefix));
  const runsOf = (load) => load?.runs ?? [];

  const early = fixture('fixture-early');
  if (!early) failures.push('fixture-early result missing');
  else {
    const l1 = early.loads?.find((l) => l.load === 1);
    const l2 = early.loads?.find((l) => l.load === 2);
    if (!runsOf(l1).some((r) => r.outcome === 'handled')) {
      failures.push('fixture-early load 1 should handle the banner');
    }
    if (!runsOf(l2).length) failures.push('fixture-early load 2 should record a run');
    if (runsOf(l2).some((r) => r.outcome === 'handled')) {
      failures.push('fixture-early load 2 (consent persists) should not handle a banner');
    }
    if (runsOf(l2).length > 1) failures.push('fixture-early load 2 should skip retry LLM runs');
  }

  const late = fixture('fixture-late');
  if (!late) failures.push('fixture-late result missing');
  else {
    const l1 = late.loads?.find((l) => l.load === 1);
    if (!runsOf(l1).some((r) => r.outcome === 'handled')) {
      failures.push('fixture-late load 1 should handle the late banner');
    }
    if (!runsOf(l1).some((r) => r.trigger === 'retry' && r.outcome === 'handled')) {
      failures.push('fixture-late load 1 should be handled by a [retry] run');
    }
  }

  const plain = fixture('fixture-plain');
  if (!plain) failures.push('fixture-plain result missing');
  else {
    const l1 = plain.loads?.find((l) => l.load === 1);
    if (!runsOf(l1).length) failures.push('fixture-plain load 1 should record a run');
    if (runsOf(l1).some((r) => r.outcome === 'handled')) {
      failures.push('fixture-plain should never report handled');
    }
    if (runsOf(l1).length > 1) failures.push('fixture-plain should skip retry LLM runs');
  }

  for (const r of results.filter((item) => item.label.startsWith('fixture-'))) {
    const errors = r.consoleErrors ?? [];
    if (errors.length) failures.push(`${r.label} has console errors: ${errors.join(' | ')}`);
  }
  return failures;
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
      `http://127.0.0.1:${serverPort}/early`,
      2,
    ),
  );
  results.push(
    await probeSite(
      extId,
      'fixture-late (banner @3000ms, after the 1200ms scan)',
      `http://127.0.0.1:${serverPort}/late`,
      1,
    ),
  );
  results.push(
    await probeSite(
      extId,
      'fixture-plain (no banner, control)',
      `http://127.0.0.1:${serverPort}/plain`,
      1,
    ),
  );
  // Real site(s).
  for (const url of REAL_SITES) {
    results.push(await probeSite(extId, `real: ${url}`, url, 2));
  }

  const failures = assertFixtures(results);
  await writeFile(
    join(ROOT, 'qa-report.json'),
    JSON.stringify({ results, assertions: { passed: failures.length === 0, failures } }, null, 2),
  );
  console.log('\nreport saved to qa-report.json');
  if (failures.length) {
    console.error('\nQA assertions failed:');
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('QA assertions passed');
  }
  server.close();
}

await main().catch((err) => {
  console.error('QA harness failed:', String(err).slice(0, 400));
  process.exitCode = 1;
});
await cleanup();
await new Promise((r) => setTimeout(r, 200));
process.exit(process.exitCode ?? 0);
