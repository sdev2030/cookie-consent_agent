# Cookie Consent Agent

A Chrome extension (Manifest V3) where an **LLM agent** handles cookie-consent banners — not
hardcoded rules. The agent observes the page, reasons step by step, acts through a small set of
tools, verifies the result, and finishes. Every step is shown in a live trace and logged
completely, so you can see exactly what the agent thought, called, and got back.

The **LLM is the only decision-maker**: there are no selector rules for acting, no CMP API hooks,
and no phrase heuristics that decide consent. Deterministic code is limited to observation
scoping (consent-looking container vocabulary), safety rails (Accept-all deny phrases,
disabled/navigation checks), and a cheap DOM hint scan that only gates late-banner retry timing.
The backend is configurable — by default it points at the maintainer's vLLM endpoint on the local
network (`http://10.0.0.245:18400/v1`, model `qwen4-35b`), and any OpenAI-compatible local
(Ollama, LM Studio) or cloud API works.

If the agent cannot safely handle a banner, it does nothing and logs the run as `unhandled` or
`failed` — it never guesses with "Accept all" (that click is refused by the tools unless your
desired action is accept-all).

## Requirements

- Node.js 20+ and pnpm (only to build)
- A Chromium-based browser
- An LLM endpoint: local vLLM/Ollama/LM Studio, or any OpenAI-compatible cloud API

## Build

```sh
pnpm install
pnpm build        # outputs the loadable extension to dist/
```

## Install in Chrome

1. Open `chrome://extensions` in your address bar.
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** and select the `dist/` folder of this project.
4. Pin the extension to the toolbar (puzzle-piece icon → pin next to "Cookie Consent Agent").
5. The default endpoint is the maintainer's vLLM server at `http://10.0.0.245:18400/v1` — it
   works from any machine on that network with no setup. Off-network (or if the server IP
   changed), open the popup and set **Base URL** / **Model** to your endpoint (see below).

### For regular users (prebuilt zip — no build tools needed)

The maintainer runs `pnpm release` to produce
`releases/cookie-consent-agent-v<version>.zip`, then shares that single file.

The recipient needs only a Chromium-based browser and an LLM endpoint:

1. Unzip the archive — a `cookie-consent-agent` folder and `INSTALL.txt` appear.
2. Open `chrome://extensions` and turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select the `cookie-consent-agent` folder.
4. If the default LLM endpoint is not reachable from that machine, open the popup and set
   **Base URL** / **Model** (examples are in `INSTALL.txt`: a vLLM server on your network,
   Ollama, LM Studio, or any OpenAI-compatible cloud API with a key).

`INSTALL.txt` inside the zip repeats these steps for the recipient.

## LLM backend

The agent needs an LLM endpoint — any OpenAI-compatible chat-completions server:

| Backend        | Base URL example             | Notes                                                                           |
| -------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| vLLM (default) | `http://10.0.0.245:18400/v1` | ships as default; serves `qwen4-35b`, no key; works from any machine on the LAN |
| Ollama         | `http://localhost:11434/v1`  | any chat model; no key                                                          |
| LM Studio      | `http://localhost:1234/v1`   | no key                                                                          |
| Cloud API      | `https://api.openai.com/v1`  | set **Model** + **API key**; key is stored only in your browser                 |

The shipped default is already the server's LAN IP; if it changes (DHCP), update **Base URL**
in the popup. If the endpoint is unreachable, runs log as `failed` in the popup and banners are
left untouched — the agent never guesses.

`reasoning_effort` is a vendor-specific request field: the client sends `low` for Qwen models
and omits it for other models. Set **Reasoning effort** in the popup to override it or force it
for any model. Agent iteration bounds are settings fields too: `minIterations` defaults to 3 and
`maxIterations` defaults to 6 (clamped to 1..6, minIterations ≤ maxIterations).

## Using it day to day

The agent runs automatically shortly after each page loads (when **Enabled** is checked). Click
the toolbar icon to open the popup:

- **Enabled (runs on pages you visit)** — global on/off switch.
- **Desired action** — what the agent should aim for:
  - `Reject non-essential (recommended)` — default
  - `Accept only necessary`
  - `Accept all`
  - `Do nothing (report only)`
