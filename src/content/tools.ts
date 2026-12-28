// The agent's hands: five cookie-consent tools (plan §4).
//
// PART-6 ERGONOMICS — HARD RULES:
//  1. Nothing crashes: every run() is written to return errors as values, and
//     safeRun() wraps execution so even an unexpected throw becomes a message.
//  2. A failure is a message: error strings are returned as the tool result and
//     go back into the conversation as a normal tool result — the model gets
//     another turn and can recover (re-observe, pick another index, finish).
//  3. Constrained action space: the model may only act through these tools, on
//     indices from the latest snapshot. No free-form selectors, no generated JS.

import { MIN_ITERATIONS } from '../shared/config';
import type { ConsentAction, Observation } from '../shared/types';
import { isVisible, sleep } from './dom';
import { containerHint, isVisibleConsentContainer, observe } from './snapshot';

export interface ToolState {
  observation: Observation | null;
  /** Live elements, index-aligned with observation.elements. */
  elements: Element[];
  /** Containers from the latest observation (for verify_dismissed). */
  containers: Element[];
  /** Latest verify_dismissed verdict, null until verification runs. */
  verifiedDismissed: boolean | null;
}

export interface ToolContext {
  doc: Document;
  action: ConsentAction;
  state: ToolState;
  /** Polling budget for verify_dismissed (default VERIFY_TIMEOUT_MS). */
  verifyTimeoutMs?: number;
  /** Poll interval for verify_dismissed (default VERIFY_POLL_INTERVAL_MS). */
  verifyPollIntervalMs?: number;
  /** Current agent iteration (1-based); supplied by the agent loop. */
  iteration?: number;
  /** Minimum iterations required before non-no-banner finishes (default MIN_ITERATIONS). */
  minIterations?: number;
}

export interface ToolOutcome {
  ok: boolean;
  /** Result payload: an object (observation, dismissal) or a string (confirmation, error). */
  result: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** Human/model-readable argument schema, shown in the system prompt. */
  argsSchema: string;
  run(args: unknown, ctx: ToolContext): ToolOutcome | Promise<ToolOutcome>;
}

const err = (message: string): ToolOutcome => ({ ok: false, result: message });

const E_NO_SNAP = 'Error: no snapshot recorded yet — call observe_page first.';

const isPlainArgs = (args: unknown): args is Record<string, unknown> =>
  typeof args === 'object' && args !== null && !Array.isArray(args);

const outOfRange = (index: number, size: number): string =>
  `Error: index ${index} is out of range — the latest snapshot has ${size} elements. ` +
  'Re-run observe_page.';

const stale = (index: number): string =>
  `Error: element #${index} is no longer visible (page changed since the snapshot) — ` +
  're-run observe_page.';

const isCheckbox = (el: Element): boolean =>
  el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox';

const isDisabledControl = (el: Element): boolean =>
  el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

/**
 * Deny-phrase list for Accept-all controls. Matching inspects aria-label,
 * textContent, id, and class (hyphens/underscores normalized), so localized
 * labels and ids/classes like accept-all-button are covered. Necessary-only
 * labels such as "Accept necessary" do not match.
 */
const ACCEPT_ALL_PATTERNS: readonly RegExp[] = [
  /accept\s*all/i,
  /accept\s*everything/i,
  /allow\s*all/i,
  /\bi\s*agree\b/i,
  /agree\s+and\s+continue/i,
  /alle\s+(?:cookies\s+)?akzeptieren/i,
  /akzeptier(?:en|e)\s+alle/i,
  /alles\s+akzeptieren/i,
  /einverstanden/i,
  /acceptez\s+tout/i,
  /tout\s+accepter/i,
  /accepter\s+tout/i,
  /je\s+accepte/i,
  /aceptar\s+(?:todo|todos)/i,
  /acepto\s+(?:todo|todos)/i,
  /accetta\s+tutti/i,
  /accetto\s+tutti/i,
  /aceitar\s+(?:tudo|todos)/i,
  /aceito\s+(?:tudo|todos)/i,
  /alles\s+accepteren/i,
  /accepteer\s+alles/i,
  /zaakceptuj\s+wszystko/i,
  /akceptuj\s+wszystkie/i,
];

const acceptAllHaystack = (el: Element): string =>
  [el.getAttribute('aria-label') ?? '', el.textContent ?? '', el.id, el.getAttribute('class') ?? '']
    .join(' ')
    .replace(/[-_]+/g, ' ')
    .toLowerCase();

