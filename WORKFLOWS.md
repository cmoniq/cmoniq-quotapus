# quotapus — Operational & CLI Workflows

Multi-kind operational and CLI workflows for `@cmoniq/cmoniq-quotapus`, bridging interface-agnostic use cases (`.specify/use-cases/UC-QTP-*.md`) and system requirements (`.specify/system-requirements/quotapus.md`) to concrete CLI/HTTP choreography, `@cmoniq/cmoniq-map` connections, recovery branches, and executable proof tests.

All seven workflows below are non-UI (`ops` / `cli`), so they require no `DESIGN.md`. Cross-tool workspace journeys live in root `WORKFLOWS.md` (`WF-HRN-01`, `WF-HRN-02`), while the automated Pro batch planning engine lives in `quotapus-pro/WORKFLOWS.md` (`WF-QPP-01`).

---

## `WF-QTP-01` — Configure allowed models and forward direct tool model calls through the local gateway

- **Kind:** `ops`
- **Traces to:** `UC-QTP-001`, `UC-QTP-002`, `SRQ-QTP-001`, `SRQ-QTP-003`, `SRQ-QTP-004`, `SRQ-QTP-006`, `SRQ-QTP-010`, `SRQ-QTP-013`, `SRQ-QTP-015`
- **Actor & surfaces:** Companion engineering tool (`reqoncile`, `squirrelevant`, `rizzstructions`, or caller script) & developer · `config.json` hot-reload, `GET /v1/models`, `POST /v1/chat/completions`, `cmoniq-tools.json`, and `cmon-logging` archive
- **Trigger:** A developer updates `allowedModels` in `config.json`, or a tool needs a direct non-agent model completion without holding raw provider keys
- **Interaction budget:** `1` config save for live reload (zero restarts); `1` `POST /v1/chat/completions` call per model answer (optionally preceded by `1` `GET /v1/models`)
- **Success criterion:** Valid `config.json` edits apply within 200 ms and refresh `GET /v1/models` plus `cmoniq-tools.json`; allowed model calls forward upstream with in-memory `lockodile` credentials and emit one structured `cmon-logging` outcome line (`quotapus.call.answered`, `.refused`, or `.failed`) with zero subscription key leakage
- **Proof:** `test/quotapus-calls.test.ts` (`WF-QTP-01`), `test/quotapus-service.test.ts` (`WF-QTP-01`), `test/quotapus-logging.test.ts` (`WF-QTP-01`), `test/quotapus-registry.test.ts` (`WF-QTP-01`)
- **Connections:** `reqoncile -> quotapus (http)`, `squirrelevant -> quotapus (http)`, `rizzstructions -> quotapus (http)`, `quotapus -> providers (http)`, `registry -> quotapus (file)`, `quotapus -> logs (file)`
- **Map view:** `batch`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `~/.config/quotapus/config.json` + `ConfigHolder` | Edit and save `allowedModels` or upstream settings while `quotapus serve` is running | Debounces 200 ms, validates schema and `lockodile` key resolution before swapping active config, and updates `tools.quotapus.models` in `cmoniq-tools.json` | Step 2 |
| 2 | Caller → `GET /v1/models` | Query currently served models from the loopback gateway | Returns live OpenAI-style model list matching active `allowedModels` without calling any upstream provider | Step 3 |
| 3 | Caller → `POST /v1/chat/completions` | Submit chat completion payload naming `model` and optional `caller` | Enforces `allowedModels` allowlist and refuses missing models or `tools`/`functions`/`tool_choice` payloads locally before touching any provider | Step 4 |
| 4 | `quotapus` → Upstream provider HTTP | Attach in-memory subscription key (`lockodile`) in `Authorization` header and forward request within `timeoutSeconds` | Returns provider completion answer to caller without ever exposing or logging the subscription key | Step 5 |
| 5 | `cmon-logging` outcome archive | Write one structured outcome line (`quotapus.call.answered`, `.refused`, or `.failed`) | Records `caller`, `model`, `prompt_tokens`, `completion_tokens`, `status`, `reason`, and `duration_ms` (tokens recorded as unknown when omitted upstream) | Done |

