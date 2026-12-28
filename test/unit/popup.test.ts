import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const POPUP_HTML = `
  <input type="checkbox" id="enabled" />
  <select id="action">
    <option value="reject">Reject</option>
    <option value="accept-necessary">Necessary</option>
    <option value="accept-all">All</option>
    <option value="none">None</option>
  </select>
  <input type="text" id="baseUrl" />
  <input type="password" id="apiKey" />
  <input type="text" id="model" />
  <input type="text" id="reasoningEffort" />
  <button id="save">Save settings</button>
  <button id="run-now">Run on this page</button>
  <button id="refresh-runs">Refresh</button>
  <div id="runs">No runs yet.</div>
  <button id="export">Export runs (JSON)</button>
  <button id="clear">Clear log</button>
`;

interface Hooks {
  setImpl?: (items: Record<string, unknown>) => Promise<void>;
}

interface ChromeStub {
  storage: {
    local: {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
  tabs: {
    query: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
  };
}

let hooks: Hooks;
let store: Record<string, unknown>;
let chromeStub: ChromeStub;
let createObjectURLMock: ReturnType<typeof vi.fn>;
let revokeObjectURLMock: ReturnType<typeof vi.fn>;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const flushMicrotasks = async (rounds = 40): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  hooks = {};
  store = {};
  document.body.innerHTML = POPUP_HTML;

  createObjectURLMock = vi.fn(() => 'blob:test');
  revokeObjectURLMock = vi.fn();
  URL.createObjectURL = createObjectURLMock as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURLMock as unknown as typeof URL.revokeObjectURL;

  const local = {
    async get(keys: string | string[]): Promise<Record<string, unknown>> {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
      }
      return out;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      if (hooks.setImpl) await hooks.setImpl(items);
      else Object.assign(store, items);
    },
    async remove(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
  };

  chromeStub = {
    storage: { local },
    tabs: {
      query: vi.fn(async () => [{ id: 1 }]),
      sendMessage: vi.fn(async () => ({ ok: true, started: true })),
    },
  };
  vi.stubGlobal('chrome', chromeStub);
  await import('../../src/popup/popup');
  await flushMicrotasks();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.resetModules();
});

describe('popup settings save', () => {
  it('shows Saved and resets the button label after a successful save', async () => {
    const save = document.getElementById('save') as HTMLButtonElement;
    save.click();
    await flushMicrotasks();

    expect(save.textContent).toBe('Saved');
    vi.advanceTimersByTime(1200);
    expect(save.textContent).toBe('Save settings');
  });

  it('surfaces a save failure instead of leaving an unhandled rejection', async () => {
    hooks.setImpl = async () => {
      throw new Error('storage quota exceeded');
    };
    const save = document.getElementById('save') as HTMLButtonElement;
    save.click();
    await flushMicrotasks();

    expect(save.textContent).toContain('Save failed: storage quota exceeded');
    vi.advanceTimersByTime(2500);
    expect(save.textContent).toBe('Save settings');
  });
});

describe('popup run-on-page status', () => {
  it('reports disabled state returned by the content script', async () => {
    chromeStub.tabs.sendMessage.mockResolvedValue({
      ok: false,
      started: false,
      reason: 'disabled',
    });
    const runNow = document.getElementById('run-now') as HTMLButtonElement;
    runNow.click();
    await flushMicrotasks();

    expect(runNow.textContent).toBe('Not started: disabled');
  });

  it('shows running status and refreshes the run list when a run starts', async () => {
    store.agentRuns = [
      {
        runId: 'r1',
        domain: 'example.com',
        action: 'reject',
        trigger: 'manual',
        startedAt: 1,
        outcome: 'running',
        steps: [],
      },
    ];
    const runNow = document.getElementById('run-now') as HTMLButtonElement;
    runNow.click();
    await flushMicrotasks(60);

    expect(runNow.textContent).toBe('Running… see Agent runs');
    const runs = document.getElementById('runs') as HTMLDivElement;
    expect(runs.textContent).toContain('example.com [manual] — running');
  });
});

describe('popup export', () => {
  it('downloads a timestamped JSON filename', async () => {
    store.agentRuns = [
      {
        runId: 'r1',
        domain: 'example.com',
        action: 'reject',
        trigger: 'auto',
        startedAt: 1,
        outcome: 'handled',
        steps: [],
      },
    ];
    const clickedAnchors: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedAnchors.push(this);
    });

    const exportButton = document.getElementById('export') as HTMLButtonElement;
    exportButton.click();
    await flushMicrotasks();

    expect(clickedAnchors).toHaveLength(1);
    expect(clickedAnchors[0].download).toMatch(
      /^agent-runs-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
    expect(createObjectURLMock).toHaveBeenCalledOnce();
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:test');
  });
});
