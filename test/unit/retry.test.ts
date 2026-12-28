// Second-chance scheduling for late-injecting banners. Diagnosed via
// scripts/qa-live.mjs: a banner injected after the one-shot auto-run scan made
// identical page loads finish differently ('handled' vs 'unhandled') depending
// purely on CMP timing. These pure helpers decide when a finished run earns a
// re-check; the LLM still decides everything on each run.

import { describe, expect, it } from 'vitest';
import type { AgentStep, RunLog } from '../../src/shared/types';
import { nextRetryDelay, RETRY_DELAYS_MS, sawNoBanner, shouldRetry } from '../../src/content/retry';

function observeStep(observedHasBanner?: boolean, result = ''): AgentStep {
  return {
    iteration: 1,
    ts: 0,
    thought: '',
    tool: 'observe_page',
    args: null,
    result,
    durationMs: 0,
    historyMessages: 2,
    rawResponseChars: 10,
    observedHasBanner,
  };
}

function makeRun(overrides: Partial<RunLog> & { steps: AgentStep[] }): RunLog {
  return {
    runId: 'r1',
    domain: 'example.com',
    action: 'reject',
    startedAt: 0,
    outcome: 'unhandled',
    ...overrides,
  };
}

const NO_BANNER_JSON = '{"hasBanner":false,"bannerSummary":"","elements":[]}';
const BANNER_JSON = '{"hasBanner":true,"bannerSummary":"#cookie-banner","elements":[{"index":0}]}';

describe('sawNoBanner', () => {
  it('is true when the last observation verdict is observedHasBanner:false', () => {
    const run = makeRun({ steps: [observeStep(false, NO_BANNER_JSON)] });
    expect(sawNoBanner(run)).toBe(true);
  });

  it('is false when the observation verdict is observedHasBanner:true', () => {
    const run = makeRun({ steps: [observeStep(true, BANNER_JSON)] });
    expect(sawNoBanner(run)).toBe(false);
  });

  it('uses the LAST observation when there are several', () => {
    const run = makeRun({
      steps: [observeStep(true, BANNER_JSON), observeStep(false, NO_BANNER_JSON)],
    });
    expect(sawNoBanner(run)).toBe(true);
  });

  it('is false when no observe_page step ran (e.g. the LLM call failed first)', () => {
    const run = makeRun({ steps: [] });
    expect(sawNoBanner(run)).toBe(false);
  });

  it('uses the structured verdict, not the result text', () => {
    const run = makeRun({ steps: [observeStep(false, 'Observation omitted from the preview')] });
    expect(sawNoBanner(run)).toBe(true);
    const legacy = makeRun({ steps: [observeStep(undefined, NO_BANNER_JSON)] });
    expect(sawNoBanner(legacy)).toBe(false);
  });
});

describe('shouldRetry', () => {
  const noBannerRun = makeRun({ steps: [observeStep(false, NO_BANNER_JSON)] });

  it('retries an unhandled run that saw no banner', () => {
    expect(shouldRetry(noBannerRun, 0)).toBe(true);
  });

  it('does not retry once the delay budget is spent', () => {
    expect(shouldRetry(noBannerRun, RETRY_DELAYS_MS.length)).toBe(false);
  });

  it('does not retry a handled run', () => {
    expect(shouldRetry(makeRun({ outcome: 'handled', steps: noBannerRun.steps }), 0)).toBe(false);
  });

  it('does not retry a failed run (network errors are not banner timing)', () => {
    expect(shouldRetry(makeRun({ outcome: 'failed', steps: noBannerRun.steps }), 0)).toBe(false);
  });

  it('does not retry when a banner was seen (nothing late to catch)', () => {
    const run = makeRun({ steps: [observeStep(true, BANNER_JSON)] });
    expect(shouldRetry(run, 0)).toBe(false);
  });
});

describe('nextRetryDelay', () => {
  it('returns the configured delays in order', () => {
    expect(nextRetryDelay(0)).toBe(RETRY_DELAYS_MS[0]);
    expect(nextRetryDelay(1)).toBe(RETRY_DELAYS_MS[1]);
  });

  it('returns 0 once the budget is spent', () => {
    expect(nextRetryDelay(RETRY_DELAYS_MS.length)).toBe(0);
  });
});
