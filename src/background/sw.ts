// MV3 service worker: stateless LLM proxy (plan §2).
//
// The content script's agent loop sends {type:'llm:chat', config, messages};
// this validates the request, fetches the configured OpenAI-compatible endpoint,
// and returns the assistant text. Doing the fetch here (not in the content
// script) sidesteps page CORS, and because no loop state lives in the worker,
// its 30s idle lifetime is a non-issue — each message event wakes it.

import { MAX_ITERATIONS, MIN_ITERATIONS } from '../shared/config';
import { createChatClient } from '../shared/llm-client';
import type { ChatMessage, LlmConfig } from '../shared/types';

export const MAX_HISTORY_MESSAGES = 64;
export const MAX_HISTORY_CHARS = 200_000;
const ROLES = new Set<ChatMessage['role']>(['system', 'user', 'assistant']);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validate an llm:chat message; throws an actionable Error on malformed input. */
export function validateChatRequest(raw: unknown): { config: LlmConfig; messages: ChatMessage[] } {
  if (!isRecord(raw) || raw.type !== 'llm:chat') {
    throw new Error('Error: invalid request — expected {type:"llm:chat", config, messages}.');
  }

  const configRaw = raw.config;
  if (!isRecord(configRaw)) {
    throw new Error('Error: invalid llm config — expected an object.');
  }

  const baseUrl = typeof configRaw.baseUrl === 'string' ? configRaw.baseUrl.trim() : '';
  if (!baseUrl) {
    throw new Error('Error: invalid llm config — baseUrl must be a non-empty string.');
  }
  const model = typeof configRaw.model === 'string' ? configRaw.model.trim() : '';
  if (!model) {
    throw new Error('Error: invalid llm config — model must be a non-empty string.');
  }

  let maxIterations = MAX_ITERATIONS;
  if (configRaw.maxIterations !== undefined) {
    if (typeof configRaw.maxIterations !== 'number' || !Number.isFinite(configRaw.maxIterations)) {
      throw new Error('Error: invalid llm config — maxIterations must be a finite number.');
    }
    maxIterations = Math.min(MAX_ITERATIONS, Math.max(1, Math.trunc(configRaw.maxIterations)));
  }

  let minIterations = MIN_ITERATIONS;
  if (configRaw.minIterations !== undefined) {
    if (typeof configRaw.minIterations !== 'number' || !Number.isFinite(configRaw.minIterations)) {
      throw new Error('Error: invalid llm config — minIterations must be a finite number.');
    }
    minIterations = Math.min(MAX_ITERATIONS, Math.max(1, Math.trunc(configRaw.minIterations)));
  }
  minIterations = Math.min(minIterations, maxIterations);

  if (configRaw.apiKey !== undefined && typeof configRaw.apiKey !== 'string') {
    throw new Error('Error: invalid llm config — apiKey must be a string when provided.');
  }
  if (configRaw.reasoningEffort !== undefined && typeof configRaw.reasoningEffort !== 'string') {
    throw new Error('Error: invalid llm config — reasoningEffort must be a string when provided.');
  }
  const apiKey = typeof configRaw.apiKey === 'string' ? configRaw.apiKey.trim() : '';
  const reasoningEffort =
    typeof configRaw.reasoningEffort === 'string' ? configRaw.reasoningEffort.trim() : '';

  const config: LlmConfig = {
    baseUrl,
    model,
    maxIterations,
    minIterations,
    ...(apiKey ? { apiKey } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    throw new Error('Error: invalid messages — expected a non-empty array.');
  }
  if (raw.messages.length > MAX_HISTORY_MESSAGES) {
    throw new Error(
      `Error: history too large — ${raw.messages.length} messages exceeds ${MAX_HISTORY_MESSAGES}.`,
    );
  }

  let totalChars = 0;
  const messages: ChatMessage[] = raw.messages.map((m, i) => {
    if (!isRecord(m)) {
      throw new Error(`Error: messages[${i}] must be an object with role and content.`);
    }
    if (typeof m.role !== 'string' || !ROLES.has(m.role as ChatMessage['role'])) {
      throw new Error(
        `Error: messages[${i}] has invalid role ${JSON.stringify(m.role)} — expected system, user, or assistant.`,
      );
    }
    if (typeof m.content !== 'string') {
      throw new Error(`Error: messages[${i}] content must be a string.`);
    }
    totalChars += m.content.length;
    return { role: m.role as ChatMessage['role'], content: m.content };
  });
  if (totalChars > MAX_HISTORY_CHARS) {
    throw new Error(`Error: history too large — ${totalChars} chars exceeds ${MAX_HISTORY_CHARS}.`);
  }

  return { config, messages };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!isRecord(msg) || msg.type !== 'llm:chat') return false;
  void (async () => {
    try {
      const { config, messages } = validateChatRequest(msg);
      const chat = createChatClient(config);
      const content = await chat(messages);
      sendResponse({ ok: true, content });
    } catch (e) {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  })();
  return true; // keep the message channel open for the async response
});
