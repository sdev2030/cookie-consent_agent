import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (
  msg: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean | void;

interface ChromeStub {
  runtime: {
    sendMessage: ReturnType<typeof vi.fn>;
    onMessage: { addListener: (fn: Listener) => void };
  };
  storage: {
    local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
}

interface Hooks {
  settingsGate?: Promise<void>;
  chatImpl?: () => Promise<{ ok: boolean; content?: string; error?: string }>;
}

let hooks: Hooks;
let store: Record<string, unknown>;
let listeners: Listener[];
let chromeStub: ChromeStub;
let mainModule: typeof import('../../src/content/main');

const flushMicrotasks = async (rounds = 30): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  hooks = {};
  store = {};
  listeners = [];

  const local = {
    async get(keys: string | string[]): Promise<Record<string, unknown>> {
      const list = Array.isArray(keys) ? keys : [keys];
      if (list.includes('settings') && hooks.settingsGate) await hooks.settingsGate;
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
      }
      return out;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      Object.assign(store, items);
    },
    async remove(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
  };

  chromeStub = {
    runtime: {
      sendMessage: vi.fn(async () => {
        if (hooks.chatImpl) return hooks.chatImpl();
        return {
          ok: true,
          content: '{"thought":"done","tool":"finish","args":{"outcome":"unhandled","reason":"r"}}',
        };
      }),
      onMessage: {
        addListener: (fn: Listener) => {
          listeners.push(fn);
        },
      },
    },
    storage: { local },
  };
  vi.stubGlobal('chrome', chromeStub);
  mainModule = await import('../../src/content/main');
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('content-script bootstrap', () => {
  it('acknowledges a manual run as soon as it starts, before the agent finishes', async () => {
    const pendingChat = new Promise<{ ok: boolean; content?: string }>((resolve) => {
      void resolve; // intentionally left pending while the run is in flight
    });
    chromeStub.runtime.sendMessage.mockImplementation(() => pendingChat);

    const listener = listeners[0];
    const sendResponse = vi.fn();
    const handled = listener({ type: 'agent:run' }, {}, sendResponse);
    expect(handled).toBe(true);

    await flushMicrotasks();

    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: true, started: true }));
    expect(chromeStub.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('reports a disabled extension instead of pretending the run started', async () => {
    store.settings = {
      enabled: false,
      defaultAction: 'reject',
      llm: { baseUrl: 'http://localhost:18400/v1', model: 'qwen4-35b', maxIterations: 6 },
    };
    const listener = listeners[0];
    const sendResponse = vi.fn();
    listener({ type: 'agent:run' }, {}, sendResponse);

    await flushMicrotasks();

    expect(sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, started: false, reason: 'disabled' }),
    );
  });

  it('only starts one run when two triggers race during settings load', async () => {
    let releaseSettings!: () => void;
    hooks.settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    hooks.chatImpl = () => new Promise(() => {}); // keep the agent run in flight

    const auto = mainModule.runAgent('auto');
    const manual = mainModule.runAgent('manual');
    releaseSettings();

    const [autoResult, manualResult] = await Promise.all([auto, manual]);
    const started = [autoResult, manualResult].filter((r) => r?.started === true);
    expect(started).toHaveLength(1);
    expect(manualResult.started).toBe(false);

    await flushMicrotasks();
    const runs = store.agentRuns as Array<{ runId: string }>;
    expect(runs).toHaveLength(1);
  });

  it('cancels the pending auto-run timer when a manual run starts', async () => {
    chromeStub.runtime.sendMessage.mockImplementation(() => new Promise(() => {}));
    expect(vi.getTimerCount()).toBe(1); // the auto-run timer scheduled at import

    const listener = listeners[0];
    listener({ type: 'agent:run' }, {}, vi.fn());

    await flushMicrotasks();
    expect(vi.getTimerCount()).toBe(0);
  });
});