- **Recovery & edge branches:**
  - **Malformed `config.json` or unreadable key during live reload:** `ConfigHolder` logs a refusal naming the cause and keeps the previous valid configuration and advertised models serving → fix `config.json` and rejoin Step 1.
  - **Disallowed or missing `model`, or unsupported `tools`/`functions`/`tool_choice` payload:** Refused locally before calling upstream (`model_not_allowed`, `bad_request`, `tools_not_supported`) and logged as `quotapus.call.refused` → caller adjusts request and rejoins Step 3.
  - **Upstream fails (`429`/code `2056` `limit_reached`, key refusal `upstream_refused`, network/timeout `upstream_unreachable`, malformed reply `bad_upstream_answer`):** Error kind passed straight to caller without silently switching models and logged as `quotapus.call.failed` → ends cleanly.

---

## `WF-QTP-02` — Inspect subscription room, burn pace, and choose a subscription pool (with nudge dismissal)

- **Kind:** `cli`
- **Traces to:** `UC-QTP-003`, `SRQ-QTP-008`, `SRQ-QTP-024`, `SRQ-QTP-025`, `SRQ-QTP-027`, `SRQ-QTP-029`, `SRQ-QTP-030`, `SRQ-QTP-031`
- **Actor & surfaces:** Developer or agent · `quotapus limits`, `quotapus advise`, `quotapus advise dismiss`, `GET /limits`, `GET /v1/limits/history`, `GET /v1/advise`, `POST`/`DELETE /v1/advise/dismiss`, and local `rizzstructions` `POST /state`
- **Trigger:** Developer or agent wants to inspect remaining 5-hour/weekly room, burn pace, weekly drain timing, or snooze/resume in-chat subscription-switch nudges
- **Interaction budget:** `1` `quotapus limits` or `quotapus advise` query; `1` `quotapus advise dismiss` call to snooze or clear nudges
- **Success criterion:** Live and historical room reports show honest `shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, resets, burn/waste analytics, and weekly `drainStartAt`/`drainNow` timing without reading keys from the CLI; unfiltered advice mirrors to local `rizzstructions` (`quotapus/quota-advice`) and dismissals persist with mode `0600` and withdraw active nudges immediately
- **Proof:** `test/quotapus-limits.test.ts` (`WF-QTP-02`), `test/quotapus-advise.test.ts` (`WF-QTP-02`), `test/quotapus-advise-push.test.ts` (`WF-QTP-02`), `test/quotapus-quota-analytics.test.ts` (`WF-QTP-02`), `test/quotapus-subset-advice.test.ts` (`WF-QTP-02`), `test/quotapus-drain-advice.test.ts` (`WF-QTP-02`), `test/quotapus-five-hour-max.test.ts` (`WF-QTP-02`)
- **Connections:** `quotapus -> providers (http)`, `quotapus -> rizzstructions (http)`, `quotapus -> logs (file)`
- **Map view:** `batch`
- **Step commands:** `quotapus limits` -> step 1; `quotapus advise` -> step 2; `quotapus advise dismiss` -> step 4

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `quotapus limits` / `GET /limits`, `GET /v1/limits/history` | Query local or remote (`QUOTAPUS_REMOTE_URL` / `remote.env`) gateway for current subscription windows or `--history` (`--summary`) analytics | Reports each 5h and weekly window (`shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, `resetAt`, `readAt`) plus compact `Recommended now:` footer, or 14-day burn-rate and projected-unused analytics | Step 2 |
| 2 | `quotapus advise` / `GET /v1/advise` | Rank eligible coding pools by weekly expiration pressure with bounded pace adjustment and weekly drain latch (`drainStartAt`, `drainNow`) | Returns deterministic ranked `recommended[]` and explicit `excluded[]` reasons; subset `--subscription` queries never fall back to unlisted subscriptions | Step 3 |
| 3 | `quotapus` → local `rizzstructions` `POST /state` | Publish active or withdrawn `quotapus/quota-advice` contribution envelope (only on default unfiltered advice) | Updates machine-wide nudge state atomically with monotonic revision cadence (legacy `namespace: "quota-advice"` fallback for older `rizzstructions`) | Step 4 |
| 4 | `quotapus advise dismiss` / `POST`, `DELETE /v1/advise/dismiss` | Snooze (`--for`, `--until`, `--subscription`, `--pool`) or resume (`--clear`) switch nudges | Persists auto-expiring dismissals under `<stateDir>/quota-advice-dismissals.json` (mode `0600`) and pushes updated suppression/withdrawal to `rizzstructions` immediately | Done |

