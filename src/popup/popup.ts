// Popup: enable toggle, desired action, LLM backend config, run list with the
// full step trace (thought + tool call + result per iteration), JSON export.
//
// Every model-derived string is rendered with textContent — never innerHTML —
// because thoughts and tool results are untrusted input.

import { createStorage } from '../shared/storage';
import type { AgentStep, ConsentAction, RunLog } from '../shared/types';

const storage = createStorage(chrome.storage.local);

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const el = {
  enabled: $<HTMLInputElement>('enabled'),
  action: $<HTMLSelectElement>('action'),
  baseUrl: $<HTMLInputElement>('baseUrl'),
  apiKey: $<HTMLInputElement>('apiKey'),
  model: $<HTMLInputElement>('model'),
  reasoningEffort: $<HTMLInputElement>('reasoningEffort'),
  save: $<HTMLButtonElement>('save'),
  runNow: $<HTMLButtonElement>('run-now'),
  refresh: $<HTMLButtonElement>('refresh-runs'),
  runs: $<HTMLDivElement>('runs'),
  export: $<HTMLButtonElement>('export'),
  clear: $<HTMLButtonElement>('clear'),
};

function stepBlock(step: AgentStep): HTMLElement {
  const div = document.createElement('div');
  div.className = 'step';

  const head = document.createElement('strong');
  head.textContent = `#${step.iteration} ${step.tool} · ${step.historyMessages} msgs resent`;

  const thought = document.createElement('p');
  thought.className = 'thought';
  thought.textContent = step.thought || '(no thought recorded)';

  const call = document.createElement('pre');
  call.textContent = `args: ${JSON.stringify(step.args)}`;

  const result = document.createElement('pre');
  if (step.result.startsWith('Error')) result.className = 'error';
  result.textContent = step.result;

  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${step.durationMs} ms`;

  const parts: HTMLElement[] = [head, thought];
  if (step.raw) {
    const raw = document.createElement('pre');
    raw.textContent = `raw model response: ${step.raw}`;
    parts.push(raw);
  }
  parts.push(call, result, meta);
  div.append(...parts);
  return div;
}

function renderRuns(runs: RunLog[]): void {
  el.runs.replaceChildren();
  if (!runs.length) {
    el.runs.textContent = 'No runs yet.';
    return;
  }
  for (const run of runs) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const last = run.steps.at(-1);
    const endedAt = last ? last.ts + last.durationMs : run.startedAt;
    const seconds = Math.max(0, Math.round((endedAt - run.startedAt) / 1000));
    const trigger = run.trigger && run.trigger !== 'auto' ? ` [${run.trigger}]` : '';
    summary.textContent =
      `${run.domain}${trigger} — ${run.outcome} · ${run.steps.length} steps · ~${seconds}s` +
      (run.finishReason ? ` · ${run.finishReason}` : '');
    details.append(summary);
    for (const step of run.steps) details.append(stepBlock(step));
    el.runs.append(details);
  }
}

async function load(): Promise<void> {
  const s = await storage.getSettings();
  el.enabled.checked = s.enabled;
  el.action.value = s.defaultAction;
  el.baseUrl.value = s.llm.baseUrl;
  el.apiKey.value = s.llm.apiKey ?? '';
  el.model.value = s.llm.model;
  el.reasoningEffort.value = s.llm.reasoningEffort ?? '';
  renderRuns(await storage.getRuns());
}

el.save.addEventListener('click', () => {
  void storage
    .saveSettings({
      enabled: el.enabled.checked,
      defaultAction: el.action.value as ConsentAction,
      llm: {
        baseUrl: el.baseUrl.value,
        apiKey: el.apiKey.value.trim() || undefined,
        model: el.model.value,
        reasoningEffort: el.reasoningEffort.value.trim() || undefined,
        // maxIterations/minIterations are not edited in the UI; storage merges them over.
      },
    })
    .then(() => {
      el.save.textContent = 'Saved';
      setTimeout(() => {
        el.save.textContent = 'Save settings';
      }, 1200);
    })
    .catch((e) => {
      el.save.textContent = `Save failed: ${e instanceof Error ? e.message : String(e)}`;
      setTimeout(() => {
        el.save.textContent = 'Save settings';
      }, 2500);
    });
});

el.runNow.addEventListener('click', () => {
  void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    if (tab?.id == null) return;
    void chrome.tabs
      .sendMessage(tab.id, { type: 'agent:run' })
      .then((res) => {
        const r = res as { ok?: boolean; reason?: string } | undefined;
        el.runNow.textContent = r?.ok
          ? 'Running… see Agent runs'
          : `Not started: ${r?.reason ?? 'unknown'}`;
        if (r?.ok) void storage.getRuns().then(renderRuns);
      })
      .catch(() => {
        el.runNow.textContent = 'Could not reach the page';
      });
  });
});

el.refresh.addEventListener('click', () => {
  void storage.getRuns().then(renderRuns);
});

el.export.addEventListener('click', () => {
  void storage.getRuns().then((runs) => {
    const blob = new Blob([JSON.stringify(runs, null, 2)], { type: 'application/json' });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `agent-runs-${stamp}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
});

el.clear.addEventListener('click', () => {
  void storage.clearRuns().then(() => renderRuns([]));
});

void load();
