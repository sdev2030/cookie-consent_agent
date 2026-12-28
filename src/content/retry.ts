// Second-chance scheduling for late-injecting consent banners. A banner that
// appears after the one-shot auto-run scan used to make identical page loads
// finish differently ('handled' vs 'unhandled') purely on CMP timing — see
// scripts/qa-live.mjs. These pure helpers decide when a finished run earns a
// re-check; the LLM still decides everything on each run.

import type { RunLog } from '../shared/types';

/** Delays (ms) after a finished run for the second-chance re-checks. */
export const RETRY_DELAYS_MS = [4000, 9000];

/**
 * True when the run's last observation reported no consent banner, using the
 * structured `observedHasBanner` verdict recorded on observe_page steps rather
 * than parsing the truncated display result.
 */
export function sawNoBanner(run: RunLog): boolean {
  for (let i = run.steps.length - 1; i >= 0; i--) {
    const step = run.steps[i];
    if (step.tool === 'observe_page') {
      return step.observedHasBanner === false;
    }
  }
  return false;
}

/** Whether a finished run earns a second-chance re-check. */
export function shouldRetry(run: RunLog, retriesUsed: number): boolean {
  return run.outcome === 'unhandled' && sawNoBanner(run) && retriesUsed < RETRY_DELAYS_MS.length;
}

/** Delay before retry #n (0-based); 0 once the budget is spent. */
export function nextRetryDelay(retriesUsed: number): number {
  return RETRY_DELAYS_MS[retriesUsed] ?? 0;
}
