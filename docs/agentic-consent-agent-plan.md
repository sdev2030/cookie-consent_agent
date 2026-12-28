# Plan: Agentic LLM Cookie-Consent Extension (separate repo)

**Working name:** `cookie-consent-agent` (placeholder — pick the real name when the repo is created)
**Target platform:** Chrome Extension, Manifest V3
**Status:** Draft v1 — 2026-12-25
**Relationship to `cookie-autopilot`:** none at code level. This is a **new repo with no deterministic
detection logic** — no selector rules, no CMP API hooks, no phrase heuristics. The LLM agent is the
only brain. The existing repo stays as-is and remains the code-only product.

---

## 0. Constraints this plan must satisfy

| #   | Constraint                                                                                                                                                  | Where satisfied                                                                                                                                                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | LLM called multiple times in a loop; every query carries **all past interaction** (query 1, LLM response, tool call, tool result, query 2, …, final result) | §3 loop: full `history` array resent on every call; §6 logs the exact payload per iteration                                                                                                                                                   |
| 2   | Show the agent's **reasoning chain**; display each tool call and result, not only the final answer                                                          | §3 ReAct-JSON `thought` field on every step; §6 popup trace viewer renders thought + call + result per iteration                                                                                                                              |
| 3   | At least **3 custom tool functions** fitting the use case (cookie consent)                                                                                  | §4: five domain-specific tools — `observe_page`, `click_element`, `set_checkbox`, `verify_dismissed`, `finish`                                                                                                                                |
| 4   | Each tool: **clear name, described schema, helpful error message**                                                                                          | §4: name + JSON-schema-style arg spec + typed error strings per tool                                                                                                                                                                          |
| 5   | Keep things **very simple**                                                                                                                                 | §10: ~12 source files, one protocol, one LLM client, no frameworks                                                                                                                                                                            |
| +   | ≥3 loops per run, **max 6 iterations**                                                                                                                      | §3: `minIterations` default 3 (configurable) enforced for non-no-banner finishes; `maxIterations` default 6 (configurable); legitimate plain/no-banner runs may finish in 2 calls (observe_page → finish); normal happy path is 4 calls       |
| +   | **Complete log of all interactions** showing the complete flow                                                                                              | §6: per-run step log (thought, call, args, result, duration, payload length) stored locally, viewable + exportable as JSON                                                                                                                    |
| +   | Backend: **local LLM or cloud API, configurable**                                                                                                           | §5: one OpenAI-compatible client; `baseUrl` / `apiKey` / `model` are settings. Primary local preset: the DGX Spark vLLM endpoint serving `qwen4-35b` (the LLM behind this assistant); Ollama/LM Studio as portable fallbacks; cloud supported |

> Note on "(Part 6)": the assignment spec's Part 6 is assumed to mean name + schema + error message
> per tool, which §4 delivers. If Part 6 prescribes a different concrete format (e.g. JSON Schema
> files), conform the tool registry to it — it is one object per tool, so the change is local.

---

## 1. Goal

A Chrome extension where an LLM agent handles cookie-consent banners **autonomously and visibly**:
the agent looks at the page, reasons, calls tools, verifies, and finishes — with every step shown
in a live trace and logged completely. The desired outcome is still "minimal consent" (default:
reject non-essential), but the agent — not hardcoded rules — decides how to get there, including
for CMPs nobody has ever seen.

Non-goals (deliberately): no deterministic fallback, no rule files, no multilingual phrase tables,
no scope/allowlist system, no per-site overrides, no activity analytics. Simplicity is a feature.

---

## 2. Architecture (MV3, new repo)