**Variants**

| Variant | Invocation | Difference |
|---|---|---|
| Live room overview | `quotapus limits --json` | Queries `GET /limits` without reading subscription keys |
| Burn-rate & waste analytics | `quotapus limits --history --summary --json` | Queries `GET /v1/limits/history?summary=1` across 14-day non-reset segments |
| Subset ranking | `quotapus advise --subscription a --subscription b --json` | Ranks only named subscriptions; never mutates machine-wide `rizzstructions` state |
| Include media pools | `quotapus advise --all-pools --json` | Includes non-coding pools (`video`, `image`, `audio`, `speech`, `music`); does not publish to `rizzstructions` |

- **Recovery & edge branches:**
  - **Gateway unreachable or remote target misconfigured:** CLI prints actionable refusal and exits `1` without touching keys → start gateway or fix `remote.env` and retry Step 1.
  - **Provider reading unreadable, stale (> 24h), or past reset:** Affected window reports `state: "unknown"` with explicit reason while valid sibling windows remain shown → rejoins Step 1.
  - **Insufficient history span or samples (< 2 readings, < 1h week / 15m 5h):** Analytics report `state: "insufficient_history"` and `advise` falls back cleanly to static weekly-pressure-first ranking → continues at Step 2.
  - **All named `--subscription` candidates ineligible:** Returns `recommended: []` naming every excluded candidate and reason without falling back to unlisted subscriptions → ends cleanly.
  - **`rizzstructions` absent or unreachable:** Publication fails open silently without failing `advise` or `dismiss` → continues cleanly.
  - **Invalid flags (e.g., `--summary` without `--history`, conflicting `subscription` + `subscriptions`):** Refused loudly with HTTP `400` / exit `2` → fix arguments and retry.

---

## `WF-QTP-03` — Sync multi-provider workstation quotas into quotapus (poll, timer, or passive stdin stream)

- **Kind:** `ops`
- **Traces to:** `UC-QTP-003`, `SRQ-QTP-022`, `SRQ-QTP-023`, `SRQ-QTP-026`, `SRQ-QTP-032`
- **Actor & surfaces:** Operator, scheduled timer (`systemd --user` / `launchd`), or passive local stdin producer · `quotapus sync-quota`, `quotapus sync-quota install`/`uninstall`, `PUT /v1/limits/:subscription`, `<stateDir>/quota-snapshots/`, `<stateDir>/quota-history/`
- **Trigger:** Operator runs `quotapus sync-quota`, periodic timer fires, or a local collector (such as `ide-adapter quota ingest`) pipes normalized quota JSON onto stdin
- **Interaction budget:** `1` `quotapus sync-quota install --yes` setup (then `0` interactions per periodic sync tick)
- **Success criterion:** Normalized, sanitized provider readings (zero paths, prompts, transcripts, or account IDs) persist atomically under `<stateDir>/quota-snapshots/` (mode `0600`) applying the higher-value / 3-reading early-refill confirmation rule, append monthly JSONL history on change or 15-minute heartbeat, log `quotapus.quota.recorded`, and refresh local `rizzstructions` advice
- **Proof:** `test/quotapus-sync-quota.test.ts` (`WF-QTP-03`), `test/quotapus-sync-quota-install.test.ts` (`WF-QTP-03`), `test/quotapus-quota-recording.test.ts` (`WF-QTP-03`)
- **Connections:** `quotapus -> agents (cli)`, `quotapus -> rizzstructions (http)`, `quotapus -> logs (file)`
- **Map view:** `batch`
- **Step commands:** `quotapus sync-quota` -> steps 1-3; `quotapus sync-quota install` -> step 4

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `quotapus sync-quota` collector | Collect local provider quota snapshots by polling installed CLIs or reading bounded normalized JSON on stdin (`--from-stdin`) | Strips local metadata from polled CLIs and enforces strict allowlist validation on stdin snapshots | Step 2 |
| 2 | `quotapus sync-quota` → `PUT /v1/limits/:subscription` | Push each normalized snapshot to local or remote (`QUOTAPUS_REMOTE_URL` / `remote.env`) gateway | Validates strict payload allowlist, window timestamps, and bearer auth; rejects unknown fields with HTTP `400` | Step 3 |
| 3 | `quota-store` + `rizzstructions-publish` | Persist latest effective snapshot atomically (mode `0600`), append monthly JSONL history on change or 15m heartbeat, and refresh local `rizzstructions` advice | Applies single higher-value rule (adopting early refill only after 3 consecutive readings within 30m stay > 2 percentage points higher) and preserves still-unexpired sibling windows on partial updates | Step 4 |
| 4 | `quotapus sync-quota install` / `uninstall` | Install or remove reversible periodic workstation timer (`systemd --user` on Linux/WSL, `launchd` on macOS) | Requires `--yes`, validates `--interval` in `1..60` (default `10`), and cleans up cleanly on `sync-quota uninstall` or `quotapus uninstall` | Done |

