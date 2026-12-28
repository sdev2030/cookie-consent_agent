// Content-script bootstrap: runs the agent shortly after page load (when
// enabled) and on demand from the popup. Persists RunLogs — live per step,
// final at completion — to chrome.storage.local.
//
// Late-injecting banners: if a run finishes 'unhandled' having seen no banner,
// a bounded second-chance re-check follows (see retry.ts) so CMP load timing
// does not decide the outcome.

import { createStorage } from '../shared/storage';
import type {
  AgentStep,
  ChatMessage,
  LlmConfig,
  RunLog,
  RunTrigger,
  Settings,
} from '../shared/types';
import { createAgent } from './agent';
import { RETRY_DELAYS_MS, nextRetryDelay, shouldRetry } from './retry';
import { hasConsentCandidates } from './snapshot';

const storage = createStorage(chrome.storage.local);

/** Give late-injected banners a chance to appear before the first look. */
const AUTO_RUN_DELAY_MS = 1200;

let running = false;
let currentRun: RunLog | null = null;
let retriesUsed = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let autoTimer: ReturnType<typeof setTimeout> | null = null;

export interface RunStartResult {
  started: boolean;
  runId?: string;
  reason?: string;
}

/** LLM transport bound to the settings captured at run start (not re-read per call). */
function chatWithConfig(config: LlmConfig) {
  return async (messages: ChatMessage[]): Promise<string> => {
    const res = (await chrome.runtime.sendMessage({
      type: 'llm:chat',
      config,
      messages,
    })) as { ok?: boolean; content?: string; error?: string } | undefined;
    if (!res?.ok) throw new Error(res?.error ?? 'service worker did not respond');
    return res.content as string;
  };
}

/**
 * Schedule a cheap consent-hint check at the retry delay. Only when consent-
 * looking containers exist at check time do we spend an LLM retry round trip;
 * plain pages skip retry runs entirely while later checks still run on budget.
 */
function scheduleRetryCheck(): void {
  if (retriesUsed >= RETRY_DELAYS_MS.length) return;
  const delay = nextRetryDelay(retriesUsed);
  retriesUsed += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (hasConsentCandidates(document)) {
      void runAgent('retry');
    } else if (retriesUsed < RETRY_DELAYS_MS.length) {
      scheduleRetryCheck();
    }
  }, delay);
}

async function executeRun(run: RunLog, settings: Settings): Promise<void> {
  const onStep = (step: AgentStep): void => {
    run.steps.push(step);
    void storage.appendRun({ ...run, steps: [...run.steps] }).catch(() => {});
  };

  try {
    const result = await createAgent({
      doc: document,
      domain: location.hostname,
      action: settings.defaultAction,
      maxIterations: settings.llm.maxIterations,
      minIterations: settings.llm.minIterations,
      chat: chatWithConfig(settings.llm),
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
    try {
      await storage.appendRun(run);
    } catch {
      // Storage failures must not wedge the bootstrap; state resets below.
    }
    currentRun = null;
    running = false;
    // Second chance for banners that inject after the scan (retry.ts).
    if (shouldRetry(run, retriesUsed)) scheduleRetryCheck();
  }
}

/**
 * Claim the run slot and start a run. The slot is claimed synchronously (before
 * any await) so concurrent triggers cannot both start, and the promise resolves
 * as soon as the run has started — not when the agent finishes — so the popup
 * gets an accurate acknowledgement.
 */
export async function runAgent(trigger: RunTrigger = 'auto'): Promise<RunStartResult> {
  if (running) return { started: false, reason: 'already-running' };
  running = true;

  // A manual run supersedes any pending auto or second-chance timer.
  if (trigger === 'manual') {
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retriesUsed = 0;
  }

  let settings: Settings;
  try {
    settings = await storage.getSettings();
  } catch {
    running = false;
    return { started: false, reason: 'settings-unavailable' };
  }
  if (!settings.enabled) {
    running = false;
    return { started: false, reason: 'disabled' };
  }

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
  try {
    await storage.appendRun(run); // live trace: the popup can show it immediately
  } catch {
    currentRun = null;
    running = false;
    return { started: false, reason: 'storage-unavailable' };
  }

  void executeRun(run, settings).catch(() => {});
  return { started: true, runId: run.runId };
}

// Auto-run shortly after load.
autoTimer = setTimeout(() => void runAgent('auto'), AUTO_RUN_DELAY_MS);

// The popup can trigger a run on demand; acknowledge start immediately.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'agent:run') return false;
  void runAgent('manual').then(
    (res) =>
      sendResponse({
        ok: res.started,
        started: res.started,
        runId: res.runId,
        reason: res.reason,
      }),
    (e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
  return true;
});

// If the page navigates away mid-run, leave an honest trace behind.
window.addEventListener('pagehide', () => {
  if (autoTimer) clearTimeout(autoTimer);
  if (retryTimer) clearTimeout(retryTimer);
  if (currentRun && currentRun.outcome === 'running') {
    currentRun.outcome = 'failed';
    currentRun.finishReason = 'page-unloaded';
    void storage.appendRun(currentRun).catch(() => {});
  }
});