```
cookie-consent-agent/
├── manifest.json               # MV3; content_scripts <all_urls>; host_permissions <all_urls>
├── package.json                # pnpm + typescript + esbuild + vitest(jsdom) + eslint + prettier
├── tsconfig.json
├── src/
│   ├── background/
│   │   └── sw.ts               # stateless LLM proxy: content script -> sendMessage -> fetch
│   ├── content/
│   │   ├── agent.ts            # THE loop: history, call, parse, execute tool, log, repeat (≤6)
│   │   ├── snapshot.ts         # observe_page: numbered list of visible interactive elements
│   │   ├── tools.ts            # tool registry: name, schema, run(), error messages
│   │   └── dom.ts              # tiny helpers: isVisible, click, sleep (~40 lines)
│   ├── shared/
│   │   ├── types.ts            # AgentStep, ToolSpec, RunLog, Settings, LlmConfig
│   │   ├── config.ts           # defaults + validation for LlmConfig/Settings
│   │   └── storage.ts          # chrome.storage.local wrapper, backend injected (StorageLike)
│   └── popup/
│       ├── popup.html
│       └── popup.ts            # enable toggle, action, LLM config, trace viewer, JSON export
├── test/
│   ├── fake-llm.ts             # scripted LLM responses (no network in tests)
│   └── unit/                   # loop, tools, snapshot, storage, config
└── docs/                       # this plan
```

~12 source files total. No UI framework, no agent framework, no bundler beyond esbuild.

### MV3 mechanics (the only two non-obvious decisions)

1. **LLM calls go through the service worker, not the content script.** Content-script `fetch` is
   subject to page CORS (cloud APIs don't send browser CORS headers; Ollama's origin allowlist is
   fiddly). An MV3 service worker with `host_permissions` fetches freely. The SW is a **stateless
   proxy**: it receives `{messages, config}` via `chrome.runtime.sendMessage`, does one
   `fetch(baseUrl + "/chat/completions")`, returns the response. No loop state lives in the SW, so
   the 30s-idle termination problem disappears — each message event wakes it.
2. **The loop lives in the content script** because it owns the DOM: tools execute in-page, and the
   growing `history` array stays in the loop's scope. Page navigation kills the run (logged as
   `outcome: "failed", reason: "page-unloaded"`, same race the old repo handled in `actions.ts`).

