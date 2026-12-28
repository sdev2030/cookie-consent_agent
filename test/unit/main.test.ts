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

  it('uses the LLM config captured at run start even if settings change mid-run', async () => {
    const sentConfigs: unknown[] = [];
    let callCount = 0;
    chromeStub.runtime.sendMessage.mockImplementation(async (msg: unknown) => {
      const m = msg as { config: unknown };
      sentConfigs.push(m.config);
      callCount += 1;
      if (callCount === 1) {
        store.settings = {
          enabled: true,
          defaultAction: 'reject',
          llm: { baseUrl: 'http://changed/v1', model: 'changed-model', maxIterations: 6 },
        };
        return {
          ok: true,
          content: JSON.stringify({ thought: 'look', tool: 'observe_page', args: {} }),
        };
      }
      return {
        ok: true,
        content: JSON.stringify({
          thought: 'done',
          tool: 'finish',
          args: { outcome: 'unhandled', reason: 'no-banner: none' },
        }),
      };
    });

    const listener = listeners[0];
    const sendResponse = vi.fn();
    listener({ type: 'agent:run' }, {}, sendResponse);

    await flushMicrotasks(120);

    expect(sentConfigs).toHaveLength(2);
    expect(sentConfigs[0]).toEqual(
      expect.objectContaining({
        baseUrl: 'http://10.0.0.245:18400/v1',
        model: 'qwen4-35b',
      }),
    );
    expect(sentConfigs[1]).toEqual(sentConfigs[0]);
    const runs = store.agentRuns as Array<{ outcome: string }>;
    expect(runs[0].outcome).toBe('unhandled');
  });

  it('skips retry LLM round trips on plain pages with no consent hints', async () => {
    document.body.innerHTML = '<main><h1>Plain page</h1></main>';
    let calls = 0;
    chromeStub.runtime.sendMessage.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          content: JSON.stringify({
            thought: 'look',
            tool: 'observe_page',
            args: {},
          }),
        };
      }
      return {
        ok: true,
        content: JSON.stringify({
          thought: 'done',
          tool: 'finish',
          args: { outcome: 'unhandled', reason: 'no-banner: none' },
        }),
      };
    });

    const listener = listeners[0];
    listener({ type: 'agent:run' }, {}, vi.fn());

    await flushMicrotasks(120);
    expect(chromeStub.runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1); // first retry hint check scheduled (+4s)

    vi.advanceTimersByTime(4000);
    expect(vi.getTimerCount()).toBe(1); // second hint check scheduled (+9s)

    vi.advanceTimersByTime(9000);
    expect(vi.getTimerCount()).toBe(0);
    expect(chromeStub.runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect((store.agentRuns as unknown[]).length).toBe(1);
  });

  it('runs a retry LLM trip when consent hints exist at the retry check', async () => {
    document.body.innerHTML =
      '<div id="cookie-banner" style="display:none"><button>Reject all</button></div>';
    let calls = 0;
    chromeStub.runtime.sendMessage.mockImplementation(async () => {
      calls += 1;
      if (calls % 2 === 1) {
        return {
          ok: true,
          content: JSON.stringify({
            thought: 'look',
            tool: 'observe_page',
            args: {},
          }),
        };
      }
      return {
        ok: true,
        content: JSON.stringify({
          thought: 'done',
          tool: 'finish',
          args: { outcome: 'unhandled', reason: 'no-banner: none' },
        }),
      };
    });

    const listener = listeners[0];
    listener({ type: 'agent:run' }, {}, vi.fn());
    await flushMicrotasks(120);

    vi.advanceTimersByTime(4000);
    await flushMicrotasks(160);

    expect(chromeStub.runtime.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(3);
    const runs = store.agentRuns as Array<{ trigger?: string }>;
    expect(runs.some((r) => r.trigger === 'retry')).toBe(true);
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
