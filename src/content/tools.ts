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

import type { ConsentAction, Observation } from '../shared/types';
import { isVisible } from './dom';
import { containerHint, observe } from './snapshot';

export interface ToolState {
  observation: Observation | null;
  /** Live elements, index-aligned with observation.elements. */
  elements: Element[];
  /** Containers from the latest observation (for verify_dismissed). */
  containers: Element[];
}

export interface ToolContext {
  doc: Document;
  action: ConsentAction;
  state: ToolState;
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
  run(args: unknown, ctx: ToolContext): ToolOutcome;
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

const isAcceptAllLabel = (el: Element): boolean =>
  /accept\s*all/i.test(`${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`);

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
  if (isCheckbox(el)) {
    return err(`Error: element #${index} is a checkbox — use set_checkbox instead.`);
  }
  if (ctx.action !== 'accept-all' && isAcceptAllLabel(el)) return err(acceptAllDenied(ctx.action));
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
      `Error: element #${index} is not a checkbox — click_element cannot toggle it and ` +
        'neither can this tool.',
    );
  }
  if (ctx.action !== 'accept-all' && isAcceptAllLabel(el)) return err(acceptAllDenied(ctx.action));
  (el as HTMLInputElement).checked = args.checked as boolean;
  const state = args.checked ? 'checked' : 'unchecked';
  return {
    ok: true,
    result: `Set checkbox #${index} "${st.observation.elements[index].text}" to ${state}.`,
  };
}

function verifyDismissed(_args: unknown, ctx: ToolContext): ToolOutcome {
  const st = ctx.state;
  if (!st.observation) return err(E_NO_SNAP);
  const still = st.containers.filter((c) => c.isConnected && isVisible(c));
  return {
    ok: true,
    result: { dismissed: still.length === 0, stillVisible: still.map(containerHint) },
  };
}

const FINISH_OUTCOMES = ['handled', 'unhandled', 'failed'] as const;

function finish(args: unknown, _ctx: ToolContext): ToolOutcome {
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
  return { ok: true, result: `finish recorded: ${a.outcome} — ${a.reason}` };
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
export function safeRun(tool: ToolSpec, args: unknown, ctx: ToolContext): ToolOutcome {
  try {
    return tool.run(args, ctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, result: `Error: tool "${tool.name}" failed unexpectedly — ${msg}.` };
  }
}
