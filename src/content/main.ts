// Content-script bootstrap: runs the agent shortly after page load (when
// enabled) and on demand from the popup. Persists RunLogs — live per step,
// final at completion — to chrome.storage.local.

import { createStorage } from '../shared/storage';
import type { AgentStep, ChatMessage, RunLog } from '../shared/types';
import { createAgent } from './agent';

const storage = createStorage(chrome.storage.local);

/** Give late-injected banners a chance to appear before the first look. */
const AUTO_RUN_DELAY_MS = 1200;

let running = false;
let currentRun: RunLog | null = null;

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

async function runAgent(): Promise<void> {
  if (running) return;
  const settings = await storage.getSettings();
  if (!settings.enabled) return;
  running = true;

  const run: RunLog = {
    runId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    domain: location.hostname,
    action: settings.defaultAction,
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
  } catch (e) {
    run.outcome = 'failed';
    run.finishReason = e instanceof Error ? e.message : String(e);
  } finally {
    await storage.appendRun(run);
    currentRun = null;
    running = false;
  }
}

// Auto-run shortly after load.
setTimeout(() => void runAgent(), AUTO_RUN_DELAY_MS);

// The popup can trigger a run on demand.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'agent:run') return false;
  void runAgent().then(() => sendResponse({ ok: true }));
  return true;
});

// If the page navigates away mid-run, leave an honest trace behind.
window.addEventListener('pagehide', () => {
  if (currentRun && currentRun.outcome === 'running') {
    currentRun.outcome = 'failed';
    currentRun.finishReason = 'page-unloaded';
    void storage.appendRun(currentRun);
  }
});
