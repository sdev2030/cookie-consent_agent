import { describe, expect, it } from 'vitest';
import { createChatClient } from '../../src/shared/llm-client';
import type { ChatMessage, LlmConfig } from '../../src/shared/types';

const config: LlmConfig = {
  baseUrl: 'http://localhost:18400/v1',
  model: 'qwen4-35b',
  maxIterations: 6,
  minIterations: 3,
};

const okResponse = (content: string): Response =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
  }) as unknown as Response;

const errResponse = (status: number, body = ''): Response =>
  ({
    ok: false,
    status,
    json: async () => ({}),
    text: async () => body,
  }) as unknown as Response;

const asFetch = (fn: (url: string | URL, init?: RequestInit) => Promise<Response>) =>
  fn as unknown as typeof fetch;

const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];

describe('createChatClient', () => {
  it('POSTs to {baseUrl}/chat/completions with the planned request shape', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
      capturedUrl = String(url);
      capturedInit = init;
      return okResponse('hello');
    };
    const content = await createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages);
    expect(content).toBe('hello');
    expect(capturedUrl).toBe('http://localhost:18400/v1/chat/completions');
    expect(capturedInit?.method).toBe('POST');
    expect(JSON.parse(String(capturedInit?.body))).toMatchObject({
      model: 'qwen4-35b',
      messages,
      temperature: 0,
      reasoning_effort: 'low',
    });
  });

  it('trims a trailing slash off baseUrl', async () => {
    let capturedUrl = '';
    const fetchFn = async (url: string | URL): Promise<Response> => {
      capturedUrl = String(url);
      return okResponse('x');
    };
    await createChatClient(
      { ...config, baseUrl: 'http://localhost:18400/v1/' },
      { fetchFn: asFetch(fetchFn) },
    )(messages);
    expect(capturedUrl).toBe('http://localhost:18400/v1/chat/completions');
  });

  it('omits reasoning_effort for non-Qwen models unless configured', async () => {
    let capturedInit: RequestInit | undefined;
    const fetchFn = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
      capturedInit = init;
      return okResponse('x');
    };
    await createChatClient(
      { ...config, model: 'llama3.1' },
      { fetchFn: asFetch(fetchFn) },
    )(messages);
    const body = JSON.parse(String(capturedInit?.body));
    expect(body.model).toBe('llama3.1');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('uses an explicitly configured reasoningEffort for any model', async () => {
    let capturedInit: RequestInit | undefined;
    const fetchFn = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
      capturedInit = init;
      return okResponse('x');
    };
    await createChatClient(
      { ...config, model: 'llama3.1', reasoningEffort: 'high' },
      { fetchFn: asFetch(fetchFn) },
    )(messages);
    const body = JSON.parse(String(capturedInit?.body));
    expect(body.reasoning_effort).toBe('high');
  });

  it('sends the Authorization header only when an apiKey is set', async () => {
    const headersOf = async (apiKey?: string): Promise<Record<string, string>> => {
      let headers: Record<string, string> = {};
      const fetchFn = async (_url: string | URL, init?: RequestInit): Promise<Response> => {
        headers = init?.headers as Record<string, string>;
        return okResponse('x');
      };
      await createChatClient({ ...config, apiKey }, { fetchFn: asFetch(fetchFn) })(messages);
      return headers;
    };
    expect((await headersOf('secret')).Authorization).toBe('Bearer secret');
    const noKey = await headersOf();
    expect(noKey.Authorization).toBeUndefined();
    expect(noKey['Content-Type']).toBe('application/json');
  });

  it('retries once on 5xx and then succeeds', async () => {
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return calls === 1 ? errResponse(503) : okResponse('recovered');
    };
    const content = await createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages);
    expect(content).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('gives up after two failed attempts', async () => {
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return errResponse(500);
    };
    await expect(createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages)).rejects.toThrow(
      /after retries.*HTTP 500/,
    );
    expect(calls).toBe(2);
  });

  it('does not retry 4xx — the error surfaces immediately', async () => {
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return errResponse(401, 'invalid api key');
    };
    await expect(createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages)).rejects.toThrow(
      /HTTP 401.*invalid api key/,
    );
    expect(calls).toBe(1);
  });

  it('retries a malformed 200 body once and reports a bounded body excerpt', async () => {
    let calls = 0;
    const body = JSON.stringify({ data: 'not chat completions' });
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(body),
        text: async () => body,
      } as unknown as Response;
    };
    await expect(createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages)).rejects.toThrow(
      /unusable.*missing choices\[0\]\.message\.content.*not chat completions/i,
    );
    expect(calls).toBe(2);
  });

  it('retries a non-JSON 200 body once and reports the body excerpt', async () => {
    let calls = 0;
    const body = '<html>bad gateway page</html>';
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
        text: async () => body,
      } as unknown as Response;
    };
    await expect(createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages)).rejects.toThrow(
      /unusable.*body was not JSON.*bad gateway page/i,
    );
    expect(calls).toBe(2);
  });

  it('retries network errors (timeouts) once', async () => {
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      throw new Error('The operation was aborted');
    };
    await expect(createChatClient(config, { fetchFn: asFetch(fetchFn) })(messages)).rejects.toThrow(
      /aborted/,
    );
    expect(calls).toBe(2);
  });
});
