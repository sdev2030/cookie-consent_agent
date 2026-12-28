import { describe, expect, it } from 'vitest';
import { MIN_ITERATIONS } from '../../src/shared/config';
import type { ConsentAction } from '../../src/shared/types';
import {
  TOOLS,
  getTool,
  safeRun,
  unknownToolError,
  type ToolContext,
  type ToolSpec,
} from '../../src/content/tools';

const BANNER = `
  <div id="cky-box" class="cky-consent-container">
    <button>Reject all</button>
    <button>Accept all</button>
    <input type="checkbox" aria-label="Marketing">
  </div>`;

const mount = (html: string): Document => {
  document.body.innerHTML = html;
  return document;
};

const makeCtx = (
  doc: Document,
  action: ConsentAction = 'reject',
  opts: {
    verifyTimeoutMs?: number;
    verifyPollIntervalMs?: number;
    iteration?: number;
    minIterations?: number;
  } = {},
): ToolContext => ({
  doc,
  action,
  state: { observation: null, elements: [], containers: [], verifiedDismissed: null },
  verifyTimeoutMs: opts.verifyTimeoutMs ?? 0,
  verifyPollIntervalMs: opts.verifyPollIntervalMs ?? 10,
  iteration: opts.iteration ?? MIN_ITERATIONS,
  minIterations: opts.minIterations ?? MIN_ITERATIONS,
});

const run = async (name: string, args: unknown, ctx: ToolContext) =>
  safeRun(getTool(name)!, args, ctx);

describe('tool registry', () => {
  it('exposes exactly the five planned tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'observe_page',
      'click_element',
      'set_checkbox',
      'verify_dismissed',
      'finish',
    ]);
  });

  it('gives every tool a description and an args schema', () => {
    for (const tool of TOOLS) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.argsSchema.length).toBeGreaterThan(1);
    }
  });

  it('getTool returns undefined for unknown names', () => {
    expect(getTool('nope')).toBeUndefined();
  });

  it('unknownToolError lists the available tools', () => {
    expect(unknownToolError('fly')).toBe(
      'Error: unknown tool "fly" — available tools: observe_page, click_element, ' +
        'set_checkbox, verify_dismissed, finish.',
    );
  });
});

describe('observe_page', () => {
  it('records the snapshot in state and returns the observation', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    const out = await run('observe_page', {}, ctx);
    expect(out.ok).toBe(true);
    const obs = out.result as { hasBanner: boolean; elements: { text: string }[] };
    expect(obs.hasBanner).toBe(true);
    expect(obs.elements.map((e) => e.text)).toEqual(['Reject all', 'Accept all', 'Marketing']);
    expect(ctx.state.observation).not.toBeNull();
    expect(ctx.state.elements).toHaveLength(3);
    expect(ctx.state.elements[0]).toBe(doc.querySelectorAll('button')[0]);
  });

  it('tolerates junk args (it takes none)', async () => {
    const doc = mount(BANNER);
    const out = await run('observe_page', 'garbage', makeCtx(doc));
    expect(out.ok).toBe(true);
  });
});

