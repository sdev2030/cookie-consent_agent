// chrome.storage.local wrapper. Context-agnostic: usable from content scripts,
// popup, and service worker. The backend is injected for testability.

import { sanitizeSettings } from './config';
import type { RunLog, Settings, SettingsPatch } from './types';

export interface StorageLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** How many agent runs to keep (plan §6). */
export const RUN_LIMIT = 25;

const KEY_SETTINGS = 'settings';
const KEY_RUNS = 'agentRuns';

export function createStorage(api: StorageLike) {
  // Serialize all mutations through one queue so concurrent read-modify-write
  // operations (step updates, settings patches, cross-tab appends) cannot lose
  // each other's updates.
  let writeQueue: Promise<void> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const result = writeQueue.then(task);
    writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const getSettings = async (): Promise<Settings> => {
    const res = await api.get(KEY_SETTINGS);
    return sanitizeSettings((res[KEY_SETTINGS] as Partial<Settings> | undefined) ?? {});
  };

  const saveSettings = (patch: SettingsPatch): Promise<Settings> =>
    serialize(async () => {
      const current = await getSettings();
      const next = sanitizeSettings({
        ...current,
        ...patch,
        llm: { ...current.llm, ...(patch.llm ?? {}) },
      });
      await api.set({ [KEY_SETTINGS]: next });
      return next;
    });

  const ensureDefaults = (): Promise<void> =>
    serialize(async () => {
      const res = await api.get(KEY_SETTINGS);
      if (!res[KEY_SETTINGS]) await api.set({ [KEY_SETTINGS]: sanitizeSettings({}) });
    });

  const getRuns = async (limit = RUN_LIMIT): Promise<RunLog[]> => {
    const res = await api.get(KEY_RUNS);
    const runs = (res[KEY_RUNS] ?? []) as RunLog[];
    return runs.slice(0, limit);
  };

  /** Prepend a run, replacing any stored run with the same runId (live status updates). */
  const appendRun = (run: RunLog): Promise<void> =>
    serialize(async () => {
      const runs = await getRuns(RUN_LIMIT);
      const next = [run, ...runs.filter((r) => r.runId !== run.runId)].slice(0, RUN_LIMIT);
      await api.set({ [KEY_RUNS]: next });
    });

  const clearRuns = (): Promise<void> =>
    serialize(async () => {
      await api.remove(KEY_RUNS);
    });

  return { getSettings, saveSettings, ensureDefaults, getRuns, appendRun, clearRuns };
}
