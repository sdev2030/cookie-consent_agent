// Content-script bootstrap: runs the agent shortly after page load (when
// enabled) and on demand from the popup. Persists RunLogs — live per step,
// final at completion — to chrome.storage.local.
//
// Late-injecting banners: if a run finishes 'unhandled' having seen no banner,
// a bounded second-chance re-check follows (see retry.ts) so CMP load timing
// does not decide the outcome.

import { createStorage } from '../shared/storage';
import type { AgentStep, ChatMessage, RunLog, RunTrigger } from '../shared/types';
import { createAgent } from './agent';
import { nextRetryDelay, shouldRetry } from './retry';

const storage = createStorage(chrome.storage.local);

/** Give late-injected banners a chance to appear before the first look. */
const AUTO_RUN_DELAY_MS = 1200;

let running = false;
let currentRun: RunLog | null = null;
let retriesUsed = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

async function chat(messages: ChatMessage[]): Promise<string> {
  const settings = await storage.getSettings();
  const res = (await chrome.runtime.sendMessage({
    type: 'llm:chat',
    config: settings.llm,
    messages,
  })) as { ok?: boolean; content?: string; error?: string } | undefined;
  if (!res?.ok) throw new Error(res?.error ?? 'service worker did not respond');
  return res.content as string;
}

async function runAgent(trigger: RunTrigger = 'auto'): Promise<void> {
  if (running) return;
  // A manual run supersedes any pending second-chance check.
  if (trigger === 'manual') {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retriesUsed = 0;
  }
  const settings = await storage.getSettings();
  if (!settings.enabled) return;
  running = true;

  const run: RunLog = {
    runId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    domain: location.hostname,
    action: settings.defaultAction,
    trigger,
    startedAt: Date.now(),
    outcome: 'running',
    steps: [],
  };
  currentRun = run;
  await storage.appendRun(run); // live trace: the popup can show it immediately

  const onStep = (step: AgentStep): void => {
    run.steps.push(step);
    void storage.appendRun({ ...run, steps: [...run.steps] });
  };

  try {
    const result = await createAgent({
      doc: document,
      domain: location.hostname,
      action: settings.defaultAction,
      maxIterations: settings.llm.maxIterations,
      chat,
      onStep,
    }).run();
    run.outcome = result.outcome;
    run.finishReason = result.reason;
    run.steps = result.steps;
    run.initialMessages = result.initialMessages;
  } catch (e) {
    run.outcome = 'failed';
    run.finishReason = e instanceof Error ? e.message : String(e);
  } finally {
    await storage.appendRun(run);
    currentRun = null;
    running = false;
    // Second chance for banners that inject after the scan (retry.ts).
    if (shouldRetry(run, retriesUsed)) {
      const delay = nextRetryDelay(retriesUsed);
      retriesUsed += 1;
      retryTimer = setTimeout(() => void runAgent('retry'), delay);
    }
  }
}

// Auto-run shortly after load.
setTimeout(() => void runAgent('auto'), AUTO_RUN_DELAY_MS);

// The popup can trigger a run on demand.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'agent:run') return false;
  void runAgent('manual').then(() => sendResponse({ ok: true }));
  return true;
});

// If the page navigates away mid-run, leave an honest trace behind.
window.addEventListener('pagehide', () => {
  if (retryTimer) clearTimeout(retryTimer);
  if (currentRun && currentRun.outcome === 'running') {
    currentRun.outcome = 'failed';
    currentRun.finishReason = 'page-unloaded';
    void storage.appendRun(currentRun);
  }
});