Permissions: `content_scripts.matches: ["<all_urls>"]`, `host_permissions: ["<all_urls>"]` (needed
because the LLM endpoint URL is user-configured at runtime and can't be declared ahead of time),
`storage`. One manifest, no optional-permission flow — the simplest thing that works. (If the
permission review ever matters, the fallback is `optional_permissions` + request-on-save; not now.)

---

## 3. The agent loop (constraint 1)

ReAct-style, strict-JSON protocol. Every LLM call resends the **entire** history.

```
run(domain, action, config):
  history = [systemPrompt(action, toolSchemas), taskMessage(domain)]
  steps   = []
  minIterations = config.minIterations(=3, configurable)
  for iteration in 1..MAX_ITERATIONS(=6, configurable):
    raw    = await llm.chat(history)                 // FULL history resent every call
    step   = parseStrictJson(raw)                    // {thought, tool, args} — see below
    steps.push(logStep(iteration, step))             // logged BEFORE execution
    if step.tool == "finish":
      // finish validation rejects handled/unhandled-with-banner/failed until iteration >= minIterations;
      // only a legitimate no-banner unhandled finish (observation saw no banner + reason "no-banner:")
      // may end early (observe_page → finish = 2 calls)
      record outcome; return
    result = registry[step.tool].run(step.args)      // DOM action, in-page; errors are values
    history.push(assistantMessage(step))             //   LLM response + tool call
    history.push(toolResultMessage(result))          //   tool result
  // cap reached without finish:
  record outcome "failed", reason "iteration-cap"
```

Message shapes (plain chat messages, no vendor-specific tool-call API — one protocol for every
backend, local and cloud alike):

- `system`: role ("you handle cookie consent banners"), the user's desired action, the five tool
  specs with their schemas and error rules, and the hard output contract: _"respond with exactly one
  JSON object: {"thought": string, "tool": string, "args": object}. Choose element indices only
  from the latest observe_page snapshot. Never choose an accept-all button unless the desired
  action is accept-all."_
- `user` (task): "Handle the cookie consent banner on <domain>. Desired action: reject
  non-essential."
- `assistant`: the model's JSON object verbatim (thought + tool call).
- `user` (tool result): `{"toolResult": <json>}` — tool output or the tool's error string.

Parse failures: one corrective retry per iteration (append "your last response was not valid JSON;
respond with exactly the JSON object schema"), then count the iteration as failed and continue.
No free-form selector execution, ever — the only way the agent touches the page is through the
five tools with validated indices.

**Why ≥3 loops happens naturally:** `minIterations` defaults to 3 (configurable alongside
`maxIterations=6`). Any handled, unhandled-with-banner, or failed finish is rejected before
iteration 3, so the model keeps iterating; LLM transport errors also retry up to `minIterations`.
A plain/no-banner page may legitimately finish in 2 calls (observe_page → finish(unhandled,
"no-banner: ...")). The normal successful click flow is observe_page → click_element →
verify_dismissed → finish = 4 LLM calls, and complex preference flows use iterations 4–6. Cap is 6.

---

## 4. The tools (constraints 3 + 4)

Five tools, all cookie-consent-specific. Registry entry per tool: `{name, description, argsSchema,
run(args, ctx), errors}`. Schemas are shown to the model in the system prompt; `run` is pure
in-page DOM work; every failure path returns a **helpful, actionable error string** (the string
goes back into the history as the tool result, so the agent can recover).

### 4.1 `observe_page`

- **Schema:** `{}` (no args).
- **Returns:** `{hasBanner: boolean, bannerSummary: string, elements: [{index, tag, role, text, containerHint}]}` — visible interactive elements
  (button, a, [role=button], input) inside/near consent-looking containers, numbered from 0, text
  truncated to 80 chars, capped at 30 elements.
- **Errors:** none by design — "no consent UI found" is a valid observation (`hasBanner: false`),
  not a failure.

### 4.2 `click_element`

- **Schema:** `{index: integer}` — index from the latest `observe_page` snapshot.
- **Errors:**
  - `"Error: index 12 is out of range — the latest snapshot has 5 elements. Re-run observe_page."`
  - `"Error: no snapshot recorded yet — call observe_page first."`
  - `"Error: element #3 is a checkbox — use set_checkbox instead."`
  - `"Error: element #2 is no longer visible (page changed since the snapshot) — re-run observe_page."`

### 4.3 `set_checkbox`

- **Schema:** `{index: integer, checked: boolean}` — toggle a preference checkbox (marketing /
  analytics / personalization categories) from the latest snapshot.
- **Errors:** same shape as `click_element`, plus
  `"Error: element #4 is not a checkbox — click_element cannot toggle it and neither can this tool."`

### 4.4 `verify_dismissed`

- **Schema:** `{}`.
- **Returns:** `{dismissed: boolean, stillVisible: string[]}` — is the last observed consent
  container gone or hidden?
- **Errors:** `"Error: no snapshot recorded yet — call observe_page first."`

### 4.5 `finish`

- **Schema:** `{outcome: "handled" | "unhandled" | "failed", reason: string}` — terminal tool; ends
  the loop and writes the run's final result.
- **Errors:** `"Error: reason must be a non-empty string explaining the outcome."`

These tools are domain-specific by construction (snapshot-indexed consent interaction), which is
also the differentiator for the "each student has different tools" rubric line.

---

## 5. LLM backend: local or cloud, configurable (one client)

A single OpenAI-compatible chat-completions client — the simplest thing that covers every backend:

```ts
interface LlmConfig {
  baseUrl: string; // e.g. http://10.0.0.245:18400/v1 (DGX Spark vLLM, LAN) or https://api.openai.com/v1
  apiKey?: string; // optional for local endpoints
  model: string; // e.g. qwen4-35b, llama3.1, gpt-4o-mini
  maxIterations: number; // default 6, configurable
  minIterations: number; // default 3, configurable (≤ maxIterations)
}
```

- `POST {baseUrl}/chat/completions` with `{model, messages, temperature: 0, reasoning_effort:
"low"}`, 30s timeout, one retry on 5xx/timeout. That's the whole client. `reasoning_effort`
  matters for the Qwen4 backend: its chat template defaults to 'high' thinking, which would add
  latency and noise to strict-JSON ReAct responses; "low" is a native template level that passes
  through the serving stack's effort map untouched, and the protocol's explicit `thought` field is
  the reasoning of record anyway.
- **Local presets (primary: the DGX Spark vLLM stack):** `http://10.0.0.245:18400/v1`, model
  `qwen4-35b` — the same vLLM/OpenAI-compatible server that powers the assistant session this
  plan was drafted in (container `qwen4-vllm`, verified healthy 2026-12-25, no API key needed).
  This is the default; **no separate Ollama required**. Portable fallbacks: Ollama
  (`http://localhost:11434/v1`), LM Studio (`http://localhost:1234/v1`), or any
  OpenAI-compatible endpoint. No CORS pain: the SW does the fetch (§2), and
  `host_permissions: <all_urls>` covers localhost and LAN IPs alike.
- **Reachability:** the default is the Spark's LAN IP (`http://10.0.0.245:18400/v1`; vLLM binds
  0.0.0.0), so it works from the Spark itself and from any machine on the network. If the
  DHCP-assigned IP changes, edit Base URL in the popup.
- **Shared-server caveat:** on the Spark this endpoint also serves the Hermes assistant session;
  agent QA traffic shares the GPU with chat (fine — vLLM batches), but stopping or swapping the
  serving container mid-QA makes runs fail (logged as `failed`, not a code bug).
- **Cloud:** any OpenAI-compatible API (OpenAI itself, gateways, proxies). Key stored in
  `chrome.storage.local` with a visible warning in the popup that it sits in browser storage.
- Settings UI: three fields (baseUrl, apiKey, model) + enable/disable + desired action. Defaults
  ship pointed at the Spark vLLM endpoint so a local run works out of the box on this machine;
  every field is editable for Ollama/LM Studio/cloud.

---

## 6. Logging and the trace viewer (constraint 2 + complete-flow log)

Per run, stored under `chrome.storage.local` key `agentRuns` (last 25 runs, results truncated to
2KB each):

```ts
interface RunLog {
  runId: string;
  domain: string;
  action: ConsentAction;
  startedAt: number;
  outcome: 'handled' | 'unhandled' | 'failed' | 'running';
  finishReason?: string;
  steps: AgentStep[];
}
interface AgentStep {
  iteration: number; // 1..6
  ts: number;
  thought: string; // the model's reasoning for this step — displayed verbatim
  tool: string;
  args: unknown;
  result: string; // tool output or error string (truncated)
  durationMs: number;
  historyMessages: number; // how many messages were resent in this query (constraint-1 evidence)
  rawResponseChars: number;
}
```

Popup UI (the only UI in the project):

- **Runs list** — most recent runs: domain, outcome badge, iteration count, duration.
- **Run detail** — expandable steps; each step shows: iteration #, timestamp, **thought** (full
  text), **tool call** (name + args), **tool result** (full text or error). This is the visible
  reasoning chain — thought, call, and result for every iteration, not just the final answer.