- **Run on this page** — trigger a run right now instead of waiting for the next load.
- **LLM backend** — Base URL, API key (optional for local endpoints), Model, Reasoning effort
  (optional override; blank = automatic). Defaults ship pointed at the local vLLM endpoint; edit for Ollama (`http://localhost:11434/v1`), LM Studio
  (`http://localhost:1234/v1`), or cloud APIs. Settings are stored in your browser only.
- **Agent runs** — the last 25 runs. Expand any run to see the full trace: per iteration, the
  agent's **thought**, the model's **verbatim raw response**, the **tool call** (name + args),
  and the **tool result** — including how many messages were resent in that query. Errors
  appear as messages the agent recovered from.
- **Export runs (JSON)** — download every stored run as a JSON file (the complete-flow audit
  artifact): each run carries its `initialMessages` (the exact system prompt + task of the
  first query) and every step's `raw` response, so any query's full content is reconstructable.
  **Clear log** empties it. **Refresh** re-reads the log without reopening the popup.

  Oversized fields are capped with an explicit `[truncated N chars]` marker to protect browser
  storage (raw response 20k, thought 5k, args 2k, result preview 2k, full result 8k); normal
  traces are unchanged.

A note on repeated testing: once the agent (or you) has answered a site's consent prompt, the
site stores that choice — reloads then legitimately finish `unhandled` with a `no-banner:`
reason, because there is nothing left to click. To re-test the handling flow on the same
site, clear its cookies/site data first. Runs triggered by second-chance re-checks are
labelled `[retry]` in the list.

## How the agent works

Per banner, the agent loops (minIterations default 3, configurable; maxIterations default 6,
configurable; plain/no-banner pages may legitimately finish after observe_page → finish in 2
calls):

1. `observe_page` — a numbered list of visible interactive elements in consent-looking containers.
2. Reasoning + a tool call — the model replies with strict JSON:
   `{"thought": "...", "tool": "...", "args": {...}}`.
3. `click_element` / `set_checkbox` — act on snapshot indices only (no free-form selectors).
4. `verify_dismissed` — is the consent UI gone?
5. `finish` — record `handled` / `unhandled` / `failed` with a reason.

`minIterations` (default 3) is enforced before any finish outcome other than a legitimate
no-banner unhandled finish (latest observe_page saw no banner and the reason begins with
`no-banner:`); early failed or unhandled-with-banner attempts return an error and the model keeps
iterating until at least 3 iterations have run. LLM transport errors are also retried up to
`minIterations` before the run fails. Both bounds are configurable in settings (`minIterations`,
`maxIterations`; clamped to 1..6, with minIterations kept at or below maxIterations).

Every query resends the **full conversation history** (system prompt, task, and all past
assistant responses + tool results). Tool failures never crash the loop: an error string goes
back into the conversation as a normal tool result and the model gets another turn. Unparseable
model output gets one corrective retry. The whole history of a run is what the popup trace and
the JSON export show.

If a run finishes `unhandled` having seen **no banner at all**, the extension schedules bounded
second-chance checks (+4 s, +9 s): consent banners are often injected by the site's CMP a few
seconds after load, and a single fixed-delay scan would make identical page loads finish
differently depending purely on timing. At each scheduled check the content script runs a cheap
DOM hint scan for consent-looking containers (including hidden ones and open shadow roots) and
only then spends an LLM retry round trip, logged as a separate `[retry]` run. Plain pages with no
consent hints therefore avoid extra LLM calls and log entries; the hint scan only gates retry
timing and makes no consent decision itself (the LLM still decides everything on each run).

### Constraint mapping (assignment rubric)

