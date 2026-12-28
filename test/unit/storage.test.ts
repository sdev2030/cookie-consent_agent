import { beforeEach, describe, expect, it } from 'vitest';
import { createStorage, RUN_LIMIT, type StorageLike } from '../../src/shared/storage';
import { DEFAULT_SETTINGS } from '../../src/shared/config';
import type { RunLog } from '../../src/shared/types';

class FakeStorage implements StorageLike {
  map = new Map<string, unknown>();
  async get(keys: string | string[]): Promise<Record<string, unknown>> {
    const list = Array.isArray(keys) ? keys : [keys];
    const out: Record<string, unknown> = {};
    for (const k of list) if (this.map.has(k)) out[k] = this.map.get(k);
    return out;
  }
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) this.map.set(k, v);
  }
  async remove(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }
}

/** Slowed writes widen any read-modify-write race the storage wrapper allows. */
class SlowSetStorage extends FakeStorage {
  async set(items: Record<string, unknown>): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await super.set(items);
  }
}

const run = (id: string): RunLog => ({
  runId: id,
  domain: 'example.com',
  action: 'reject',
  startedAt: 1,
  outcome: 'handled',
  steps: [],
});

let store: FakeStorage;
let storage: ReturnType<typeof createStorage>;

beforeEach(() => {
  store = new FakeStorage();
  storage = createStorage(store);
});

describe('settings', () => {
  it('returns defaults when nothing is stored', async () => {
    expect(await storage.getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('persists a settings patch and reads it back merged', async () => {
    await storage.saveSettings({ enabled: false });
    const s = await storage.getSettings();
    expect(s.enabled).toBe(false);
    expect(s.defaultAction).toBe(DEFAULT_SETTINGS.defaultAction);
  });

  it('ensureDefaults seeds nothing when settings exist and seeds when empty', async () => {
    await storage.ensureDefaults();
    expect(store.map.has('settings')).toBe(true);
    await storage.saveSettings({ enabled: false });
    await storage.ensureDefaults();
    expect((await storage.getSettings()).enabled).toBe(false);
  });

  it('serializes concurrent saveSettings patches so neither update is lost', async () => {
    store = new SlowSetStorage();
    storage = createStorage(store);
    await Promise.all([
      storage.saveSettings({ enabled: false }),
      storage.saveSettings({ defaultAction: 'accept-all' }),
    ]);
    const s = await storage.getSettings();
    expect(s.enabled).toBe(false);
    expect(s.defaultAction).toBe('accept-all');
  });
});

describe('run log', () => {
  it('appendRun puts the newest run first', async () => {
    await storage.appendRun(run('a'));
    await storage.appendRun(run('b'));
    const runs = await storage.getRuns();
    expect(runs.map((r) => r.runId)).toEqual(['b', 'a']);
  });

  it('appendRun replaces an existing run with the same runId (live status updates)', async () => {
    await storage.appendRun({ ...run('a'), outcome: 'running' });
    await storage.appendRun({ ...run('a'), outcome: 'handled' });
    const runs = await storage.getRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].outcome).toBe('handled');
  });

  it('caps stored runs at RUN_LIMIT, dropping the oldest', async () => {
    for (let i = 0; i < RUN_LIMIT + 5; i++) await storage.appendRun(run(`r${i}`));
    const runs = await storage.getRuns();
    expect(runs).toHaveLength(RUN_LIMIT);
    expect(runs[0].runId).toBe(`r${RUN_LIMIT + 4}`);
    expect(runs[RUN_LIMIT - 1].runId).toBe('r5');
  });

  it('getRuns respects an explicit limit', async () => {
    await storage.appendRun(run('a'));
    await storage.appendRun(run('b'));
    expect(await storage.getRuns(1)).toHaveLength(1);
  });

  it('clearRuns empties the log', async () => {
    await storage.appendRun(run('a'));
    await storage.clearRuns();
    expect(await storage.getRuns()).toEqual([]);
  });

  it('serializes concurrent appendRun writes so no run is lost', async () => {
    store = new SlowSetStorage();
    storage = createStorage(store);
    await Promise.all([storage.appendRun(run('a')), storage.appendRun(run('b'))]);
    const runs = await storage.getRuns();
    expect(runs.map((r) => r.runId)).toEqual(['b', 'a']);
  });
});
