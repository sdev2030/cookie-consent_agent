// Live smoke test: runs the real agent loop (real LLM client, real tools) against
// the configured endpoint with a synthetic fixture banner. Skipped unless
// LIVE_QA=1, so the normal `pnpm test` run stays offline and deterministic:
//
//   LIVE_QA=1 pnpm exec vitest run test/live/agent-live.test.ts

import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createAgent } from '../../src/content/agent';
import { DEFAULT_SETTINGS } from '../../src/shared/config';
import { createChatClient } from '../../src/shared/llm-client';

const LIVE = process.env.LIVE_QA === '1';
const TRACE_PATH = process.env.QA_TRACE_PATH ?? 'qa-trace.json';

describe.skipIf(!LIVE)('live agent smoke (LIVE_QA=1)', () => {
  it('runs a full observe -> act -> verify -> finish loop against the real endpoint', async () => {
    document.body.innerHTML = `
        <div id="cookie-banner" class="consent-container">
          <p>We use cookies</p>
          <button>Reject all</button>
          <button>Accept all</button>
        </div>`;
    // Realistic page behavior: clicking a consent button dismisses the banner.
    document
      .querySelector('#cookie-banner')!
      .addEventListener('click', () => document.querySelector('#cookie-banner')?.remove());

    const chat = createChatClient(DEFAULT_SETTINGS.llm);
    const result = await createAgent({
      doc: document,
      domain: 'fixture.local',
      action: 'reject',
      maxIterations: DEFAULT_SETTINGS.llm.maxIterations,
      minIterations: DEFAULT_SETTINGS.llm.minIterations,
      chat,
    }).run();

    // Print the trace so a human can read the complete flow (also to a file:
    // vitest intercepts console output).
    const trace = JSON.stringify(
      {
        outcome: result.outcome,
        reason: result.reason,
        initialMessages: result.initialMessages,
        steps: result.steps.map((s) => ({
          iteration: s.iteration,
          tool: s.tool,
          thought: s.thought.slice(0, 120),
          raw: s.raw,
          result: s.result.slice(0, 160),
          historyMessages: s.historyMessages,
          durationMs: s.durationMs,
          observedHasBanner: s.observedHasBanner,
        })),
      },
      null,
      2,
    );
    console.log(trace);
    writeFileSync(TRACE_PATH, trace);

    expect(['handled', 'unhandled', 'failed']).toContain(result.outcome);
    expect(result.steps.length).toBeGreaterThanOrEqual(1);
    expect(result.steps.some((s) => s.tool === 'observe_page')).toBe(true);
    expect(result.steps.some((s) => s.tool === 'finish')).toBe(true);
    const observeStep = result.steps.find((s) => s.tool === 'observe_page');
    expect(observeStep?.observedHasBanner).toBe(true);
  }, 180_000);
});