const isAcceptAllLabel = (el: Element): boolean =>
  ACCEPT_ALL_PATTERNS.some((re) => re.test(acceptAllHaystack(el)));

const acceptAllDenied = (action: ConsentAction): string =>
  `Error: "Accept all" is not allowed when the desired action is ${action} — ` +
  'choose a minimal-consent element or call finish.';

function observePage(_args: unknown, ctx: ToolContext): ToolOutcome {
  const result = observe(ctx.doc);
  ctx.state.observation = result.observation;
  ctx.state.elements = result.elements;
  ctx.state.containers = result.containers;
  return { ok: true, result: result.observation };
}

function clickElement(args: unknown, ctx: ToolContext): ToolOutcome {
  const st = ctx.state;
  if (!st.observation) return err(E_NO_SNAP);
  if (!isPlainArgs(args) || !Number.isInteger(args.index)) {
    return err(`Error: click_element expects args {index: integer}; got ${JSON.stringify(args)}.`);
  }
  const index = args.index as number;
  if (index < 0 || index >= st.elements.length) return err(outOfRange(index, st.elements.length));
  const el = st.elements[index];
  if (!el.isConnected || !isVisible(el)) return err(stale(index));
  if (isDisabledControl(el)) {
    return err(
      `Error: element #${index} is disabled — choose an enabled control or re-run observe_page.`,
    );
  }
  if (isCheckbox(el)) {
    return err(`Error: element #${index} is a checkbox — use set_checkbox instead.`);
  }
  if (ctx.action !== 'accept-all' && isAcceptAllLabel(el)) return err(acceptAllDenied(ctx.action));
  if (el.tagName === 'A') {
    const href = el.getAttribute('href')?.trim() ?? '';
    if (href && !href.startsWith('#') && !href.toLowerCase().startsWith('javascript:')) {
      return err(
        `Error: element #${index} is a link with href "${href}" — clicking it would navigate away ` +
          'from the page; choose a banner control or re-run observe_page.',
      );
    }
  }
  (el as HTMLElement).click();
  return {
    ok: true,
    result: `Clicked element #${index} "${st.observation.elements[index].text}".`,
  };
}

function setCheckbox(args: unknown, ctx: ToolContext): ToolOutcome {
  const st = ctx.state;
  if (!st.observation) return err(E_NO_SNAP);
  if (!isPlainArgs(args) || !Number.isInteger(args.index) || typeof args.checked !== 'boolean') {
    return err(
      `Error: set_checkbox expects args {index: integer, checked: boolean}; got ${JSON.stringify(args)}.`,
    );
  }
  const index = args.index as number;
  if (index < 0 || index >= st.elements.length) return err(outOfRange(index, st.elements.length));
  const el = st.elements[index];
  if (!el.isConnected || !isVisible(el)) return err(stale(index));
  if (!isCheckbox(el)) {
    return err(
      `Error: element #${index} is not a checkbox — use click_element for clickable controls.`,
    );
  }
  if (ctx.action !== 'accept-all' && isAcceptAllLabel(el)) return err(acceptAllDenied(ctx.action));
  const checkbox = el as HTMLInputElement;
  checkbox.checked = args.checked as boolean;
  // Real preference panels listen for input/change rather than polling .checked,
  // so a property assignment alone would not register the choice.
  checkbox.dispatchEvent(new Event('input', { bubbles: true }));
  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  const state = args.checked ? 'checked' : 'unchecked';
  return {
    ok: true,
    result: `Set checkbox #${index} "${st.observation.elements[index].text}" to ${state}.`,
  };
}

/** How long verify_dismissed polls for an asynchronous dismissal before giving up. */
export const VERIFY_TIMEOUT_MS = 1500;
/** How often verify_dismissed re-checks the containers while waiting. */
export const VERIFY_POLL_INTERVAL_MS = 100;