**Variants**

| Variant | Trigger / Flags | Behavior |
|---|---|---|
| Active CLI auto-poll | `quotapus sync-quota` (or `--provider google`, `--provider openai`) | Auto-detects installed CLIs (`agy usage --json`, `codex app-server`), skipping absent binaries cleanly unless `--provider` is explicit |
| Passive stdin JSON | `quotapus sync-quota --from-stdin [--subscription <id>]` | Reads bounded normalized quota snapshot JSON from stdin (e.g. from `ide-adapter quota ingest`), enforces strict allowlist, and pushes to `PUT /v1/limits/:subscription` |

- **Recovery & edge branches:**
  - **Auto-detected CLI binary not installed:** Skipped cleanly (`skipped: true`, `exit 0`) while explicit `--provider <name>` fails loudly (`exit 1`) → install binary or omit explicit flag.
  - **Disallowed fields or oversize payload on `--from-stdin`:** Leaves stored snapshot untouched and exits non-zero naming the cause → normalize payload (e.g. via `ide-adapter quota ingest`) and retry Step 1.
  - **Retired IDE-specific flags (`--from-claude-statusline`, `--from-claude-stream-json`, `--print-status`, `--claude-statusline`):** Exits `2` with the migration command (`ide-adapter quota wire|ingest`) → update caller to `ide-adapter quota` or `--from-stdin`.
  - **`sync-quota install` run without `--yes` or out-of-range `--interval`:** Refuses without `--yes` / bad interval (`exit 1`/`2`) → confirm flags and retry Step 4.

---

## `WF-QTP-04` — Coordinate exclusive provider runs across services with time-bounded leases

- **Kind:** `ops`
- **Traces to:** `UC-QTP-004`, `SRQ-QTP-033`, `SRQ-QTP-018`
- **Actor & surfaces:** Autonomous runner or supervisor service · `GET /v1/leases`, `GET /v1/leases/:subscription`, `POST /v1/leases/:subscription/acquire`, `/renew`, `/release` (`DELETE`), `<stateDir>/provider-leases.json`
- **Trigger:** A service needs exclusive access to one subscription for a bounded run so concurrent workers do not race the same provider
- **Interaction budget:** `1` acquire + `0..N` renew + `1` release HTTP request per exclusive run
- **Success criterion:** At most one active unexpired lease exists per subscription at any time; lease tokens are opaque and never stored in plaintext on disk (mode `0600`); leases survive server restarts and expire automatically at `expiresAt`
- **Proof:** `test/quotapus-provider-leases.test.ts` (`WF-QTP-04`)
- **Connections:** `rattorney -> quotapus (http)`, `quotapus -> logs (file)`
- **Map view:** `batch`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | Caller → `POST /v1/leases/:subscription/acquire` | Request exclusive lease naming `holder` and bounded `ttlSeconds` (behind bearer auth on non-loopback hosts) | Atomically grants lease when free, persists hashed token in `<stateDir>/provider-leases.json` (mode `0600`), and returns opaque `leaseToken` + `expiresAt` | Step 2 |
| 2 | Caller → `GET /v1/leases` or `GET /v1/leases/:subscription` | Optionally inspect active unexpired leases across services | Returns active `holder`, `acquiredAt`, and `expiresAt` with `leaseToken` strictly redacted | Step 3 |
| 3 | Caller → `POST /v1/leases/:subscription/renew` | Extend active lease before `expiresAt` using matching `leaseToken` and bounded `ttlSeconds` | Updates `expiresAt` atomically on disk without interrupting run ownership | Step 4 |
| 4 | Caller → `POST /v1/leases/:subscription/release` (or `DELETE /v1/leases/:subscription`) | Release exclusive lease with matching `leaseToken` once the run finishes | Removes active lease immediately so other services can acquire the subscription | Done |