describe('click_element', () => {
  it('clicks the indexed element and confirms with its text', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelectorAll('button')[0].addEventListener('click', () => {
      clicked = true;
    });
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('Clicked element #0 "Reject all".');
    expect(clicked).toBe(true);
  });

  it('errors helpfully when no snapshot exists yet', async () => {
    const out = await run('click_element', { index: 0 }, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });

  it('errors on a non-integer index', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: '0' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('click_element expects args {index: integer}');
  });

  it('errors on an out-of-range index with the snapshot size', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: 12 }, ctx);
    expect(out.result).toBe(
      'Error: index 12 is out of range — the latest snapshot has 3 elements. Re-run observe_page.',
    );
  });

  it('errors when the element is a checkbox', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: 2 }, ctx);
    expect(out.result).toBe('Error: element #2 is a checkbox — use set_checkbox instead.');
  });

  it('errors when the element vanished from the DOM after the snapshot', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    doc.querySelectorAll('button')[0].remove();
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.result).toBe(
      'Error: element #0 is no longer visible (page changed since the snapshot) — re-run observe_page.',
    );
  });

  it('errors when the element was hidden after the snapshot', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    (doc.querySelectorAll('button')[0] as HTMLElement).style.display = 'none';
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('no longer visible');
  });

  it('refuses Accept all when the desired action is reject', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: 1 }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toBe(
      'Error: "Accept all" is not allowed when the desired action is reject — ' +
        'choose a minimal-consent element or call finish.',
    );
  });

  it('refuses Accept all when the desired action is accept-necessary', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'accept-necessary');
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: 1 }, ctx);
    expect(out.result).toContain('when the desired action is accept-necessary');
  });

  it('allows Accept all when the desired action is accept-all', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'accept-all');
    await run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelectorAll('button')[1].addEventListener('click', () => {
      clicked = true;
    });
    const out = await run('click_element', { index: 1 }, ctx);
    expect(out.ok).toBe(true);
    expect(clicked).toBe(true);
  });

  it('refuses disabled controls instead of reporting a successful click', async () => {
    const doc = mount(`
      <div id="cookie-banner">
        <button disabled>Reject all</button>
        <button aria-disabled="true">Accept necessary</button>
      </div>`);
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    for (let i = 0; i < 2; i++) {
      const out = await run('click_element', { index: i }, ctx);
      expect(out.ok).toBe(false);
      expect(out.result).toContain('disabled');
    }
  });

  it('refuses links whose href would navigate away from the page', async () => {
    const doc = mount('<div id="cookie-banner"><a href="/privacy-policy">Cookie policy</a></div>');
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelector('a')!.addEventListener('click', () => {
      clicked = true;
    });
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('navigate away');
    expect(clicked).toBe(false);
  });

  it('allows anchors without navigation hrefs', async () => {
    const doc = mount('<div id="cookie-banner"><a>Manage cookies</a></div>');
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelector('a')!.addEventListener('click', () => {
      clicked = true;
    });
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(true);
    expect(clicked).toBe(true);
  });

  it('refuses localized and id-based Accept-all controls when reject', async () => {
    const doc = mount(`
      <div id="cookie-banner">
        <button>Alle akzeptieren</button>
        <button>Accept everything</button>
        <button id="accept-all-button">Continue</button>
        <button>Agree and continue</button>
      </div>`);
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    for (let i = 0; i < 4; i++) {
      const out = await run('click_element', { index: i }, ctx);
      expect(out.ok).toBe(false);
      expect(out.result).toContain('is not allowed when the desired action is reject');
    }
  });

  it('still allows necessary-only accept controls when reject', async () => {
    const doc = mount('<div id="cookie-banner"><button>Accept necessary</button></div>');
    const ctx = makeCtx(doc, 'reject');
    await run('observe_page', {}, ctx);
    const out = await run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(true);
  });
});

describe('set_checkbox', () => {
  it('toggles the indexed checkbox and confirms', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('set_checkbox', { index: 2, checked: false }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('Set checkbox #2 "Marketing" to unchecked.');
    expect((doc.querySelector('input') as HTMLInputElement).checked).toBe(false);
  });

  it('fires input and change events so preference handlers see the toggle', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const checkbox = doc.querySelector('input') as HTMLInputElement;
    const events: string[] = [];
    checkbox.addEventListener('input', () => events.push('input'));
    checkbox.addEventListener('change', () => events.push('change'));
    const out = await run('set_checkbox', { index: 2, checked: true }, ctx);
    expect(out.ok).toBe(true);
    expect(checkbox.checked).toBe(true);
    expect(events).toEqual(['input', 'change']);
  });

  it('requires a boolean checked', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('set_checkbox', { index: 2, checked: 'no' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('set_checkbox expects args {index: integer, checked: boolean}');
  });

  it('errors when the element is not a checkbox', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('set_checkbox', { index: 0, checked: false }, ctx);
    expect(out.result).toBe(
      'Error: element #0 is not a checkbox — use click_element for clickable controls.',
    );
  });

  it('errors when no snapshot exists yet', async () => {
    const out = await run('set_checkbox', { index: 0, checked: false }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });
});

