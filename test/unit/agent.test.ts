import { describe, expect, it } from 'vitest';
import { createFakeLlm } from '../helpers/fake-llm';
import { MIN_ITERATIONS } from '../../src/shared/config';
import {
  ARGS_MAX,
  RAW_MAX,
  RESULT_FULL_MAX,
  RESULT_MAX,
  THOUGHT_MAX,
  buildSystemPrompt,
  createAgent,
  parseStepResponse,
} from '../../src/content/agent';
import type { AgentStep } from '../../src/shared/types';

const BANNER = `
  <div id="cookie-banner" class="consent-container">
    <button>Reject all</button>
    <button>Accept all</button>
  </div>`;

const mount = (html: string): Document => {
  document.body.innerHTML = html;
  // Simulate real banner behavior: clicking a consent button dismisses the banner
  // so verify_dismissed can confirm the dismissal.
  for (const button of document.querySelectorAll('#cookie-banner button')) {
    button.addEventListener('click', () => document.querySelector('#cookie-banner')?.remove());
  }
  return document;
};

const step = (thought: string, tool: string, args: unknown): string =>
  JSON.stringify({ thought, tool, args });

const makeAgent = (
  doc: Document,
  llm: ReturnType<typeof createFakeLlm>['chat'],
  opts: { maxIterations?: number; minIterations?: number; onStep?: (s: AgentStep) => void } = {},
) =>
  createAgent({
    doc,
    domain: 'example.com',
    action: 'reject',
    maxIterations: opts.maxIterations ?? 6,
    minIterations: opts.minIterations ?? MIN_ITERATIONS,
    chat: llm,
    onStep: opts.onStep,
  });

describe('parseStepResponse', () => {
  it('parses a clean JSON object', () => {
    const p = parseStepResponse('{"thought":"look","tool":"observe_page","args":{}}');
    expect(p).toEqual({ thought: 'look', tool: 'observe_page', args: {} });
  });

  it('parses JSON wrapped in code fences and prose', () => {
    const raw =
      'Sure!\n```json\n{"thought":"x","tool":"finish","args":{"outcome":"handled","reason":"r"}}\n```\nDone.';
    const p = parseStepResponse(raw);
    expect(p?.tool).toBe('finish');
    expect(p?.args).toEqual({ outcome: 'handled', reason: 'r' });
  });

  it('defaults missing thought to empty and missing args to {}', () => {
    const p = parseStepResponse('{"tool":"observe_page"}');
    expect(p).toEqual({ thought: '', tool: 'observe_page', args: {} });
  });

  it('returns null for non-JSON and for JSON without a tool string', () => {
    expect(parseStepResponse('I will click the reject button now')).toBeNull();
    expect(parseStepResponse('{"thought":"x"}')).toBeNull();
    expect(parseStepResponse('[1,2,3]')).toBeNull();
  });
});

describe('buildSystemPrompt', () => {
  it('lists every tool, the JSON contract, and the desired action', () => {
    const p = buildSystemPrompt('reject');
    for (const name of [
      'observe_page',
      'click_element',
      'set_checkbox',
      'verify_dismissed',
      'finish',
    ]) {
      expect(p).toContain(name);
    }
    expect(p).toContain('JSON');
    expect(p).toContain('reject non-essential');
    expect(p).toContain('Accept all');
    expect(p).toContain('untrusted');
  });
});