- **Export JSON** — downloads the complete `RunLog` (or all runs) as a file: the audit artifact
  showing the complete flow, including every resent payload's size per iteration.
- Config section (§5) + global enable toggle + desired-action select.

The full message history itself is reconstructable from the steps (system + task + each
assistant/user pair) and the per-step `historyMessages` count proves the full-resend behavior;
storing every raw payload verbatim would bloat storage for no user value, so steps + counts are
the log of record. (If the assignment demands verbatim payloads, flipping this is a one-line
change in `logStep` — noted as a switch, not built by default.)

---

## 7. Safety rails (kept from the analysis, minimal)

- Constrained action space: indices only, validated against the live DOM at execution time (§4).
- The agent may not click accept-all unless the configured desired action is accept-all
  (system prompt + a registry-level guard in `click_element`/`set_checkbox` that rejects
  accept-all-labeled elements when action is reject/accept-necessary — the guard is ~10 lines and
  its rejection is itself a helpful error message the agent sees).
- Hard cap: 6 iterations; per-call 30s timeout; abort on page navigation.
- Everything local by default: the shipped config points at Ollama; cloud is opt-in per field.

---

## 8. Testing (TDD, same discipline as the old repo)

- `test/fake-llm.ts`: scripted response queue (array of JSON strings, plus malformed entries to
  exercise the parse-retry path). No network, no API keys in CI.