- **Recovery & edge branches:**
  - **Subscription already leased by another active holder:** Returns HTTP `409` naming current `holder` and `expiresAt` → caller waits until expiry or selects another provider via `WF-QTP-06`.
  - **Mismatched `leaseToken` on renew or release:** Returns HTTP `403` leaving the active lease untouched → caller halts without stealing another holder's lease.
  - **TTL outside configured `providerLeases` bounds (`minTtlSeconds..maxTtlSeconds`) or invalid payload:** Refused with HTTP `400` naming the bound → fix request and rejoin Step 1.
  - **Holder crashes before releasing lease, or `quotapus` restarts mid-run:** Lease persists across `quotapus` restarts and expires automatically once `now >= expiresAt`, freeing the subscription cleanly.

```mermaid
stateDiagram-v2
  [*] --> Free
  Free --> Held: POST /acquire (holder, ttlSeconds) -> 200 + leaseToken
  Held --> Held: POST /renew (matching leaseToken) -> 200
  Held --> Conflict: Competing /acquire -> 409 (holder + expiresAt)
  Conflict --> Held: Original holder keeps lease
  Held --> Forbidden: Wrong leaseToken on /renew or /release -> 403
  Forbidden --> Held: Original holder keeps lease
  Held --> Free: POST /release or DELETE (matching leaseToken) -> 200
  Held --> Free: TTL elapsed (survives restart)
```

---

## `WF-QTP-05` — Configure unreserved batch windows, sync multi-machine activity, and host the Pro planning seam

- **Kind:** `ops`
- **Traces to:** `UC-QTP-005`, `SRQ-QTP-011`, `SRQ-QTP-012`, `SRQ-QTP-019`, `SRQ-QTP-020`, `SRQ-QTP-021`, `SRQ-QTP-028`
- **Actor & surfaces:** Operator (multi-machine or Pro setup) · `quotapus unreserved add`/`list`/`remove`, `quotapus sync-activity`, `/v1/unreserved-windows`, `/v1/activity/:machineId`, and `QuotapusExtension` seam (`QUOTAPUS_EXTENSION`)
- **Trigger:** Operator creates a one-off unreserved calendar window, pushes local machine active hours, or starts `quotapus serve` with an optional Pro extension installed
- **Interaction budget:** `1` CLI/HTTP command per schedule mutation; `0` manual steps for automatic Pro extension discovery
- **Success criterion:** Validated unreserved windows and privacy-safe hour-truncated multi-machine activity snapshots persist atomically under `stateDir`, trigger debounced extension replanning notifications, and `quotapus serve` runs cleanly in Free Core mode when no extension is installed or when `QUOTAPUS_EXTENSION=""`
- **Proof:** `test/quotapus-network-auth.test.ts` (`WF-QTP-05`), `test/extension-seam.test.ts` (`WF-QTP-05`), `test/quotapus-window-order.test.ts` (`WF-QTP-05`), `test/quotapus-cli.test.ts` (`WF-QTP-05`)
- **Connections:** `registry -> quotapus (file)`, `quotapus -> logs (file)`
- **Map view:** `batch`
- **Step commands:** `quotapus unreserved` -> step 1; `quotapus sync-activity` -> step 2

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `quotapus unreserved` / `/v1/unreserved-windows` | Add, list, or remove one-off unreserved calendar windows (`--start`, `--end` with timezone, `--reason`, ordered `--priority` selectors) | Validates timestamps, non-empty reason, and task selectors; persists atomically and fires schedule-change notification | Step 2 |
| 2 | `quotapus sync-activity` / `PUT /v1/activity/:machineId` | Extract trailing 4-week hour-truncated UTC timestamps from local histories (zero prompt text or file paths) and upload per machine | Persists per-machine snapshot without overwriting sibling machines and fires schedule-change notification | Step 3 |
| 3 | `quotapus serve` + `QuotapusExtension` seam | Resolve optional Pro extension (`QUOTAPUS_EXTENSION` > `@cmoniq-pro/quotapus-pro` > legacy package > `cmoniq-tools.json` `extensionEntry` > XDG pro dir) and start it with live config, limits, logger, `stateDir`, and schedule notifications | Starts automated planning cycle when present, or runs silently in Free Core mode when absent or disabled via `QUOTAPUS_EXTENSION=""` | Step 4 |
| 4 | Loaded extension → Shutdown cleanup | Plan batch tasks as in Steps 1-5 of `WF-QPP-01`, and invoke the extension cleanup callback on `SIGINT`/`SIGTERM` | Stops timers and schedule-change subscriptions cleanly without disrupting Free Core routes | Done |

