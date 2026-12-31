<!-- generated: public-kit.docs-breadcrumb -->
<p align="left">
  <img src="../assets/icon.svg" alt="quotapus" width="28" height="28" align="absmiddle" />
  &nbsp;&nbsp;
  <a href="../README.md">README</a> &nbsp;/&nbsp; <a href="quickstart.md">Quickstart</a> &nbsp;/&nbsp; <strong>Technical Reference</strong> &nbsp;/&nbsp; <a href="../llms.txt"><code>llms.txt</code></a>
</p>
<!-- /generated -->

# quotapus Technical Reference

Complete CLI commands, loopback HTTP routes, hot-reloading JSON configuration, lockodile secret resolution, optional Pro extension seam, and structured `cmon-logging` archives for `@cmoniq/cmoniq-quotapus`.

<!-- generated: public-kit.reference-jump -->
> **Jump to:** [CLI Commands](#cli-commands) · [HTTP Routes](#http-routes) · [Configuration & Hot Reload](#configuration--hot-reload) · [Subscription Keys & Providers](#subscription-keys--providers) · [Running as a User Service](#running-as-a-user-service) · [Extension Seam & Structured Logs](#extension-seam--structured-logs)
<!-- /generated -->

---

## CLI Commands

```text
quotapus <command> [options]
```

| Command | Flags | Description |
| :--- | :--- | :--- |
| `quotapus serve` | `[--config <path>]` | Start the loopback HTTP server (`127.0.0.1`), watch config for hot reloads, and load any installed extension |
| `quotapus check` | `[--config <path>]` | Validate the JSON config and resolve the active provider's subscription key without starting the server |
| `quotapus limits` | `[--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]` | Query `GET /limits` for live subscription room (`weeklyEquivalentLeft`, `fitSafetyFactor`, and compact `Recommended now:` footer) or `GET /v1/limits/history` (`--history`, plus `--summary` for per-pool observed burn rate, projected unused room at reset, and depletion estimates) on the local or remote (`QUOTAPUS_REMOTE_URL` or `~/.config/quotapus/remote.env`) gateway (`quotapus limits` never reads keys directly) |
| `quotapus advise` | `[dismiss] [--config <path>] [--subscription <id>...] [--all-pools] [--json]` | Query `GET /v1/advise` to rank eligible coding subscription pools by weekly expiration pressure (with bounded confidence-weighted pace adjustment from recorded quota history and `drainStartAt`/`drainNow` weekly drain timing when `fiveHourMax` is configured). Pass repeated `--subscription <id>` flags to rank an explicit subset without falling back to unlisted subscriptions or modifying machine-wide `rizzstructions` advice; use `quotapus advise dismiss [--subscription <id\|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear]` to snooze or clear in-chat switch nudges |
| `quotapus fit` | `[--provider <subId>] [--subscriptions <id>...] [--task-class <class>] [--project <name>] [--size <S\|M\|L\|XL>] [--tokens <n>] [--room-estimate <share>] [--safety-factor <n>] [--all-pools] [--config <path>] [--json]` | Evaluate pre-start quota fit via `POST /v1/fit` using calibrated historical observations, dual share+token cold-start size priors, or explicit `--tokens` / `--room-estimate`, deducting active provider leases and returning `allow`, `refuse_fit`, or `unknown` plus ranked fitting `recommendedAlternatives[]` |
| `quotapus unreserved` | `add\|list\|remove [...]` | Create, list, or delete one-off unreserved calendar windows (`--start`, `--end`, `--reason`, repeatable `--priority <selector>`) against the local or remote gateway |
| `quotapus sync-activity` | `[--machine <id>] [--subscription <id>] [--json]` | Extract hour-truncated local OpenCode/Claude timestamps (last 4 weeks, no text or paths) and upload them via `PUT /v1/activity/:machineId` |
| `quotapus sync-quota` | `[install\|uninstall] [--provider <google\|openai>...] [--from-stdin] [--subscription <id>] [--machine <id>] [--config <path>] [--dry-run] [--json]` | Auto-detect installed local workstation CLIs (`agy usage --json`, `codex app-server` `account/rateLimits/read`), skipping absent CLIs unless `--provider` is explicit, or ingest a normalized allowlisted quota snapshot JSON object from `stdin` (`--from-stdin [--subscription <id>]`, e.g. piped from `ide-adapter quota ingest`) and upload via `PUT /v1/limits/:subscription`; use `sync-quota install --yes [--interval <1..60>] [--env-file <path>]` and `sync-quota uninstall` to manage a reversible periodic timer (`systemd --user` on Linux/WSL, `launchd` on macOS) |
| `quotapus init` | `[--config <path>] [--yes] [--force] [--json]` | Write starter `config.json` (when absent or `--force`), register `tools.quotapus` in `cmoniq-tools.json`, and install bundled skills (refuses without `--yes`) |
| `quotapus update` | `[--config <path>] [--json]` | Refresh `tools.quotapus` in `cmoniq-tools.json` and bundled skills from the active config without overwriting `config.json` |
| `quotapus doctor` | `[--config <path>] [--json]` | Verify config validity, active subscription key resolution, `tools.quotapus` registry entry, bundled skills, `quota-freshness` (30-minute threshold, detected CLIs, and active/enabled Linux `systemd --user` sync timer state), and local `rizzstructions` reachability |
| `quotapus uninstall` | `[--config <path>] [--purge] [--json]` | Remove bundled skills, any quotapus-managed `sync-quota` timer, and unregister `tools.quotapus` from `cmoniq-tools.json` while keeping `config.json` and log archives intact unless `--purge` is passed |
| `quotapus telemetry` | `[status\|preview\|enable\|mute\|disable\|reset-id] [--json]` | Inspect, preview, enable, mute, disable, or rotate optional anonymous telemetry (`dailyPulse` defaults to off) |
| `quotapus feedback` | `[--rating 1-5] [--category <cat>] [--summary <text>] [--origin human\|agent_assisted] [--dry-run\|--send] [--json]` | Preview (default) or send redacted voluntary product feedback |
| `quotapus version` | — | Print the package version from `package.json` (`--version` also supported) |
| `quotapus help` | — | Print root or command-level usage (`--help` / `-h` supported at every level) |

### Config Path & Remote Target Resolution

Config path (for `serve`, `check`, lifecycle commands, and local fallback):
1. `--config <path>` (or `--config=<path>`)
2. `$QUOTAPUS_CONFIG` environment variable
3. `$XDG_CONFIG_HOME/quotapus/config.json` (defaults to `~/.config/quotapus/config.json`)

Remote gateway target (for `limits`, `advise`, `unreserved`, `sync-activity`, and `sync-quota` when `--config` is not passed):
1. `$QUOTAPUS_REMOTE_URL` environment variable (pass `QUOTAPUS_REMOTE_URL=""` to opt out and force local loopback)
2. `$XDG_CONFIG_HOME/quotapus/remote.env` (defaults to `~/.config/quotapus/remote.env`, supplying `QUOTAPUS_REMOTE_URL` and optional `QUOTAPUS_API_TOKEN`)
3. Local loopback `http://127.0.0.1:<port>` from the resolved `config.json`

### Exit Codes

| Exit code | Meaning |
| :--- | :--- |
| `0` | Success (result on `stdout`, operational notes on `stderr`) |
| `1` | Runtime refusal or failure (unreadable/invalid config, unreadable secret reference, gateway unreachable) |
| `2` | Invalid CLI usage (unknown command or unknown flag) |

---

## HTTP Routes

`quotapus serve` binds to `127.0.0.1:<port>` by default. Setting `bindHost` in config or `QUOTAPUS_HOST` to a non-loopback address requires `QUOTAPUS_API_TOKEN` (>= 16 characters) at startup and enforces `Authorization: Bearer` on every route except `GET /health`. The server refuses such a bind outright when the token is missing or shorter than 16 characters — the command line and a program that starts the server itself are both refused.

| Route | Purpose |
| :--- | :--- |
| `POST /v1/chat/completions` | OpenAI-compatible chat completion proxy for direct tool calls; requires `model` in `allowedModels` and accepts an optional `caller` label for logs (legacy `tool` field is read as `caller`) |
| `GET /v1/models` | Returns the OpenAI-style model list currently allowed by live configuration without calling any provider |
| `GET /limits` | Returns the room left across every tracked and reported subscription window (`shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, `resetAt`, `readAt`, `status`, `source`) plus `fitSafetyFactor`, marking stale or past-reset windows as `state: "unknown"` with the explicit reason |
| `GET /v1/advise` · `POST/DELETE /v1/advise/dismiss` | Ranks eligible subscription pools for manual tasks (`weekly-pressure-first`, excluding exhausted, unknown, stale, rate-limited, and non-coding media pools by default; supports `?subscription=<id>`, `?subscriptions=<id1,id2>`, and `?allPools=1`), reports weekly `drain` timing (`drainStartAt` / `drainNow` or `status: "unknown"` with missing-field reason), persists or clears auto-expiring nudge dismissals, and evaluates/publishes unfiltered `quotapus/quota-advice` contributions to local `rizzstructions` (`SRQ-QTP-025`) |
| `GET /v1/leases` · `GET/POST/DELETE /v1/leases/:subscription` · `POST /v1/leases/:subscription/(acquire\|renew\|release)` | Atomic exclusive per-subscription provider run leases (`holder`, bounded `ttlSeconds` default `1..3600`, returning opaque `leaseToken` + `expiresAt`, `409` on conflict naming holder and expiry, token-verified renew/release with `403` on mismatch, auto-expiry, persisted across restarts in `<stateDir>/provider-leases.json` mode `0600`) |
| `POST /v1/usage/sessions` · `POST /v1/estimates/observations` · `GET /v1/estimates/calibration` · `POST /v1/fit` | Strictly allowlisted anonymized session token totals (e.g., from `squirrelevant`), completed task cost observations with `sessionId` joining (`<stateDir>/task-observations/<YYYY-MM>.jsonl`, mode `0600`), empirical calibration diagnostics, and pre-start quota-fit evaluation with ranked fitting `recommendedAlternatives[]` (`SRQ-QTP-034..036`) |
| `GET /v1/limits/:subscription` · `PUT /v1/limits/:subscription` | Inspect or ingest normalized provider quota snapshots (strict key allowlist, persisted atomically under `<stateDir>/quota-snapshots/`, appended to `<stateDir>/quota-history/<YYYY-MM>.jsonl` on change or 15-minute heartbeat, and logged as `quotapus.quota.recorded`) |
| `GET /v1/limits/history` | Query chronological recorded quota history with optional `?subscription=<id>&since=<iso>&until=<iso>&limit=<n>&summary=1` filters (adding `summary=1` computes per-pool observed burn rate, required pace, projected unused share at reset, and depletion time across non-reset segments) |
| `GET /v1/unreserved-windows` · `POST /v1/unreserved-windows` · `DELETE /v1/unreserved-windows/:id` | List, add, or remove one-off unreserved calendar windows with ordered `priorities` selectors; mutations trigger immediate debounced replanning |
| `GET /v1/activity` · `PUT /v1/activity/:machineId` | Inspect or upload per-machine hour-truncated UTC developer-activity timestamps (last 4 weeks only) |
| `GET /health` | Returns `200 OK` while the gateway is running (unauthenticated for container healthchecks) |

### Refusals and Upstream Errors

Local guardrails refuse invalid requests **before** calling the upstream provider (`kind: "refused"`):

- `model_not_allowed` — requested model is not listed in `allowedModels`
- `bad_request` — request is missing `model` or is malformed
- `tools_not_supported` — request carries `tools`, `functions`, or `tool_choice` (direct tool calls only)

Upstream provider failures map to four explicit error kinds:

| Error kind | HTTP status | Meaning |
| :--- | :--- | :--- |
| `limit_reached` | `429` | Provider reported quota exhausted (HTTP 429 or provider code `2056` inside HTTP 200) |
| `upstream_unreachable` | `502` | Network failure or exceeded `upstream.timeoutSeconds` |
| `upstream_refused` | `502` | Provider rejected the subscription key |
| `bad_upstream_answer` | `502` | Upstream response did not conform to the expected protocol |

---

## Configuration & Hot Reload

Schema of `~/.config/quotapus/config.json` (shipped template in `config/default.json`):

```json
{
  "port": 8791,
  "upstream": {
    "baseUrl": "https://api.minimax.io/v1",
    "provider": "minimax",
    "timeoutSeconds": 120
  },
  "allowedModels": ["minimax-m3.1-flash"],
  "subscriptionKeys": {
    "minimax": "env://MINIMAX_API_KEY"
  }
}
```

| Field | Required | Description |
| :--- | :--- | :--- |
| `port` | Yes | Loopback TCP port (`1`–`65535`) |
| `upstream.baseUrl` | Yes | OpenAI-compatible provider base URL (`http://` or `https://`) |
| `upstream.provider` | Yes | Lowercase provider identifier matching a key in `subscriptionKeys` |
| `upstream.timeoutSeconds` | No | Per-call upstream timeout in seconds (default `120`) |
| `allowedModels` | Yes | Non-empty list of model names allowed through the gateway |
| `subscriptionKeys` | Yes | Map of provider names to `@cmoniq/cmoniq-lockodile` secret references |
| `batchRooms` | No | Optional per-subscription `fiveHourMax` (`(0, 1]`), `room` group name, and explicit `windowOrder` (`"latest-first"` default, `"earliest-first"`, or `"immediate"`) used by **quotapus Pro** |
| `fiveHourMax` | No | Optional map of `"<subscription>"` or `"<subscription>/<pool>"` to a share in `(0, 1]` (validated fail-closed at startup; attaches `fiveHourMax` and `weeklyEquivalentLeft` on `GET /limits` and feeds `drainStartAt`/`drainNow` advice regardless of `batchRooms`) |
| `providerLeases` | No | Optional `{ minTtlSeconds?, maxTtlSeconds? }` bounds (default `1` to `3600` seconds) for exclusive `/v1/leases/:subscription` provider run leases |
| `taskEstimation` | No | Optional task cost estimation settings: `tokenWeights` (default `1*in + 4*out + 0.1*cacheRead + 1.25*cacheWrite`), `providerTokenWeights`, `sizePriors` (`S`/`M`/`L`/`XL` dual `{ weightedTokens, weeklyShare }` defaults), `tokensPerWeeklyPercent` bootstrap overrides, `quantile` (default `0.75`), `minSamples` (default `5`), and `retentionDays` (default `90`) |
| `bindHost` | No | Optional listen interface (default `127.0.0.1`; `QUOTAPUS_HOST` takes precedence). Non-loopback binds require `QUOTAPUS_API_TOKEN` (>= 16 chars) |
| `fitSafetyFactor` | No | Multiplier (`>= 1`, default `1.05`) applied to task `roomEstimate` during quota fit checks |
| `batchPriorities` | No | Optional ordered list of task selectors (`{ chain?, project?, model?, taskId? }` or `all`) used to sort normal batch planning before `createdAt` tie-breaking |
| `stateDir` | No | Optional directory for persisting `unreserved-windows.json`, per-machine `activity/*.json` snapshots, latest `quota-snapshots/*.json`, and monthly `quota-history/<YYYY-MM>.jsonl` archives (`QUOTAPUS_STATE_DIR` takes precedence; defaults to `$XDG_STATE_HOME/quotapus`) |

- **Live reload:** `ConfigHolder` watches the config directory (200 ms debounce). Valid changes apply immediately to subsequent requests and update the served model list in `~/.config/cmoniq/cmoniq-tools.json`. Invalid reloads are logged as refusals while the previous valid configuration continues serving.
- See [Served Models](served-models.md) for details on `GET /v1/models` and the `cmoniq-tools.json` registry fallback.

---

## Subscription Keys & Providers

Only `quotapus serve` (and `quotapus check`) resolves secret references via `@cmoniq/cmoniq-lockodile`. Resolved values are placed solely in upstream `Authorization` headers and never written to HTTP responses, logs, or refusal messages.

| Reference scheme | Source |
| :--- | :--- |
| `env://NAME` | Environment variable `NAME` |
| `file://PATH` | Local file readable by owner only (mode `600`) |
| `sops://PATH#KEY` | SOPS-encrypted file |

### Subscription Room Tracking (`GET /limits` & Multi-Provider Recording)

- **MiniMax:** Calls `GET {baseUrl}/token_plan/remains` with the resolved bearer token and parses `model_remains` for both 5-hour (`current_interval_*`) and weekly (`current_weekly_*`) windows (`shareLeft`, `resetAt`, `status`, plus `used`/`left`/`total` when count-limited). Known polls are also recorded into `quota-snapshots/` and `quota-history/`. If an upstream response changes shape, the window becomes `unknown` with the discovered field names as diagnostic evidence.
- **Google (Antigravity) & OpenAI (Codex):** Run `quotapus sync-quota` on a developer workstation — or install a reversible periodic schedule with `quotapus sync-quota install --yes [--interval 10]` (writes a `systemd --user` timer on Linux/WSL or a `launchd` LaunchAgent on macOS, auto-detecting `~/.config/quotapus/remote.env`) — to read installed `agy usage --json` and `codex -s read-only -a never app-server` (`account/rateLimits/read`) CLIs, skip absent CLIs cleanly, and push normalized windows to `PUT /v1/limits/google` and `PUT /v1/limits/openai`.
- **Passive stdin snapshots (`--from-stdin`) & IDE streams:** `quotapus` stays strictly agentic-IDE agnostic and ingests normalized allowlisted snapshot JSON via `quotapus sync-quota --from-stdin [--subscription <id>]` or `PUT /v1/limits/:subscription` (rejecting raw IDE fields such as `cwd`, `workspace`, or `transcript_path`). For Claude Code `statusLine` or headless `stream-json` ingestion and `~/.claude/settings.json` wiring, use `ide-adapter`:
  ```bash
  # Wire Claude Code's statusLine (migrates legacy quotapus statusLine automatically; preserves custom user scripts)
  ide-adapter quota wire --ide claude-code

  # Or pipe headless Claude stream-json through ide-adapter into quotapus
  claude -p --output-format stream-json "..." | ide-adapter quota ingest --ide claude-code --format stream-json
  ```
  **Migration from retired flags:** `--from-claude-statusline`, `--from-claude-stream-json`, `--print-status`, and `sync-quota install --claude-statusline` were moved to `ide-adapter quota` and now exit `2` with the exact replacement command. Run `ide-adapter quota wire --ide claude-code` to migrate an existing `~/.claude/settings.json` `statusLine` entry in place.
- **Honest staleness & resets:** Reported snapshots older than 24 hours become `state: "unknown"`. Individual windows whose `resetAt <= now` become `state: "unknown"` with an explicit reason while still-valid sibling windows (such as a weekly bucket) remain `state: "known"`. Subscriptions with no reported snapshot yet remain `state: "unknown"` with the reason.

### Subscription-Advice Contribution (`quotapus/quota-advice`, `SRQ-QTP-025`)

`quotapus` is the **sole owner** of subscription-switch advice policy and wording (provider mapping, model overrides, 30-minute freshness, `1.25x` urgency margin, reset expiry, global/subscription/pool dismissals, disabled-owner handling, once-per-target revision cadence, and the three-form templates compiled into `rizzplay/quotapus.json` under `ref: "quotapus/quota-advice"`, `wireId: "quota-advice"`). `rizzstructions` holds only generic advice delivery state and remains fully functional standalone when `quotapus` is absent.

- **Contract-v1 publication (`contributionContract: 1`):** When local `rizzstructions` advertises `contributionContract: 1` in `service.json`, `quotapus` evaluates its policy and publishes only the active or withdrawn `quotapus/quota-advice` contribution envelope to `POST /state` (`scope: "machine"`, `contribute`), persisting monotonic revisions under `<stateDir>/quota-advice-contribution-state.json` (mode `0600`).
- **Legacy fallback:** When talking to older `rizzstructions` services whose `service.json` omits `contributionContract: 1`, `quotapus` falls back fail-open to `POST /state` (`scope: "machine"`, `namespace: "quota-advice"`).
- **Native decision record:** See [quota-advice-native-decision.md](quota-advice-native-decision.md) for boundary tables, observable quota facts for suppressed versus actionable tips, and the note that later independent comparison does not constrain the native implementation.

---

## Running as a User Service

On Linux workstations with `systemd --user`, you can run `quotapus serve` automatically with your login session:

```ini
[Unit]
Description=quotapus - local subscription room and model gateway
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/env node /path/to/quotapus/dist/src/cli.js serve --config %h/.config/quotapus/config.json
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Then name the unit as the service owner in `~/.config/cmoniq/cmoniq-tools.json`, so that `wotter` and the messages of quotapus ask systemd instead of starting a second server:

```json
"serviceOwner": { "kind": "systemd-user", "unit": "quotapus.service" }
```

The field belongs under `tools.quotapus`. `quotapus init` records `{ "kind": "tool" }` when no owner is named, and keeps a unit that is. Start, restart and stop a service with a unit through `systemctl --user`, never with a second `quotapus serve`.

Run `quotapus check --config ~/.config/quotapus/config.json` before enabling or restarting the unit so broken config or unreadable secret references fail loudly up front.

---

## Extension Seam & Structured Logs

### Optional Extension Seam (`QUOTAPUS_EXTENSION`)

When `quotapus serve` starts, `loadQuotapusExtension()` checks for an optional extension exporting `createQuotapusExtension()`:

- **Precedence:** explicit argument > `QUOTAPUS_EXTENSION` env var > `@cmoniq-pro/quotapus-pro` > legacy `@cmoniq/cmoniq-quotapus-pro` > existing absolute `tools["quotapus-pro"].extensionEntry` in `cmoniq-tools.json` > existing entry in `$XDG_DATA_HOME/cmoniq/pro/quotapus-pro/` (`package.json` `main` or `dist/src/index.js`, defaulting to `~/.local/share/cmoniq/pro/quotapus-pro/`).
- **Silent absence:** if the package is not installed, Free Core runs cleanly with zero warnings or background loops.
- **Explicit disable:** set `QUOTAPUS_EXTENSION=""` to skip extension loading (and all fallbacks) even if installed.
- **Broken extension:** logs `WARNING:` (`quotapus.extension.failed` or `quotapus.extension.invalid`) and continues serving in Free Core mode.

### Structured Run Archives

Every run writes correlated archives via `@cmoniq/cmoniq-logging` under `$CMON_LOG_DIR` or `~/.local/state/cmon-logging/quotapus/`:

- **Per-call outcome lines:** `quotapus.call.answered`, `quotapus.call.refused`, and `quotapus.call.failed` include `caller`, `model`, `prompt_tokens`, `completion_tokens`, `status`, `reason`, and `duration_ms`.
- **Lifecycle lines:** `quotapus.run.started`, `quotapus.config.read`, `quotapus.key.read`, `quotapus.extension.loaded`, and `quotapus.run.finished` (with `outcome`, `exit_code`, `duration_ms`, `warnings`, `errors`).
- **Uniform refusals:** `REFUSED:` and `ERROR:` log at `ERROR` and exit non-zero; every refusal prints the verdict, the cause with concrete values, and the recovery command.

<!-- generated: public-kit.docs-footer -->
---

<p align="center">
  <a href="quickstart.md">&larr; Back to Quickstart</a> &nbsp;&middot;&nbsp; <a href="../README.md">README</a>
  <br /><br />
  <img src="../assets/cmoniq-wordmark.svg" alt="Cmoniq" height="20" />
</p>
<!-- /generated -->