| #   | Constraint                                                                    | Where satisfied                                                                                                                                                                                                                     |
| --- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | LLM called multiple times in a loop; every query carries all past interaction | `src/content/agent.ts` resends the full `history` array each call; each logged step records `historyMessages`                                                                                                                       |
| 2   | Show the reasoning chain; display each tool call and result                   | `thought` field on every step; popup "Agent runs" trace renders thought + call + result per iteration                                                                                                                               |
| 3   | At least 3 custom tool functions fitting the use case                         | Five: `observe_page`, `click_element`, `set_checkbox`, `verify_dismissed`, `finish` (`src/content/tools.ts`)                                                                                                                        |
| 4   | Each tool: clear name, described schema, helpful error message                | Tool registry: name + args schema + typed, actionable error strings (§4 of `docs/agentic-consent-agent-plan.md`)                                                                                                                    |
| 5   | Keep things very simple                                                       | ~13 source files, one ReAct-JSON protocol, one OpenAI-compatible client, no frameworks                                                                                                                                              |
| +   | ≥3 loops, max 6 iterations                                                    | `minIterations` default 3 (configurable) enforced for non-no-banner finishes; `maxIterations` default 6 (configurable); legitimate plain/no-banner runs may finish in 2 calls (observe_page → finish); normal happy path is 4 calls |
| +   | Complete log of all interactions                                              | Per-run step log in `chrome.storage.local`, popup trace + JSON export                                                                                                                                                               |
| +   | Local LLM or cloud API, configurable                                          | One OpenAI-compatible client; Base URL / API key / Model in the popup                                                                                                                                                               |

## Development

```sh
pnpm test          # 171 unit tests (vitest + jsdom; scripted fake LLM — no network)
pnpm typecheck     # tsc --noEmit
pnpm lint          # eslint
pnpm format        # prettier --write
pnpm build         # esbuild bundles -> dist/ (unminified, IIFE)
```

Source layout: `src/shared/` (types, config, storage, LLM client), `src/content/` (agent loop,
snapshot, tools, DOM helpers, bootstrap), `src/background/` (service-worker LLM proxy),
`src/popup/` (settings + trace viewer), `test/` (unit tests + fake LLM helper),
`docs/agentic-consent-agent-plan.md` (the full plan).

### Releases

`pnpm release` is the one-command release path: it runs the full validation chain
(typecheck → lint → format:check → test → build), asserts that `manifest.json` and
`package.json` versions match, warns if the git tree has uncommitted changes, then packages
`dist/` into `releases/cookie-consent-agent-v<version>.zip` — extension files under a
`cookie-consent-agent/` folder plus a plain-language `INSTALL.txt` for the recipient —
and prints the SHA-256. Requires the `zip` command on PATH.

Before releasing: bump `version` in `manifest.json` (and `package.json` to match).

### Live QA

`LIVE_QA=1 pnpm exec vitest run test/live/agent-live.test.ts` runs the real agent loop
(real LLM client + tools, no mocks) against the configured endpoint with a synthetic fixture
banner, asserts the observe → finish flow, and writes the full trace to `qa-trace.json`
(gitignored; override the path with `QA_TRACE_PATH=...`). Skipped in normal offline test runs.

## Known limitations

- **Main frame only.** Banners inside cross-origin iframes are not seen (content script runs in
  the top frame). Open shadow roots in the top frame are traversed; closed shadow roots are not.
- **Visibility.** Detection is style-based (display, visibility, opacity); elements hidden only
  by offscreen geometry are treated as visible because a layout engine is not used.
- **Observation scope.** Consent containers are narrowed by id/class vocabulary + dialog semantics.
  Structural roots (`html`/`head`/`body`) are never treated as consent containers, and a
  persistent wrapper with no visible descendants (e.g. OneTrust's `#onetrust-consent-sdk` after
  its banner child is hidden) is treated as dismissed rather than an active banner.
- **Late banners.** The auto-run fires ~1.2s after load; bounded hint checks (+4 s, +9 s) catch
  banners injected by then when consent-looking containers exist. Banners injected after that
  budget are missed until you use "Run on this page" or reload.
- **No deterministic fallback.** If the LLM endpoint is down or the model misbehaves, the run
  logs `failed`/`unhandled` and the banner stays. That is the honest behavior by design.
- **Iteration bounds.** `minIterations` defaults to 3 and `maxIterations` defaults to 6 (both
  configurable in settings). Plain/no-banner pages may legitimately finish after observe_page →
  finish(unhandled, no-banner:) in 2 calls; handled, unhandled-with-banner, and failed finishes
  wait until `minIterations`, and transport errors retry until `minIterations` before failing.
  Complex preference flows longer than `maxIterations` steps end as `failed` with the trace
  showing where it stalled.
- **Privacy.** Page observations (banner text + button labels) are sent to your configured LLM
  endpoint. The default is a local endpoint; a cloud endpoint means that data leaves your
  machine. API keys are stored in `chrome.storage.local` in your browser.
