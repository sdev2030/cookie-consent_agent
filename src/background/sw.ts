// MV3 service worker: stateless LLM proxy (plan §2).
//
// The content script's agent loop sends {type:'llm:chat', config, messages};
// this fetches the configured OpenAI-compatible endpoint and returns the
// assistant text. Doing the fetch here (not in the content script) sidesteps
// page CORS, and because no loop state lives in the worker, its 30s idle
// lifetime is a non-issue — each message event wakes it.

import { createChatClient } from '../shared/llm-client';
import type { ChatMessage, LlmConfig } from '../shared/types';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'llm:chat') return false;
  void (async () => {
    try {
      const chat = createChatClient(msg.config as LlmConfig);
      const content = await chat(msg.messages as ChatMessage[]);
      sendResponse({ ok: true, content });
    } catch (e) {
      sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  })();
  return true; // keep the message channel open for the async response
});
