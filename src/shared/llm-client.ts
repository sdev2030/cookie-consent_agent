// One OpenAI-compatible chat-completions client for every backend (plan §5):
// local vLLM/Ollama/LM Studio or any cloud API. Pure and fetch-injectable so
// tests never touch the network; the service worker wires the real fetch.

import type { ChatMessage, LlmConfig } from './types';

export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 2; // one retry, on 5xx/timeout only (plan §5)

export interface LlmClientDeps {
  fetchFn?: typeof fetch;
}

export function createChatClient(config: LlmConfig, deps: LlmClientDeps = {}) {
  const doFetch = deps.fetchFn ?? fetch;
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  return async function chat(messages: ChatMessage[]): Promise<string> {
    // Qwen4's chat template defaults to 'high' thinking; 'low' keeps strict-JSON
    // ReAct responses fast. The protocol's `thought` field is the reasoning of
    // record regardless (plan §5). reasoning_effort is vendor-specific, so send
    // it only for Qwen models (when not overridden) or when explicitly configured.
    const effort = config.reasoningEffort ?? (/qwen/i.test(config.model) ? 'low' : undefined);
    const payload = JSON.stringify({
      model: config.model,
      messages,
      temperature: 0,
      ...(effort ? { reasoning_effort: effort } : {}),
    });

    let lastError = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers,
          body: payload,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        continue; // network error / timeout — retry
      }

      if (res.status >= 500) {
        lastError = `HTTP ${res.status}`;
        continue; // server error — retry once
      }
      if (res.status >= 400) {
        const text = await res.text().catch(() => '');
        throw new Error(`Error: LLM endpoint returned HTTP ${res.status} — ${text.slice(0, 200)}`);
      }

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new Error('Error: LLM response unusable — body was not JSON.');
      }
      const rec = json as { choices?: { message?: { content?: unknown } }[] } | null;
      const content = rec?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        throw new Error('Error: LLM response unusable — missing choices[0].message.content.');
      }
      return content;
    }

    throw new Error(`Error: LLM call failed after retries — ${lastError}`);
  };
}
