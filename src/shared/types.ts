// Shared types for the agent, its tools, its logs, and its configuration.

export type ConsentAction = 'reject' | 'accept-necessary' | 'accept-all' | 'none';
export type RunOutcome = 'handled' | 'unhandled' | 'failed';
/** What kicked a run off: page load, a second-chance re-check, or the popup. */
export type RunTrigger = 'auto' | 'retry' | 'manual';

export interface LlmConfig {
  /** OpenAI-compatible base URL, e.g. http://10.0.0.245:18400/v1 (LAN vLLM) or https://api.openai.com/v1 */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Maximum agent iterations (default 6, clamped 1..MAX_ITERATIONS). */
  maxIterations: number;
  /** Minimum iterations before non-no-banner finish outcomes (default 3). */
  minIterations: number;
  /**
   * Optional reasoning-effort override. When omitted, 'low' is sent only for
   * Qwen models; otherwise the vendor-specific field is left out.
   */
  reasoningEffort?: string;
}

export interface Settings {
  enabled: boolean;
  defaultAction: ConsentAction;
  llm: LlmConfig;
}

/** Partial update shape: any subset, with a partially-specified llm block. */
export interface SettingsPatch {
  enabled?: boolean;
  defaultAction?: ConsentAction;
  llm?: Partial<LlmConfig>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Injected LLM transport: takes the full message history, returns the raw assistant text. */
export type ChatFn = (messages: ChatMessage[]) => Promise<string>;

/** One numbered interactive element from a page observation. */
export interface SnapshotElement {
  index: number;
  tag: string;
  role: string | null;
  text: string;
  containerHint: string;
}

export interface Observation {
  hasBanner: boolean;
  bannerSummary: string;
  elements: SnapshotElement[];
  /** Interactive elements omitted by the MAX_ELEMENTS cap; 0 when complete. */
  omittedElements: number;
}

/** One logged iteration of the agent loop (constraint 2: every step visible). */
export interface AgentStep {
  iteration: number; // 1..maxIterations
  ts: number;
  thought: string; // the model's reasoning for this step — displayed verbatim
  tool: string;
  args: unknown;
  result: string; // preview of tool output or error string (truncated with marker)
  /** Full tool output when the preview was truncated (capped with marker). */
  resultFull?: string;
  durationMs: number;
  historyMessages: number; // messages resent in the query that produced this step
  rawResponseChars: number;
  /** Structured observe_page verdict (false = no banner seen); drives retry checks. */
  observedHasBanner?: boolean;
  /** The model's verbatim response for this step (absent when no response arrived; capped with marker at RAW_MAX). */
  raw?: string;
}

export interface RunLog {
  runId: string;
  domain: string;
  action: ConsentAction;
  /** Absent on runs logged before trigger labelling existed. */
  trigger?: RunTrigger;
  startedAt: number;
  outcome: RunOutcome | 'running';
  finishReason?: string;
  /** System prompt + task: the exact content of the first query (constraint 1). */
  initialMessages?: ChatMessage[];
  steps: AgentStep[];
}
