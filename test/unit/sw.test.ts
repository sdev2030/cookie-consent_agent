import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ITERATIONS, MIN_ITERATIONS } from '../../src/shared/config';

type Listener = (
  msg: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean | void;

const validConfig = {
  baseUrl: 'http://localhost:18400/v1',
  model: 'qwen4-35b',
  maxIterations: 6,
  minIterations: MIN_ITERATIONS,
};
const validMessages = [
  { role: 'system', content: 'system prompt' },
  { role: 'user', content: 'handle the banner' },
];

const flushMicrotasks = async (rounds = 20): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

let sw: typeof import('../../src/background/sw');
let listeners: Listener[] = [];

beforeEach(async () => {
  vi.resetModules();
  listeners = [];
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: {
        addListener: (fn: Listener) => listeners.push(fn),
      },
    },
  });
  sw = await import('../../src/background/sw');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('validateChatRequest', () => {
  it('accepts a valid request, trims config fields, and preserves optional values', () => {
    const { config, messages } = sw.validateChatRequest({
      type: 'llm:chat',
      config: {
        baseUrl: ' http://localhost:18400/v1 ',
        model: ' qwen4-35b ',
        maxIterations: 99,
        minIterations: 99,
        apiKey: ' secret ',
        reasoningEffort: ' high ',
      },
      messages: validMessages,
    });
    expect(config).toEqual({
      baseUrl: 'http://localhost:18400/v1',
      model: 'qwen4-35b',
      maxIterations: MAX_ITERATIONS,
      minIterations: MAX_ITERATIONS,
      apiKey: 'secret',
      reasoningEffort: 'high',
    });
    expect(messages).toEqual(validMessages);
  });

  it('defaults maxIterations/minIterations when omitted and omits blank optional fields', () => {
    const { config } = sw.validateChatRequest({
      type: 'llm:chat',
      config: { baseUrl: 'http://localhost:18400/v1', model: 'qwen4-35b', apiKey: '  ' },
      messages: validMessages,
    });
    expect(config.maxIterations).toBe(MAX_ITERATIONS);
    expect(config.minIterations).toBe(MIN_ITERATIONS);
    expect(config.apiKey).toBeUndefined();
    expect(config.reasoningEffort).toBeUndefined();
  });

  it('clamps minIterations to maxIterations', () => {
    const { config } = sw.validateChatRequest({
      type: 'llm:chat',
      config: {
        baseUrl: 'http://localhost:18400/v1',
        model: 'qwen4-35b',
        maxIterations: 4,
        minIterations: 5,
      },
      messages: validMessages,
    });
    expect(config.maxIterations).toBe(4);
    expect(config.minIterations).toBe(4);
  });

  it('rejects malformed request envelopes', () => {
    expect(() => sw.validateChatRequest(null)).toThrow(/expected \{type:"llm:chat"/);
    expect(() =>
      sw.validateChatRequest({ type: 'other', config: validConfig, messages: validMessages }),
    ).toThrow(/expected \{type:"llm:chat"/);
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: null, messages: validMessages }),
    ).toThrow(/invalid llm config/);
  });

  it('rejects missing or blank baseUrl/model and invalid optional config fields', () => {
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: { model: 'm' }, messages: validMessages }),
    ).toThrow(/baseUrl/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { baseUrl: '   ', model: 'm' },
        messages: validMessages,
      }),
    ).toThrow(/baseUrl/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { baseUrl: 'http://x', model: '  ' },
        messages: validMessages,
      }),
    ).toThrow(/model/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { ...validConfig, maxIterations: 'six' },
        messages: validMessages,
      }),
    ).toThrow(/maxIterations/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { ...validConfig, minIterations: 'three' },
        messages: validMessages,
      }),
    ).toThrow(/minIterations/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { ...validConfig, apiKey: 123 },
        messages: validMessages,
      }),
    ).toThrow(/apiKey/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: { ...validConfig, reasoningEffort: false },
        messages: validMessages,
      }),
    ).toThrow(/reasoningEffort/);
  });

  it('rejects malformed message arrays and entries', () => {
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: validConfig, messages: 'hi' }),
    ).toThrow(/messages/);
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: validConfig, messages: [] }),
    ).toThrow(/non-empty/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: validConfig,
        messages: [{ role: 'tool', content: 'x' }],
      }),
    ).toThrow(/invalid role/);
    expect(() =>
      sw.validateChatRequest({
        type: 'llm:chat',
        config: validConfig,
        messages: [{ role: 'user', content: 42 }],
      }),
    ).toThrow(/content/);
  });

  it('bounds the history size by message count and by total characters', () => {
    const tooMany = Array.from({ length: sw.MAX_HISTORY_MESSAGES + 1 }, () => ({
      role: 'user',
      content: 'x',
    }));
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: validConfig, messages: tooMany }),
    ).toThrow(/exceeds/);

    const tooLong = [{ role: 'user', content: 'x'.repeat(sw.MAX_HISTORY_CHARS + 1) }];
    expect(() =>
      sw.validateChatRequest({ type: 'llm:chat', config: validConfig, messages: tooLong }),
    ).toThrow(/exceeds/);
  });
});

describe('service worker llm:chat listener', () => {
  it('returns ok:false with a validation error for malformed chat requests', async () => {
    const listener = listeners[0];
    const sendResponse = vi.fn();
    const handled = listener(
      {
        type: 'llm:chat',
        config: { baseUrl: '', model: 'qwen4-35b' },
        messages: validMessages,
      },
      {},
      sendResponse,
    );
    expect(handled).toBe(true);
    await flushMicrotasks();
    expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
    const response = sendResponse.mock.calls[0][0] as { ok: boolean; error: string };
    expect(response.error).toMatch(/baseUrl/);
  });

  it('fetches chat completions and returns ok:true with the assistant content', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'assistant reply' } }] }),
    }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const listener = listeners[0];
    const sendResponse = vi.fn();
    const handled = listener(
      { type: 'llm:chat', config: validConfig, messages: validMessages },
      {},
      sendResponse,
    );
    expect(handled).toBe(true);
    await flushMicrotasks(30);

    expect(sendResponse).toHaveBeenCalledWith({ ok: true, content: 'assistant reply' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