describe('verify_dismissed', () => {
  it('reports the banner still visible', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const out = await run('verify_dismissed', {}, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ dismissed: false, stillVisible: ['#cky-box'] });
  });

  it('reports dismissed once the container is removed', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    doc.querySelector('#cky-box')!.remove();
    const out = await run('verify_dismissed', {}, ctx);
    expect(out.result).toEqual({ dismissed: true, stillVisible: [] });
  });

  it('reports dismissed once the container is hidden', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    (doc.querySelector('#cky-box') as HTMLElement).style.display = 'none';
    const out = await run('verify_dismissed', {}, ctx);
    expect((out.result as { dismissed: boolean }).dismissed).toBe(true);
  });

  it('reports dismissed when a wrapper stays visible but its banner child is hidden', async () => {
    const doc = mount(`
      <div id="onetrust-consent-sdk">
        <div id="onetrust-banner-sdk"><button>Reject</button></div>
      </div>`);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    expect(ctx.state.containers.map((c) => c.id)).toEqual(['onetrust-consent-sdk']);
    (doc.querySelector('#onetrust-banner-sdk') as HTMLElement).style.display = 'none';
    const out = await run('verify_dismissed', {}, ctx);
    expect(out.result).toEqual({ dismissed: true, stillVisible: [] });
  });

  it('waits briefly for a container dismissed asynchronously after a click', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject', { verifyTimeoutMs: 400, verifyPollIntervalMs: 10 });
    await run('observe_page', {}, ctx);
    setTimeout(() => doc.querySelector('#cky-box')!.remove(), 25);
    const out = await run('verify_dismissed', {}, ctx);
    expect(out.result).toEqual({ dismissed: true, stillVisible: [] });
  });

  it('errors when no snapshot exists yet', async () => {
    const out = await run('verify_dismissed', {}, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });
});

