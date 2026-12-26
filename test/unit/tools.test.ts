import { describe, expect, it } from 'vitest';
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

const makeCtx = (doc: Document, action: ConsentAction = 'reject'): ToolContext => ({
  doc,
  action,
  state: { observation: null, elements: [], containers: [] },
});

const run = (name: string, args: unknown, ctx: ToolContext) => safeRun(getTool(name)!, args, ctx);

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
  it('records the snapshot in state and returns the observation', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    const out = run('observe_page', {}, ctx);
    expect(out.ok).toBe(true);
    const obs = out.result as { hasBanner: boolean; elements: { text: string }[] };
    expect(obs.hasBanner).toBe(true);
    expect(obs.elements.map((e) => e.text)).toEqual(['Reject all', 'Accept all', 'Marketing']);
    expect(ctx.state.observation).not.toBeNull();
    expect(ctx.state.elements).toHaveLength(3);
    expect(ctx.state.elements[0]).toBe(doc.querySelectorAll('button')[0]);
  });

  it('tolerates junk args (it takes none)', () => {
    const doc = mount(BANNER);
    const out = run('observe_page', 'garbage', makeCtx(doc));
    expect(out.ok).toBe(true);
  });
});

describe('click_element', () => {
  it('clicks the indexed element and confirms with its text', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelectorAll('button')[0].addEventListener('click', () => {
      clicked = true;
    });
    const out = run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('Clicked element #0 "Reject all".');
    expect(clicked).toBe(true);
  });

  it('errors helpfully when no snapshot exists yet', () => {
    const out = run('click_element', { index: 0 }, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });

  it('errors on a non-integer index', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('click_element', { index: '0' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('click_element expects args {index: integer}');
  });

  it('errors on an out-of-range index with the snapshot size', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('click_element', { index: 12 }, ctx);
    expect(out.result).toBe(
      'Error: index 12 is out of range — the latest snapshot has 3 elements. Re-run observe_page.',
    );
  });

  it('errors when the element is a checkbox', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('click_element', { index: 2 }, ctx);
    expect(out.result).toBe('Error: element #2 is a checkbox — use set_checkbox instead.');
  });

  it('errors when the element vanished from the DOM after the snapshot', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    doc.querySelectorAll('button')[0].remove();
    const out = run('click_element', { index: 0 }, ctx);
    expect(out.result).toBe(
      'Error: element #0 is no longer visible (page changed since the snapshot) — re-run observe_page.',
    );
  });

  it('errors when the element was hidden after the snapshot', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    (doc.querySelectorAll('button')[0] as HTMLElement).style.display = 'none';
    const out = run('click_element', { index: 0 }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('no longer visible');
  });

  it('refuses Accept all when the desired action is reject', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'reject');
    run('observe_page', {}, ctx);
    const out = run('click_element', { index: 1 }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toBe(
      'Error: "Accept all" is not allowed when the desired action is reject — ' +
        'choose a minimal-consent element or call finish.',
    );
  });

  it('refuses Accept all when the desired action is accept-necessary', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'accept-necessary');
    run('observe_page', {}, ctx);
    const out = run('click_element', { index: 1 }, ctx);
    expect(out.result).toContain('when the desired action is accept-necessary');
  });

  it('allows Accept all when the desired action is accept-all', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc, 'accept-all');
    run('observe_page', {}, ctx);
    let clicked = false;
    doc.querySelectorAll('button')[1].addEventListener('click', () => {
      clicked = true;
    });
    const out = run('click_element', { index: 1 }, ctx);
    expect(out.ok).toBe(true);
    expect(clicked).toBe(true);
  });
});

describe('set_checkbox', () => {
  it('toggles the indexed checkbox and confirms', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('set_checkbox', { index: 2, checked: false }, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toBe('Set checkbox #2 "Marketing" to unchecked.');
    expect((doc.querySelector('input') as HTMLInputElement).checked).toBe(false);
  });

  it('requires a boolean checked', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('set_checkbox', { index: 2, checked: 'no' }, ctx);
    expect(out.ok).toBe(false);
    expect(out.result).toContain('set_checkbox expects args {index: integer, checked: boolean}');
  });

  it('errors when the element is not a checkbox', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('set_checkbox', { index: 0, checked: false }, ctx);
    expect(out.result).toBe(
      'Error: element #0 is not a checkbox — click_element cannot toggle it and neither can this tool.',
    );
  });

  it('errors when no snapshot exists yet', () => {
    const out = run('set_checkbox', { index: 0, checked: false }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });
});

describe('verify_dismissed', () => {
  it('reports the banner still visible', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    const out = run('verify_dismissed', {}, ctx);
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ dismissed: false, stillVisible: ['#cky-box'] });
  });

  it('reports dismissed once the container is removed', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    doc.querySelector('#cky-box')!.remove();
    const out = run('verify_dismissed', {}, ctx);
    expect(out.result).toEqual({ dismissed: true, stillVisible: [] });
  });

  it('reports dismissed once the container is hidden', () => {
    const doc = mount(BANNER);
    const ctx = makeCtx(doc);
    run('observe_page', {}, ctx);
    (doc.querySelector('#cky-box') as HTMLElement).style.display = 'none';
    const out = run('verify_dismissed', {}, ctx);
    expect((out.result as { dismissed: boolean }).dismissed).toBe(true);
  });

  it('errors when no snapshot exists yet', () => {
    const out = run('verify_dismissed', {}, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: no snapshot recorded yet — call observe_page first.');
  });
});

describe('finish', () => {
  it('accepts a valid outcome and reason', () => {
    const out = run(
      'finish',
      { outcome: 'handled', reason: 'clicked Reject all' },
      makeCtx(mount(BANNER)),
    );
    expect(out.ok).toBe(true);
    expect(out.result).toBe('finish recorded: handled — clicked Reject all');
  });

  it('rejects an unknown outcome', () => {
    const out = run('finish', { outcome: 'maybe', reason: 'x' }, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe(
      'Error: finish outcome must be one of handled, unhandled, failed — got "maybe".',
    );
  });

  it('rejects an empty reason', () => {
    const out = run('finish', { outcome: 'handled', reason: '' }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: reason must be a non-empty string explaining the outcome.');
  });

  it('rejects a non-string reason', () => {
    const out = run('finish', { outcome: 'handled', reason: 42 }, makeCtx(mount(BANNER)));
    expect(out.result).toBe('Error: reason must be a non-empty string explaining the outcome.');
  });

  it('rejects missing args without crashing', () => {
    const out = run('finish', null, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toContain('finish outcome must be one of');
  });
});

describe('Part-6 ergonomics: nothing crashes, failures become messages', () => {
  it('safeRun converts a throwing tool into an error message', () => {
    const boom: ToolSpec = {
      name: 'boom',
      description: 'test tool that throws',
      argsSchema: '{}',
      run(): { ok: boolean; result: unknown } {
        throw new Error('kaboom');
      },
    };
    const out = safeRun(boom, {}, makeCtx(mount(BANNER)));
    expect(out.ok).toBe(false);
    expect(out.result).toBe('Error: tool "boom" failed unexpectedly — kaboom.');
  });

  it('every tool survives a sweep of junk args without throwing', () => {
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
        safeRun(tool, args, ctx); // must not throw
        const out = safeRun(tool, args, ctx);
        expect(typeof out.result).toBeDefined();
        expect(typeof out.ok).toBe('boolean');
      }
    }
  });
});
