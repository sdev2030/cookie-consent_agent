// Scripted LLM stand-in for loop tests: returns queued responses and records
// the FULL message history of every call (the constraint-1 evidence).

import type { ChatMessage } from '../../src/shared/types';

export interface FakeLlm {
  chat: (messages: ChatMessage[]) => Promise<string>;
  /** One entry per call: a deep-ish copy of the history that was sent. */
  calls: ChatMessage[][];
}

export function createFakeLlm(responses: string[]): FakeLlm {
  const calls: ChatMessage[][] = [];
  let i = 0;
  return {
    calls,
    chat: async (messages: ChatMessage[]): Promise<string> => {
      calls.push(messages.map((m) => ({ ...m })));
      const r = responses[i];
      if (r === undefined) throw new Error(`fake-llm: no scripted response for call ${i + 1}`);
      i += 1;
      return r;
    },
  };
}
