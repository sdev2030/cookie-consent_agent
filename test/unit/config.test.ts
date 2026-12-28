import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, MAX_ITERATIONS, sanitizeSettings } from '../../src/shared/config';

describe('sanitizeSettings', () => {
  it('returns the defaults when given nothing', () => {
    expect(sanitizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it('merges a partial patch over the defaults', () => {
    const s = sanitizeSettings({ enabled: false, defaultAction: 'accept-all' });
    expect(s.enabled).toBe(false);
    expect(s.defaultAction).toBe('accept-all');
    expect(s.llm).toEqual(DEFAULT_SETTINGS.llm);
  });

  it('clamps maxIterations above the cap', () => {
    const s = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, maxIterations: 99 } });
    expect(s.llm.maxIterations).toBe(MAX_ITERATIONS);
  });

  it('clamps maxIterations below 1 up to 1', () => {
    const s = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, maxIterations: 0 } });
    expect(s.llm.maxIterations).toBe(1);
  });

  it('falls back to the default model when the model is blank', () => {
    const s = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, model: '   ' } });
    expect(s.llm.model).toBe(DEFAULT_SETTINGS.llm.model);
  });

  it('falls back to the default baseUrl when the baseUrl is blank', () => {
    const s = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, baseUrl: '' } });
    expect(s.llm.baseUrl).toBe(DEFAULT_SETTINGS.llm.baseUrl);
  });

  it('trims whitespace off baseUrl and model', () => {
    const s = sanitizeSettings({
      llm: { ...DEFAULT_SETTINGS.llm, baseUrl: '  http://x:1/v1  ', model: ' m ' },
    });
    expect(s.llm.baseUrl).toBe('http://x:1/v1');
    expect(s.llm.model).toBe('m');
  });

  it('treats a blank apiKey as undefined', () => {
    const s = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, apiKey: '  ' } });
    expect(s.llm.apiKey).toBeUndefined();
  });

  it('preserves a trimmed reasoningEffort when provided and omits it when blank', () => {
    const set = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, reasoningEffort: ' high ' } });
    expect(set.llm.reasoningEffort).toBe('high');
    const blank = sanitizeSettings({ llm: { ...DEFAULT_SETTINGS.llm, reasoningEffort: '  ' } });
    expect(blank.llm.reasoningEffort).toBeUndefined();
  });

  it('accepts all four consent actions', () => {
    for (const action of ['reject', 'accept-necessary', 'accept-all', 'none'] as const) {
      expect(sanitizeSettings({ defaultAction: action }).defaultAction).toBe(action);
    }
  });

  it('falls back to the default action for unknown or non-string values', () => {
    expect(sanitizeSettings({ defaultAction: 'accept-everything' as never }).defaultAction).toBe(
      DEFAULT_SETTINGS.defaultAction,
    );
    expect(sanitizeSettings({ defaultAction: 42 as never }).defaultAction).toBe(
      DEFAULT_SETTINGS.defaultAction,
    );
  });
});