- Unit tests (vitest + jsdom, fixtures = small synthetic banner HTML):
  - **loop:** history grows correctly (assert every call's message count = 2 + 2×iteration),
    cap at 6 enforced, `finish` ends early, parse-failure retry, navigation abort.
  - **tools:** every error string in §4 asserted verbatim; index validation against a real
    jsdom snapshot; accept-all guard.
  - **snapshot:** numbering, visibility filter, 30-element cap, text truncation.
  - **storage/config:** defaults, validation, run-log truncation and 25-run cap.
- Live QA (manual, not CI): load `dist/` in Chrome with Ollama running, visit 3–5 real sites with
  banners, screenshot the popup trace. Reuse the Playwright `launchPersistentContext` pattern from
  the old repo only if automated live checks become wanted — out of scope for v1.

---

## 9. Milestones

1. **M1 — Scaffold:** repo init (pnpm, tsconfig, esbuild, eslint, prettier, vitest), manifest,
   SW proxy + config/storage modules. _Verify: build + typecheck + lint clean._
2. **M2 — Snapshot + tools (TDD):** `dom.ts`, `snapshot.ts`, `tools.ts` with all five tools and
   every error path tested. _Verify: tests green._
3. **M3 — Agent loop (TDD):** `agent.ts` against `fake-llm`; full-history assertion, cap, retry,
   finish. _Verify: tests green._
4. **M4 — Popup:** config form, runs list, step trace, JSON export. _Verify: typecheck + manual._
5. **M5 — Live QA + README:** real run against live banners on the Spark vLLM endpoint, trace
   screenshots, install instructions, constraint-mapping table copied into the README. _Verify:
   ≥1 real banner handled end-to-end with a complete trace._

Estimated size: comparable to a weekend-plus-evenings project; every milestone is independently
demonstrable.

---

## 10. Simplicity decisions (constraint 5, recorded as decisions)

- **One protocol, not two:** strict-JSON ReAct instead of native function/tool-calling APIs.
  Works identically on local and cloud backends; parser is ~30 lines; no SDK dependency.
- **One LLM client:** OpenAI-compatible only. No per-provider adapters.
- **No UI framework:** one popup.html + one .ts file.
- **No deterministic anything:** no rules, no detectors, no fallback pipeline. If the agent fails,
  the run logs `unhandled`/`failed` and the page keeps its banner. That is the honest behavior and
  it keeps the codebase small.
- **No scope system:** the agent runs wherever the content script is injected (all sites); the
  global toggle is the only control. Per-site controls can be a later addition, not v1.
- **Log steps, not raw payloads** (§6), with a one-line switch to store verbatim payloads if the
  rubric demands it.

---

## 11. Open items before building

1. Confirm the assignment's **Part 6** exact format for tool schemas/errors (assumed: name +
   schema + error message per tool; §4 conforms).
2. Real repo name + whether it should be public (it will contain an LLM-config popup; no secrets
   ship, but decide before pushing).
3. ~~Which local endpoint to preset as default~~ — resolved 2026-12-25: the DGX Spark vLLM
   endpoint (`http://10.0.0.245:18400/v1`, model `qwen4-35b`, no key) is the primary local preset
   (§5); Ollama/LM Studio remain portable fallbacks.
4. Whether live-QA screenshots belong in the repo (old repo committed `qa-screenshots/`).
