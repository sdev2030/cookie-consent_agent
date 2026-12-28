// Settings defaults + sanitization. The default backend is the local DGX Spark vLLM
// endpoint serving qwen4-35b; every field is editable for Ollama/LM Studio/cloud.

import type { ConsentAction, LlmConfig, Settings, SettingsPatch } from './types';

/** Hard cap on agent iterations (plan §3: max 6). */
export const MAX_ITERATIONS = 6;

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  defaultAction: 'reject',
  llm: {
    // The maintainer's DGX Spark vLLM server (binds 0.0.0.0:18400), reachable
    // from any machine on the local network. If the server's DHCP IP changes
    // or the extension is used off-network, edit Base URL in the popup — this
    // default is only a starting point.
    baseUrl: 'http://10.0.0.245:18400/v1',
    model: 'qwen4-35b',
    maxIterations: MAX_ITERATIONS,
  },
};

const clampIterations = (n: unknown): number => {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v)) return 1;
  return Math.min(MAX_ITERATIONS, Math.max(1, v));
};

const CONSENT_ACTIONS: readonly ConsentAction[] = [
  'reject',
  'accept-necessary',
  'accept-all',
  'none',
];

const isConsentAction = (v: unknown): v is ConsentAction =>
  typeof v === 'string' && CONSENT_ACTIONS.includes(v as ConsentAction);

const trimOr = (value: unknown, fallback: string): string => {
  const v = typeof value === 'string' ? value.trim() : '';
  return v || fallback;
};

const trimOrUndefined = (value: unknown): string | undefined => {
  const v = typeof value === 'string' ? value.trim() : '';
  return v || undefined;
};

/** Merge a (possibly partial, possibly junk) patch over the defaults; never throws. */
export function sanitizeSettings(patch: SettingsPatch = {}): Settings {
  const base = DEFAULT_SETTINGS;
  const llmPatch: Partial<LlmConfig> = patch.llm ?? {};
  const apiKey = trimOr(llmPatch.apiKey, '');
  return {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    defaultAction: isConsentAction(patch.defaultAction) ? patch.defaultAction : base.defaultAction,
    llm: {
      baseUrl: trimOr(llmPatch.baseUrl, base.llm.baseUrl),
      apiKey: apiKey || undefined,
      model: trimOr(llmPatch.model, base.llm.model),
      reasoningEffort: trimOrUndefined(llmPatch.reasoningEffort),
      maxIterations: clampIterations(llmPatch.maxIterations ?? base.llm.maxIterations),
    },
  };
}
