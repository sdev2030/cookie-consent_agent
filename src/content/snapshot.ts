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

const isDocumentRoot = (el: Element): boolean =>
  el.tagName === 'HTML' || el.tagName === 'HEAD' || el.tagName === 'BODY';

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
  const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0];
  const hint = el.id ? `#${el.id}` : cls ? `.${cls}` : el.tagName.toLowerCase();
  return hint.slice(0, HINT_MAX);
}

function isConsentContainer(el: Element): boolean {
  if (el.closest('footer')) return false; // footer cookie statements are not banners
  if (isDocumentRoot(el)) return false; // page-wide classes like onetrust-box-closed are not banners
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

type WalkRoot = Document | ShadowRoot | Element;

/** Depth-first walk of descendants including open shadow roots. */
function* walkDescendants(root: WalkRoot): Generator<Element> {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    yield el;
    const shadowRoot = el.shadowRoot;
    if (shadowRoot) yield* walkDescendants(shadowRoot);
  }
}

/** Parent element across shadow boundaries (shadow root -> host). */
function composedParent(el: Element): Element | null {
  const parent = el.parentElement;
  if (parent) return parent;
  const host = (el.getRootNode() as ShadowRoot).host;
  return host ?? null;
}

/**
 * A consent container counts as visible UI only when it itself is visible and
 * has visible content: either the container is interactive, or at least one
 * descendant is visible. This avoids treating persistent wrappers (e.g.
 * OneTrust's #onetrust-consent-sdk after its banner child is hidden) as banners.
 */
export function isVisibleConsentContainer(el: Element): boolean {
  if (!isVisible(el)) return false;
  if (el.matches(INTERACTIVE)) return true;
  for (const child of walkDescendants(el)) {
    if (isVisible(child)) return true;
  }
  return false;
}

function isDescendantOf(el: Element, ancestor: Element): boolean {
  for (let node: Element | null = el; node; node = composedParent(node)) {
    if (node === ancestor) return true;
  }
  return false;
}

/** Buttons and checkbox inputs outrank links and text inputs when the cap is hit. */
function isPrimaryControl(el: Element): boolean {
  if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') return true;
  return el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox';
}

/**
 * Cheap presence check for consent-looking containers (visible or hidden),
 * including open shadow roots. Used only to gate late-banner retry LLM calls;
 * it makes no consent decision.
 */
export function hasConsentCandidates(doc: Document): boolean {
  for (const el of walkDescendants(doc)) {
    if (isConsentContainer(el)) return true;
  }
  return false;
}

export function observe(doc: Document): ObservationResult {
  // Top-level consent containers only: nested containers are deduplicated so
  // banner summaries and verify_dismissed do not repeat ancestors.
  const containers: Element[] = [];
  for (const el of walkDescendants(doc)) {
    if (!isConsentContainer(el)) continue;
    if (containers.some((c) => isDescendantOf(el, c))) continue;
    if (isVisibleConsentContainer(el)) containers.push(el);
  }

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
    for (const el of walkDescendants(container)) {
      if (el.matches(INTERACTIVE)) add(el);
    }
  }

  const primary = elements.filter(isPrimaryControl);
  const secondary = elements.filter((el) => !isPrimaryControl(el));
  const ordered = [...primary, ...secondary];
  const capped = ordered.slice(0, MAX_ELEMENTS);
  const omittedElements = Math.max(0, ordered.length - MAX_ELEMENTS);

  const hintOf = (el: Element): string => {
    const c = containers.find((cont) => isDescendantOf(el, cont));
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
    omittedElements,
  };
  return { observation, elements: capped, containers };
}
