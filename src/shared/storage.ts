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
  return {
    async getSettings(): Promise<Settings> {
      const res = await api.get(KEY_SETTINGS);
      return sanitizeSettings((res[KEY_SETTINGS] as Partial<Settings> | undefined) ?? {});
    },

    async saveSettings(patch: SettingsPatch): Promise<Settings> {
      const current = await this.getSettings();
      const next = sanitizeSettings({
        ...current,
        ...patch,
        llm: { ...current.llm, ...(patch.llm ?? {}) },
      });
      await api.set({ [KEY_SETTINGS]: next });
      return next;
    },

    async ensureDefaults(): Promise<void> {
      const res = await api.get(KEY_SETTINGS);
      if (!res[KEY_SETTINGS]) await api.set({ [KEY_SETTINGS]: sanitizeSettings({}) });
    },

    async getRuns(limit = RUN_LIMIT): Promise<RunLog[]> {
      const res = await api.get(KEY_RUNS);
      const runs = (res[KEY_RUNS] ?? []) as RunLog[];
      return runs.slice(0, limit);
    },

    /** Prepend a run, replacing any stored run with the same runId (live status updates). */
    async appendRun(run: RunLog): Promise<void> {
      const runs = await this.getRuns(RUN_LIMIT);
      const next = [run, ...runs.filter((r) => r.runId !== run.runId)].slice(0, RUN_LIMIT);
      await api.set({ [KEY_RUNS]: next });
    },

    async clearRuns(): Promise<void> {
      await api.remove(KEY_RUNS);
    },
  };
}