- **Recovery & edge branches:**
  - **Invalid `windowOrder`, `fitSafetyFactor < 1`, empty selector, or missing timezone on timestamps:** Refused loudly naming the exact field and allowed values → fix input and rejoin Step 1.
  - **Installed or explicitly named extension fails to load, lacks `createQuotapusExtension()`, or throws during init:** Logs `WARNING:` (`quotapus.extension.failed` or `.invalid`) naming module and cause and continues serving in Free Core mode → repair extension or set `QUOTAPUS_EXTENSION=""`.
  - **Extension fails during a planning cycle:** Follow the recovery branches of `WF-QPP-01`.

---

## `WF-QTP-06` — Verify whether a task fits available quota before starting and recommend an alternative provider

- **Kind:** `cli`
- **Traces to:** `UC-QTP-003`, `UC-QTP-005`, `SRQ-QTP-034`, `SRQ-QTP-035`, `SRQ-QTP-036`
- **Actor & surfaces:** Developer, agent, `rattorney`, or `taskybara` · `POST /v1/usage/sessions`, `POST /v1/estimates/observations`, `GET /v1/estimates/calibration`, `POST /v1/fit`, and `quotapus fit` CLI
- **Trigger:** A caller is about to start a task on a provider and wants to verify whether live 5-hour and weekly quota can finish it (or pick another provider that can)
- **Interaction budget:** `1` `quotapus fit --json` or `POST /v1/fit` call before starting work; `0` manual interactions for passive observation recording
- **Success criterion:** `quotapus` estimates required weekly share from calibrated observed history (or direct `measuredWeeklyShare` / dual share+token cold-start priors / explicit `--room-estimate`), subtracts active leases and reserved shares, returns `verdict: "allow"` only when both `5h` and `week` windows cover `requiredShare = estimatedWeeklyShare * fitSafetyFactor`, and otherwise refuses fit or reports `unknown` while returning strictly fitting `recommendedAlternatives[]` in weekly-pressure-first order
- **Proof:** `test/quotapus-task-observations.test.ts` (`WF-QTP-06`), `test/quotapus-task-estimator.test.ts` (`WF-QTP-06`), `test/quotapus-fit.test.ts` (`WF-QTP-06`)
- **Connections:** `squirrelevant -> quotapus (http)`, `rattorney -> quotapus (http)`, `taskybara -> quotapus (cli)`, `quotapus -> logs (file)`
- **Map view:** `batch`
- **Step commands:** `quotapus fit` -> steps 3-4

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `squirrelevant` / caller → `POST /v1/usage/sessions` & `POST /v1/estimates/observations` | Record anonymized per-session token totals and completed task observations (`taskClass`, optional `project`, `sessionId`, `tokens`, `measuredWeeklyShare`) | Strictly allowlists non-sensitive numeric fields, joins matching `sessionId` token totals automatically, persists mode `0600` monthly JSONL under `<stateDir>/task-observations/`, and prunes expired months | Step 2 |
| 2 | `task-estimator` / `GET /v1/estimates/calibration` | Calibrate per-provider `tokensPerWeeklyPercent` from paired observations and non-reset `quota-history` segments (falling back to `config.json` bootstrap overrides or direct `measuredWeeklyShare` / dual cold-start size priors) | Computes `p75` weighted tokens (`1*in + 4*out + 0.1*cacheRead + 1.25*cacheWrite`, configurable) and honest `source` / `confidence` / `calibrationStatus` metadata | Step 3 |
| 3 | Caller → `quotapus fit` / `POST /v1/fit` | Evaluate task cost (`--task-class`, `--size`, `--tokens`, or `--room-estimate`) against preferred `--provider` and candidate `--subscriptions` | Applies `fitSafetyFactor` (default `1.05`), deducts active provider leases (`WF-QTP-04`) and caller `reservedShares`, and checks live `5h` (`weeklyEquivalentLeft`) and `week` remaining shares | Step 4 |
| 4 | Caller decision | Proceed when `verdict: "allow"`, or hold/switch to a ranked candidate from `recommendedAlternatives[]` when `verdict` is `"refuse_fit"` or `"unknown"` | Returns needed vs. remaining share, tight window (`5h`, `week`, `lease`, `unknown`), next reset time, and strictly fitting alternatives without exposing subscription keys | Done |