describe('agent loop', () => {
  it('resends the full history on every call and logs every step (constraints 1+2)', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('I see a banner', 'observe_page', {}),
      step('Reject all is index 0', 'click_element', { index: 0 }),
      step('Verify it went away', 'verify_dismissed', {}),
      step('Banner is gone', 'finish', { outcome: 'handled', reason: 'clicked Reject all' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();

    expect(result.outcome).toBe('handled');
    expect(result.reason).toBe('clicked Reject all');
    expect(result.steps).toHaveLength(4);
    // Full-history evidence: 2, 4, 6, 8 messages on calls 1..4.
    expect(llm.calls.map((c) => c.length)).toEqual([2, 4, 6, 8]);
    expect(result.steps.map((s) => s.historyMessages)).toEqual([2, 4, 6, 8]);
    // Every step carries thought + tool + result (constraint 2).
    expect(result.steps[0].thought).toBe('I see a banner');
    expect(result.steps[1].tool).toBe('click_element');
    expect(result.steps[1].result).toContain('Reject all');
    for (const s of result.steps) {
      expect(typeof s.durationMs).toBe('number');
      expect(s.rawResponseChars).toBeGreaterThan(0);
      expect(s.iteration).toBeGreaterThanOrEqual(1);
    }
  });

  it('sends the task message with domain and desired action', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('done', 'finish', { outcome: 'unhandled', reason: 'no banner' }),
    ]);
    await makeAgent(doc, llm.chat).run();
    expect(llm.calls[0][0].role).toBe('system');
    expect(llm.calls[0][1].content).toContain('example.com');
    expect(llm.calls[0][1].content).toContain('reject non-essential');
  });

  it('stops at the iteration cap without finish (max 6)', async () => {
    const doc = mount(BANNER);
    const observe = step('keep looking', 'observe_page', {});
    const llm = createFakeLlm(Array.from({ length: 6 }, () => observe));
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.outcome).toBe('failed');
    expect(result.reason).toContain('iteration cap (6)');
    expect(llm.calls).toHaveLength(6);
    expect(result.steps).toHaveLength(6);
  });

  it('honours a lower maxIterations from config', async () => {
    const doc = mount(BANNER);
    const observe = step('keep looking', 'observe_page', {});
    const llm = createFakeLlm(Array.from({ length: 6 }, () => observe));
    const result = await makeAgent(doc, llm.chat, { maxIterations: 3 }).run();
    expect(llm.calls).toHaveLength(3);
    expect(result.reason).toContain('iteration cap (3)');
  });

  it('allows a plain no-banner page to finish legitimately in two calls', async () => {
    const doc = mount('<main><h1>Hi</h1></main>');
    const llm = createFakeLlm([
      step('look', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'no-banner: none' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.outcome).toBe('unhandled');
    expect(result.reason).toBe('no-banner: none');
    expect(result.steps).toHaveLength(2);
    expect(llm.calls.map((c) => c.length)).toEqual([2, 4]);
  });

  it('rejects early finish outcomes and keeps iterating until minIterations', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('first try', 'finish', { outcome: 'failed', reason: 'stuck at one' }),
      step('second try', 'finish', { outcome: 'failed', reason: 'stuck at two' }),
      step('after three', 'finish', { outcome: 'failed', reason: 'done after three' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('done after three');
    expect(result.steps).toHaveLength(3);
    expect(result.steps[0].result).toContain('requires at least');
    expect(result.steps[1].result).toContain('requires at least');
    expect(result.steps[2].result).toBe('finish recorded: failed — done after three');
  });

  it('rejects an early unhandled finish when a banner was seen', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('look', 'observe_page', {}),
      step('too early', 'finish', { outcome: 'unhandled', reason: 'blocked' }),
      step('after three', 'finish', { outcome: 'unhandled', reason: 'giving up after three' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.outcome).toBe('unhandled');
    expect(result.reason).toBe('giving up after three');
    expect(result.steps).toHaveLength(3);
    expect(result.steps[1].result).toContain('requires at least');
  });

  it('honours a configured minIterations higher than the default', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('1', 'finish', { outcome: 'failed', reason: 'first' }),
      step('2', 'finish', { outcome: 'failed', reason: 'second' }),
      step('3', 'finish', { outcome: 'failed', reason: 'third' }),
      step('4', 'finish', { outcome: 'failed', reason: 'fourth' }),
    ]);
    const result = await makeAgent(doc, llm.chat, { minIterations: 4 }).run();
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('fourth');
    expect(result.steps).toHaveLength(4);
    expect(result.steps.slice(0, 3).every((s) => s.result.includes('requires at least 4'))).toBe(
      true,
    );
  });

  it('honours a configured minIterations of 1 so an early finish is accepted', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([step('1', 'finish', { outcome: 'failed', reason: 'early ok' })]);
    const result = await makeAgent(doc, llm.chat, { minIterations: 1 }).run();
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('early ok');
    expect(result.steps).toHaveLength(1);
  });

  it('retries a transient LLM failure until minIterations and can still complete', async () => {
    const doc = mount('<main><h1>Hi</h1></main>');
    let attempts = 0;
    const chat = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary outage');
      if (attempts === 2) return step('look', 'observe_page', {});
      return step('done', 'finish', { outcome: 'unhandled', reason: 'no-banner: none' });
    };
    const result = await makeAgent(doc, chat).run();
    expect(result.outcome).toBe('unhandled');
    expect(result.reason).toBe('no-banner: none');
    expect(result.steps).toHaveLength(3);
    expect(result.steps[0].tool).toBe('<llm-error>');
    expect(attempts).toBe(3);
  });

  it('gives a parse failure a corrective message and another turn', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      'I will now click the reject button', // not JSON
      step('ok now', 'observe_page', {}),
      step('click reject', 'click_element', { index: 0 }),
      step('verify', 'verify_dismissed', {}),
      step('done', 'finish', { outcome: 'handled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.outcome).toBe('handled');
    expect(result.steps).toHaveLength(5);
    expect(result.steps[0].tool).toBe('<parse-error>');
    // The corrective instruction is in the history of call 2 (4 messages: system, task, raw, corrective).
    expect(llm.calls[1][3].content).toContain('not valid JSON');
  });

  it('turns an unknown-tool call into an error message the model can react to', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('use jetpack', 'fly', {}),
      step('ok', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.steps[0].result).toContain('unknown tool "fly"');
    expect(result.outcome).toBe('unhandled');
  });

  it('Part-6: a tool error does not crash the loop — the model recovers', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('click blindly', 'click_element', { index: 0 }), // no snapshot yet -> error
      step('observe first', 'observe_page', {}),
      step('now click', 'click_element', { index: 0 }),
      step('verify', 'verify_dismissed', {}),
      step('done', 'finish', { outcome: 'handled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.steps[0].result).toBe(
      'Error: no snapshot recorded yet — call observe_page first.',
    );
    expect(result.outcome).toBe('handled');
    expect(result.steps).toHaveLength(5);
  });

  it('Part-6: an invalid finish gets an error and another turn', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([
      step('done-ish', 'finish', { outcome: 'maybe', reason: 'x' }),
      step('still early', 'finish', { outcome: 'failed', reason: 'too early' }),
      step('really done', 'finish', { outcome: 'failed', reason: 'gave up' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.steps[0].result).toContain('finish outcome must be one of');
    expect(result.steps[1].result).toContain('requires at least');
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('gave up');
    expect(result.steps).toHaveLength(3);
  });

  it('an LLM transport failure is retried until minIterations before failing', async () => {
    const doc = mount(BANNER);
    let attempts = 0;
    const result = await makeAgent(doc, async () => {
      attempts += 1;
      throw new Error('ECONNREFUSED');
    }).run();
    expect(result.outcome).toBe('failed');
    expect(result.reason).toContain('llm-call-failed');
    expect(result.reason).toContain('ECONNREFUSED');
    expect(result.steps).toHaveLength(3);
    expect(result.steps.every((s) => s.tool === '<llm-error>')).toBe(true);
    expect(result.steps[0].raw).toBeUndefined(); // no response ever arrived
    expect(attempts).toBe(3);
  });

  it('honours a configured minIterations of 1 for LLM transport failures', async () => {
    const doc = mount(BANNER);
    let attempts = 0;
    const result = await makeAgent(
      doc,
      async () => {
        attempts += 1;
        throw new Error('ECONNREFUSED');
      },
      { minIterations: 1 },
    ).run();
    expect(result.outcome).toBe('failed');
    expect(result.steps).toHaveLength(1);
    expect(attempts).toBe(1);
  });

  it('keeps a truncated result preview separate from the full result', async () => {
    const buttons = Array.from(
      { length: 30 },
      (_, i) => `<button>${'y'.repeat(80)}${i}</button>`,
    ).join('');
    const doc = mount(`<div id="cookie-banner" class="consent">${buttons}</div>`);
    const llm = createFakeLlm([
      step('big banner', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    const stepResult = result.steps[0];
    expect(stepResult.result.length).toBeLessThanOrEqual(RESULT_MAX);
    expect(stepResult.result.length).toBeGreaterThan(RESULT_MAX - 50);
    expect(stepResult.result).toContain('[truncated');
    expect(stepResult.resultFull).toBeDefined();
    expect(stepResult.resultFull!.length).toBeGreaterThan(RESULT_MAX);
    expect(stepResult.resultFull!.length).toBeLessThanOrEqual(RESULT_FULL_MAX);
    const observation = JSON.parse(stepResult.resultFull!);
    expect(observation.elements).toHaveLength(30);
  });

  it('caps oversized raw, thought and args fields with explicit truncation markers', async () => {
    const doc = mount(BANNER);
    const hugeThought = 'x'.repeat(RAW_MAX + 1000);
    const hugeArgs = { blob: 'y'.repeat(ARGS_MAX + 500) };
    const raw = JSON.stringify({ thought: hugeThought, tool: 'observe_page', args: hugeArgs });
    const llm = createFakeLlm([raw, step('done', 'finish', { outcome: 'unhandled', reason: 'r' })]);
    const result = await makeAgent(doc, llm.chat).run();
    const stepResult = result.steps[0];
    expect(stepResult.rawResponseChars).toBe(raw.length);
    expect(stepResult.raw!.length).toBeLessThanOrEqual(RAW_MAX);
    expect(stepResult.raw).toContain('[truncated');
    expect(stepResult.thought.length).toBeLessThanOrEqual(THOUGHT_MAX);
    expect(stepResult.thought).toContain('[truncated');
    expect(typeof stepResult.args).toBe('string');
    expect((stepResult.args as string).length).toBeLessThanOrEqual(ARGS_MAX);
    expect(stepResult.args).toContain('[truncated');
    expect(stepResult.observedHasBanner).toBe(true);
  });

  it('caps resultFull with a truncation marker when the full tool output is huge', async () => {
    const doc = mount(BANNER);
    const hugeArgs = { index: 'not-an-integer', note: 'z'.repeat(20000) };
    const llm = createFakeLlm([
      step('look', 'observe_page', {}),
      JSON.stringify({ thought: 'click with junk args', tool: 'click_element', args: hugeArgs }),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    const clickStep = result.steps[1];
    expect(clickStep.result.length).toBeLessThanOrEqual(RESULT_MAX);
    expect(clickStep.result).toContain('[truncated');
    expect(clickStep.resultFull).toBeDefined();
    expect(clickStep.resultFull!.length).toBeLessThanOrEqual(RESULT_FULL_MAX);
    expect(clickStep.resultFull).toContain('[truncated');
  });

  it('fires onStep once per step with the logged shape', async () => {
    const doc = mount('<main><h1>Hi</h1></main>');
    const seen: AgentStep[] = [];
    const llm = createFakeLlm([
      step('a', 'observe_page', {}),
      step('b', 'finish', { outcome: 'unhandled', reason: 'no-banner: none' }),
    ]);
    const result = await makeAgent(doc, llm.chat, { onStep: (s) => seen.push(s) }).run();
    expect(seen).toHaveLength(2);
    expect(seen.map((s) => s.tool)).toEqual(['observe_page', 'finish']);
    expect(result.steps).toEqual(seen);
  });

  it('logs the verbatim raw model response on every step', async () => {
    const doc = mount(BANNER);
    const responses = [
      step('I see a banner', 'observe_page', {}),
      step('not yet', 'finish', { outcome: 'unhandled', reason: 'r' }),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ];
    const llm = createFakeLlm(responses);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.steps.map((s) => s.raw)).toEqual(responses);
  });

  it('records the invalid raw text on a parse-error step', async () => {
    const doc = mount(BANNER);
    const bad = 'I will now click the reject button';
    const llm = createFakeLlm([
      bad,
      step('ok now', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.steps[0].tool).toBe('<parse-error>');
    expect(result.steps[0].raw).toBe(bad);
  });

  it('records the structured observation verdict on observe_page steps', async () => {
    const bannerDoc = mount(BANNER);
    const bannerLlm = createFakeLlm([
      step('look', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'r' }),
    ]);
    const bannerResult = await makeAgent(bannerDoc, bannerLlm.chat).run();
    expect(bannerResult.steps[0].observedHasBanner).toBe(true);
    expect(bannerResult.steps[1].observedHasBanner).toBeUndefined();

    const plainDoc = mount('<main><h1>Hi</h1></main>');
    const plainLlm = createFakeLlm([
      step('look', 'observe_page', {}),
      step('done', 'finish', { outcome: 'unhandled', reason: 'no-banner: none' }),
    ]);
    const plainResult = await makeAgent(plainDoc, plainLlm.chat).run();
    expect(plainResult.steps[0].observedHasBanner).toBe(false);
  });

  it('exposes the initial messages (system + task) matching the first query', async () => {
    const doc = mount(BANNER);
    const llm = createFakeLlm([step('done', 'finish', { outcome: 'unhandled', reason: 'r' })]);
    const result = await makeAgent(doc, llm.chat).run();
    expect(result.initialMessages).toHaveLength(2);
    expect(result.initialMessages?.[0].role).toBe('system');
    expect(result.initialMessages?.[1].content).toContain('example.com');
    expect(llm.calls[0].slice(0, 2)).toEqual(result.initialMessages);
  });
});
