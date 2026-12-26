// The agent's eyes (observe_page tool): a numbered list of visible interactive
// elements inside consent-looking containers. Pure observation — the LLM decides
// everything from this; nothing here decides or acts.

import type { Observation } from '../shared/types';
import { isVisible } from './dom';

/**
 * Observation-scoping vocabulary (id/class hints + dialog semantics). This only
 * narrows what the snapshot contains; it is not a detection pipeline and makes
 * no consent decisions.
 */
const CONSENT_VOCAB =
  /cookie|consent|gdpr|ccpa|privac|onetrust|cookiebot|didomi|sourcepoint|trustarc|usercentrics|complianz|termly|ketch|qc-cmp/i;

const INTERACTIVE = 'button, a, [role="button"], input';

export const MAX_ELEMENTS = 30;
export const TEXT_MAX = 80;
const SUMMARY_MAX = 120;
const HINT_MAX = 40;

export interface ObservationResult {
  /** Serializable observation for the model and the logs. */
  observation: Observation;
  /** Live element references, index-aligned with observation.elements. */
  elements: Element[];
  /** Visible consent containers seen by this observation (for verify_dismissed). */
  containers: Element[];
}

export function containerHint(el: Element): string {
  const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? '';
  const hint = el.id ? `#${el.id}` : cls ? `.${cls}` : el.tagName.toLowerCase();
  return hint.slice(0, HINT_MAX);
}

function isConsentContainer(el: Element): boolean {
  if (el.closest('footer')) return false; // footer cookie statements are not banners
  const hint = `${el.id} ${el.getAttribute('class') ?? ''}`.toLowerCase();
  if (CONSENT_VOCAB.test(hint)) return true;
  return el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true';
}

function elementText(el: Element): string {
  let raw = el.getAttribute('aria-label') ?? el.textContent ?? '';
  if (!raw.trim() && el.tagName === 'INPUT') {
    const input = el as HTMLInputElement;
    raw = input.value || el.getAttribute('placeholder') || el.getAttribute('name') || '';
  }
  if (!raw.trim() && el.tagName === 'INPUT') {
    raw = `[${el.getAttribute('type') ?? 'input'}]`;
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
}

export function observe(doc: Document): ObservationResult {
  const containers = Array.from(doc.querySelectorAll('*')).filter(
    (el) => isConsentContainer(el) && isVisible(el),
  );

  const elements: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element): void => {
    if (!seen.has(el) && isVisible(el)) {
      seen.add(el);
      elements.push(el);
    }
  };
  for (const container of containers) {
    if (container.matches(INTERACTIVE)) add(container);
    for (const el of container.querySelectorAll(INTERACTIVE)) add(el);
  }

  const capped = elements.slice(0, MAX_ELEMENTS);
  const hintOf = (el: Element): string => {
    const c = containers.find((cont) => el === cont || cont.contains(el));
    return c ? containerHint(c) : '';
  };

  const observation: Observation = {
    hasBanner: containers.length > 0,
    bannerSummary: containers.map(containerHint).join(', ').slice(0, SUMMARY_MAX),
    elements: capped.map((el, i) => ({
      index: i,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role'),
      text: elementText(el),
      containerHint: hintOf(el),
    })),
  };
  return { observation, elements: capped, containers };
}