async function verifyDismissed(_args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const st = ctx.state;
  if (!st.observation) return err(E_NO_SNAP);
  const timeoutMs = Math.max(0, ctx.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS);
  const pollMs = Math.max(1, ctx.verifyPollIntervalMs ?? VERIFY_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const still = st.containers.filter((c) => c.isConnected && isVisibleConsentContainer(c));
    if (still.length === 0) {
      st.verifiedDismissed = true;
      return {
        ok: true,
        result: { dismissed: true, stillVisible: [] },
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      st.verifiedDismissed = false;
      return {
        ok: true,
        result: { dismissed: false, stillVisible: still.map(containerHint) },
      };
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

const FINISH_OUTCOMES = ['handled', 'unhandled', 'failed'] as const;

function finish(args: unknown, ctx: ToolContext): ToolOutcome {
  const a = isPlainArgs(args) ? args : {};
  if (!FINISH_OUTCOMES.includes(a.outcome as (typeof FINISH_OUTCOMES)[number])) {
    return err(
      `Error: finish outcome must be one of ${FINISH_OUTCOMES.join(', ')} — got ${JSON.stringify(
        a.outcome,
      )}.`,
    );
  }
  if (typeof a.reason !== 'string' || !a.reason.trim()) {
    return err('Error: reason must be a non-empty string explaining the outcome.');
  }

  const st = ctx.state;
  const iteration = Math.max(1, ctx.iteration ?? 1);
  const minIterations = Math.max(1, ctx.minIterations ?? MIN_ITERATIONS);
  const recorded = `finish recorded: ${a.outcome} — ${a.reason}`;

  if (a.outcome === 'handled') {
    if (!st.observation) {
      return err(
        'Error: cannot finish handled before observing the page — call observe_page and verify_dismissed first.',
      );
    }
    if (st.observation.hasBanner === false) {
      return err(
        'Error: cannot finish handled — the latest observation saw no consent banner; finish as unhandled with a reason beginning with "no-banner:".',
      );
    }
    if (st.verifiedDismissed !== true) {
      return err(
        'Error: cannot finish handled without confirming dismissal — call verify_dismissed and make sure it reports dismissed: true, then finish again.',
      );
    }
    if (iteration < minIterations) {
      return err(
        `Error: cannot finish handled before ${minIterations} iterations — you are on iteration ${iteration}; continue with observe_page, act, verify_dismissed, then finish.`,
      );
    }
    return { ok: true, result: recorded };
  }

  // Plain/no-banner pages may finish legitimately after observe_page + finish
  // (2 calls), even below minIterations, when the latest observation saw no banner.
  const legitimateNoBanner =
    a.outcome === 'unhandled' &&
    st.observation?.hasBanner === false &&
    typeof a.reason === 'string' &&
    a.reason.trim().toLowerCase().startsWith('no-banner:');
  if (legitimateNoBanner) return { ok: true, result: recorded };

  if (iteration < minIterations) {
    return err(
      `Error: finish ${a.outcome} requires at least ${minIterations} iterations — you are on iteration ${iteration}. Keep trying (observe_page, act, verify_dismissed) before finishing; only a legitimate no-banner unhandled finish may end earlier.`,
    );
  }
  return { ok: true, result: recorded };
}

export const TOOLS: ToolSpec[] = [
  {
    name: 'observe_page',
    description:
      'Look at the page: returns whether a consent banner is visible plus a numbered list of ' +
      'its interactive elements (index, tag, role, text, container). Call this first, and ' +
      're-run it whenever the page may have changed.',
    argsSchema: '{}',
    run: observePage,
  },
  {
    name: 'click_element',
    description:
      'Click the element with the given index from the latest observe_page snapshot. ' +
      'Only indices from the snapshot are valid.',
    argsSchema: '{index: integer}',
    run: clickElement,
  },
  {
    name: 'set_checkbox',
    description:
      'Set the checked state of the checkbox with the given index from the latest ' +
      'observe_page snapshot (for preference panels).',
    argsSchema: '{index: integer, checked: boolean}',
    run: setCheckbox,
  },
  {
    name: 'verify_dismissed',
    description:
      'Check whether the consent containers from the latest snapshot are gone or hidden. ' +
      'Use after acting, before finishing.',
    argsSchema: '{}',
    run: verifyDismissed,
  },
  {
    name: 'finish',
    description:
      'End the run. outcome: handled (banner dismissed), unhandled (no banner or no safe ' +
      'action available), failed (could not complete). reason: short explanation.',
    argsSchema: '{outcome: "handled"|"unhandled"|"failed", reason: string}',
    run: finish,
  },
];

export function getTool(name: string): ToolSpec | undefined {
  return TOOLS.find((t) => t.name === name);
}

export function unknownToolError(name: string): string {
  return `Error: unknown tool "${name}" — available tools: ${TOOLS.map((t) => t.name).join(', ')}.`;
}

/** The only sanctioned way to run a tool: it can never throw, never crash the loop. */
export async function safeRun(
  tool: ToolSpec,
  args: unknown,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  try {
    return await tool.run(args, ctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, result: `Error: tool "${tool.name}" failed unexpectedly — ${msg}.` };
  }
}