- **Recovery & edge branches:**
  - **Preferred provider lacks 5h/weekly room or holds an active lease by another service:** Returns `verdict: "refuse_fit"` (`canFinish: false`) naming tight window, needed vs. remaining share, and reset/expiry time, alongside fitting `recommendedAlternatives[]` → caller switches to a recommended provider or defers until reset.
  - **Explicit `--tokens` queried for an uncalibrated provider (no empirical calibration and no configured `tokensPerWeeklyPercent`), or live quota / `fiveHourMax` unknown:** Fails closed with `verdict: "unknown"` naming the missing field/calibration → caller supplies `--room-estimate`, configures `tokensPerWeeklyPercent`, or picks a calibrated fitting alternative.
  - **No `squirrelevant` or `rattorney` installed (standalone `quotapus`):** `--room-estimate` and dual share+token `--size S`/`M`/`L`/`XL` priors evaluate cleanly from live `GET /limits` with zero sibling calls and zero warnings → continues at Step 3.
  - **Invalid payload keys, negative numbers, or missing cost selector (`--task-class`/`--size`/`--tokens`/`--room-estimate`):** Refused loudly with HTTP `400` / CLI exit `2` → fix arguments and rejoin Step 1 or Step 3.

```mermaid
stateDiagram-v2
  [*] --> Estimating: POST /v1/fit or quotapus fit
  Estimating --> Unknown: Missing quota, fiveHourMax, or token calibration
  Estimating --> CheckingWindows: requiredShare = estimatedWeeklyShare * fitSafetyFactor
  CheckingWindows --> RefusedFit: Active lease conflict or requiredShare > 5h/week left
  CheckingWindows --> Allowed: Both 5h and week windows fit
  RefusedFit --> [*]: Return refuse_fit + fitting recommendedAlternatives[]
  Unknown --> [*]: Return unknown + fitting recommendedAlternatives[]
  Allowed --> [*]: Return allow + headroom
```

---

## `WF-QTP-07` — Initialize, check, diagnose, update, manage telemetry, and cleanly uninstall quotapus

