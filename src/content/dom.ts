// Tiny DOM utilities shared by content-script modules.

/** Styles-based visibility check (works in browsers and jsdom; no layout engine needed). */
export function isVisible(el: Element): boolean {
  const view = el.ownerDocument?.defaultView;
  if (!view) return false;
  for (let node: Element | null = el; node;) {
    const style = view.getComputedStyle(node);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0' ||
      style.opacity === '0.0'
    ) {
      return false;
    }
    const parent: Element | null = node.parentElement;
    if (parent) {
      node = parent;
      continue;
    }
    // A shadow root's children have no parentElement; continue up through the host.
    const host: Element | null = (node.getRootNode() as ShadowRoot).host ?? null;
    node = host;
  }
  return true;
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