describe('finish', () => {
  it('accepts a valid outcome and reason', async () => {
    const out = await run(
      'finish',
      { outcome: 'unhandled', reason: 'clicked Reject all' },
      makeCtx(mount(BANNER)),
    );
    expect(out.ok).toBe(true);
    expect(out.result).toBe('finish recorded: unhandled — clicked Reject all');
  });

  it('rejects an unknown outcome', async () => {
    const out = await run('finish', { outcome: 'maybe', reason: 'x' }, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe(
      'Error: finish outcome must be one of handled, unhandled, failed — got "maybe".',
    );
  });

  it('rejects an empty reason', async () => {
    const out = await run('finish', { outcome: 'handled', reason: '' }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: reason must be a non-empty string explaining the outcome.');
  });

  it('rejects a non-string reason', async () => {
    const out = await run('finish', { outcome: 'handled', reason: 42 }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: reason must be a non-empty string explaining the outcome.');
  });

  it('rejects missing args without crashing', async () => {
    const out = await run('finish', null, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toContain('finish outcome must be one of');
  });
});

describe('finish verification guard', () => {
  it('rejects handled before observing or verifying the page', async () => {
    const out = await run(
      'finish',
      { outcome: 'handled', reason: 'clicked reject' },
      makeCtx(mount(BANNER)),
    );
    expect(out.ok).toBe(false);
    expect(out.result).toContain('cannot finish handled');
  });

  it('rejects handled when verify_dismissed reported the banner still visible', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    const verify = await run('verify_dismissed', {}, ctx);
    expect((verify.result as { dismissed: boolean }).dismissed).toBe(false);
    const out = await run('finish', { outcome: 'handled', reason: 'gone' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('verify_dismissed');
  });

  it('accepts handled after verify_dismissed confirms the banner is dismissed', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    doc.querySelector('#cky-box')!.remove();
    const verify = await run('verify_dismissed', {}, ctx);
    expect((verify.result as { dismissed: boolean }).dismissed).toBe(true);
    const out = await run('finish', { outcome: 'handled', reason: 'gone' }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('finish recorded: handled — gone');
  });

  it('rejects handled when the latest observation saw no consent banner', async () => {
    const doc = mount('<main><h1>Hi</h1></main>');
    const ctx = makeCtx(doc);
    await run('observe_page', {}, ctx);
    await run('verify_dismissed', {}, ctx);
    const out = await run('finish', { outcome: 'handled', reason: 'gone' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('no consent banner');
  });

  it('allows unhandled and failed without verification', async () => {
    const ctx = makeCtx(mount(BANNER));
    const u = await run('finish', { outcome: 'unhandled', reason: 'no-banner: none' }, ctx);
    expect(u.ok).toBe(true);
    const f = await run('finish', { outcome: 'failed', reason: 'stuck' }, ctx);
    expect(f.ok).toBe(true);
  });

  it('rejects failed before minIterations', async () => {
    const out = await run(
      'finish',
      { outcome: 'failed', reason: 'stuck early' },
      makeCtx(mount(BANNER), 'reject', { iteration: 2 }),
    );
    expect(out.ok).toBe(false);
    expect(out.result).toContain('requires at least 3 iterations');
  });

  it('rejects unhandled before minIterations when a banner was seen', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject', { iteration: 2 });
    await run('observe_page', {}, ctx);
    const out = await run('finish', { outcome: 'unhandled', reason: 'blocked' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('requires at least 3 iterations');
  });

  it('rejects a no-banner reason early when a banner was observed', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject', { iteration: 2 });
    await run('observe_page', {}, ctx);
    const out = await run('finish', { outcome: 'unhandled', reason: 'no-banner: none' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('requires at least 3 iterations');
  });

  it('allows a legitimate plain no-banner unhandled finish in 2 iterations', async () => {
    const doc = mount('<main><h1>Hi</h1></main>');
    const ctx = makeCtx(doc, 'reject', { iteration: 2 });
    await run('observe_page', {}, ctx);
    const out = await run('finish', { outcome: 'unhandled', reason: 'no-banner: none' }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('finish recorded: unhandled — no-banner: none');
  });

  it('honours a configured minIterations for early finishes', async () => {
    const ctx = makeCtx(mount(BANNER), 'reject', { iteration: 3, minIterations: 5 });
    const early = await run('finish', { outcome: 'failed', reason: 'early' }, ctx);
    expect(early.ok).toBe(false);
    expect(early.result).toContain('requires at least 5 iterations');
    ctx.iteration = 5;
    const later = await run('finish', { outcome: 'failed', reason: 'later' }, ctx);
    expect(later.ok).toBe(true);
    expect(later.result).toBe('finish recorded: failed — later');
  });

  it('rejects handled before configured minIterations even after verification', async () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject', { iteration: 3, minIterations: 4 });
    await run('observe_page', {}, ctx);
    doc.querySelector('#cky-box')!.remove();
    const verify = await run('verify_dismissed', {}, ctx);
    expect((verify.result as { dismissed: boolean }).dismissed).toBe(true);
    const early = await run('finish', { outcome: 'handled', reason: 'gone' }, ctx);
    expect(early.ok).toBe(false);
    expect(early.result).toContain('cannot finish handled before 4 iterations');
    ctx.iteration = 4;
    const later = await run('finish', { outcome: 'handled', reason: 'gone' }, ctx);
    expect(later.ok).toBe(true);
    expect(later.result).toBe('finish recorded: handled — gone');
  });
});

describe('Part-6 ergonomics: nothing crashes, failures become messages', () => {
  it('safeRun converts a throwing tool into an error message', async () => {
    const boom: ToolSpec = {
      name: 'boom',
      description: 'test tool that throws',
      argsSchema: '{}',
      run(): { ok: boolean; result: unknown } {
        throw new Error('kaboom');
      },
    };
    const out = await safeRun(boom, {}, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe('Error: tool "boom" failed unexpectedly — kaboom.');
  });

  it('safeRun converts an async rejection into an error message', async () => {
    const boom: ToolSpec = {
      name: 'async-boom',
      description: 'test tool that rejects asynchronously',
      argsSchema: '{}',
      async run(): Promise<{ ok: boolean; result: unknown }> {
        await Promise.resolve();
        throw new Error('async kaboom');
      },
    };
    const out = await safeRun(boom, {}, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe('Error: tool "async-boom" failed unexpectedly — async kaboom.');
  });

  it('every tool survives a sweep of junk args without throwing', async () => {
    const doc = mount(BANNER);
    const junk: unknown[] = [
      undefined,
      null,
      'str',
      42,
      [],
      { index: -1 },
      { index: 999 },
      {},
      { checked: 'yes' },
    ];
    for (const tool of TOOLS) {
      for (const args of junk) {
        const ctx = makeCtx(doc);
        const out = await safeRun(tool, args, ctx);
        expect(out.result).toBeDefined();
        expect(out.result).not.toBeNull();
        expect(typeof out.ok).toBe('boolean');
      }
    }
  });
});