- **Kind:** `cli`
- **Traces to:** `UC-QTP-004`, `UC-QTP-006`, `SRQ-QTP-005`, `SRQ-QTP-007`, `SRQ-QTP-009`, `SRQ-QTP-017`, `SRQ-QTP-018`, `SRQ-QTP-026`
- **Actor & surfaces:** Developer or agent · `quotapus init`, `quotapus check`, `quotapus doctor`, `quotapus update`, `quotapus telemetry`, `quotapus feedback`, `quotapus uninstall`, `cmoniq-tools.json`, and `systemd --user`
- **Trigger:** Installing `quotapus` on a machine, checking config/key/auth readiness before serving, diagnosing drift or quota freshness, updating, managing optional telemetry, or uninstalling
- **Interaction budget:** `1` preview + `1` `--yes` confirmation on `init`; `1` command each for `check`, `doctor`, `update`, `telemetry`/`feedback`, or `uninstall`
- **Success criterion:** `init --yes` writes starter `config.json` (preserving existing config unless `--force`), registers `tools.quotapus`, and installs bundled skills; `check` verifies config, bind/token auth rules, and key resolution without printing secrets; `doctor --json` verifies all checks including `quota-freshness`, `rizzstructions`, and `telemetry`; `uninstall` removes managed skills, timers, and registry entry without deleting `config.json` unless `--purge` is passed
- **Proof:** `test/quotapus-lifecycle.test.ts` (`WF-QTP-07`), `test/telemetry-cli.test.ts` (`WF-QTP-07`), `test/quotapus-unit.test.ts` (`WF-QTP-07`), `test/systemd-unit-owner.test.ts` (`WF-QTP-07`), `test/quotapus-sync-quota-install.test.ts` (`WF-QTP-07`)
- **Connections:** `registry -> quotapus (file)`, `wotter -> quotapus (cli)`, `wotter -> quotapus (http)`, `quotapus -> logs (file)`
- **Map view:** `ops`
- **Step commands:** `quotapus init` -> step 1; `quotapus check` -> step 2; `quotapus doctor` -> step 3; `quotapus update` -> step 4; `quotapus uninstall` -> step 5

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `quotapus init [--yes] [--json]` | Preview safely without `--yes`, then initialize starter `config.json`, register `tools.quotapus`, and install bundled skills via `rizzler` | Preserves existing `config.json` unless `--force`, keeps any recorded `serviceOwner` unit, and prints structured JSON on `stdout` | Step 2 |
| 2 | `quotapus check` + `systemd --user` / `quotapus serve` | Validate `config.json`, loopback vs. fail-closed non-loopback `QUOTAPUS_API_TOKEN` (>= 16 chars), and `lockodile` key resolution before starting the daemon | Confirms startup readiness without printing secret values; starts via `systemctl --user` when `serviceOwner` names a unit | Step 3 |
| 3 | `quotapus doctor --json` | Inspect `config`, `secret`, `registry`, `skills`, `quota-freshness`, `rizzstructions`, and `telemetry` status read-only | Exits `0` when all required checks pass, or exits `1` naming exact `remediation` commands for each failed check | Step 4 |
| 4 | `quotapus update --json`, `telemetry`, `feedback` | Refresh `tools.quotapus` and bundled skills from active config without overwriting `config.json`, and optionally inspect/configure default-off telemetry or redacted feedback | Sends zero network requests while `dailyPulse` is `false`; updates registry models and skills cleanly | Step 5 |
| 5 | `quotapus uninstall [--purge] --json` | Remove bundled skills, managed `sync-quota` timer and passive hook wiring, and unregister `tools.quotapus` | Preserves `config.json`, log archives, and custom user settings unless `--purge` is passed (which also removes `config.json` and clears `installId` when last Cmoniq tool) | Done |

- **Recovery & edge branches:**
  - **`quotapus init` invoked without `--yes`:** Refuses cleanly (`exit 1`) without writing to disk and prints exact `wayOut` command → re-run with `--yes` at Step 1.
  - **Broken config, unreadable `lockodile` secret, or non-loopback bind without `>= 16`-char `QUOTAPUS_API_TOKEN`:** `quotapus check` and `quotapus serve` refuse loudly naming the exact cause without leaking credentials → fix config/secret and rejoin Step 2.
  - **`quotapus doctor --json` reports stale snapshots (> 30m), drifted skills, or invalid config:** Exits `1` naming each failed check and exact repair command (`quotapus update`, `quotapus sync-quota`, etc.) → run repair and rejoin Step 3.
