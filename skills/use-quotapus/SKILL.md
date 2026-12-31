---
name: "use-quotapus"
description: "Operate the quotapus loopback model gateway and subscription-room tracker via its CLI: initialize, update, diagnose, and uninstall the installation, validate config and lockodile secret references with check, inspect live subscription room with limits, and serve allowed models on loopback."
license: "Apache-2.0"
---

# Using `quotapus`

## What `quotapus` is

`quotapus` is a local loopback (`127.0.0.1:8791`) OpenAI-compatible model gateway and subscription-room tracker for engineering tools running outside interactive agent sessions. It holds subscription key references (`sops://`, `env://`, `file://`) through `@cmoniq/cmoniq-lockodile`, enforces an `allowedModels` allowlist, reports remaining 5-hour and weekly subscription room, and logs structured per-call outcomes through `@cmoniq/cmoniq-logging`.

## Lifecycle commands

Pass `--json` to lifecycle commands when running from an agent so machine-readable JSON stays on `stdout` and diagnostics stay on `stderr`.

```bash
quotapus init [--config <path>] [--yes] [--force] [--json]
quotapus update [--config <path>] [--json]
quotapus doctor [--config <path>] [--json]
quotapus uninstall [--config <path>] [--purge] [--json]
```

- **`init`**: without `--yes`, refuses safely (exit `1`) and prints the exact `wayOut` command without modifying disk. With `--yes`, writes the starter `config.json` (preserving an existing file unless `--force` is passed), registers `tools.quotapus` in `~/.config/cmoniq/cmoniq-tools.json`, and installs bundled skills through `rizzler`.
- **`update`**: validates the active `config.json`, refreshes `tools.quotapus` (including served `models`) in `cmoniq-tools.json`, and refreshes installed skills without overwriting `config.json`.
- **`doctor`**: read-only diagnostic check covering `config`, `secret` (active provider key resolution), `registry`, `skills` drift, `quota-freshness` (local snapshot freshness vs. 30-minute window, detected CLIs, and active/enabled Linux `systemd --user` sync timer state), and `rizzstructions` reachability. Exits `1` when any required check fails and gives the exact `remediation` command.
- **`uninstall`**: removes rizzler-managed skills, rizzplays, and any quotapus-managed `sync-quota` timer, unregisters `tools.quotapus` from `cmoniq-tools.json`, and leaves `config.json` and log archives untouched unless `--purge` is passed (which also deletes `config.json`).

> [!WARNING]
>
> **Verify scope before mutating quotapus config, unreserved list, or quota sync**: Before mutating quotapus (unreserved add/remove, sync-quota install, init --yes, uninstall): preview first, preserve loopback/auth boundaries, omit --purge unless requested, and verify with quotapus check.

## Serving, checking, and inspecting limits

```bash
quotapus serve [--config <path>]
quotapus check [--config <path>]
quotapus limits [--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]
quotapus advise [--config <path>] [--subscription <id>...] [--all-pools] [--json]
quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear] [--json]
quotapus fit [--provider <subId>] [--subscriptions <id>...] [--task-class <class>] [--project <name>] [--size <S|M|L|XL>] [--tokens <n>] [--room-estimate <share>] [--safety-factor <n>] [--all-pools] [--config <path>] [--json]
quotapus unreserved add --start <iso> --end <iso> --reason "<text>" --priority <selector> [--priority ...] [--json]
quotapus unreserved list [--json]
quotapus unreserved remove <id> [--json]
quotapus sync-activity [--machine <id>] [--subscription <id>] [--json]
quotapus sync-quota [--provider <google|openai>...] [--from-stdin] [--subscription <id>] [--machine <id>] [--dry-run] [--json]
quotapus sync-quota install [--yes] [--interval <minutes>] [--env-file <path>] [--config <path>] [--json]
quotapus sync-quota uninstall [--json]
```

- **`serve`**: starts the HTTP gateway on `127.0.0.1:<port>` by default (or `bindHost` / `QUOTAPUS_HOST` with fail-closed `QUOTAPUS_API_TOKEN` >= 16 chars), watches `config.json` for hot reloads (200 ms debounce), syncs served models to `cmoniq-tools.json`, and loads any installed Pro extension unless `QUOTAPUS_EXTENSION=""` is set. When `tools.quotapus.serviceOwner` in the tools registry names a systemd user unit, use `systemctl --user start|restart|stop <unit>`, never a second `quotapus serve`.
- **`check`**: validates `config.json` and verifies that the active provider's secret reference resolves without starting the server or printing the secret value.
- **`limits`**: queries `GET /limits` on the local or remote (`QUOTAPUS_REMOTE_URL` + `QUOTAPUS_API_TOKEN`, falling back to `~/.config/quotapus/remote.env` when `--config` is not passed) gateway to report each tracked subscription window (`shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, `resetAt`, `readAt`, `status`) and `fitSafetyFactor`, or `state: "unknown"` with its reason, ending with a compact `Recommended now:` summary. Pass `--history` (with optional `--summary`, `--subscription`, `--since`, `--until`, `--limit`) to inspect recorded JSONL quota history or burn-rate & projected-waste analytics via `GET /v1/limits/history`. `quotapus limits` never reads subscription keys directly.
- **`advise`**: queries `GET /v1/advise` to rank eligible coding subscription pools for manual tasks by weekly expiration pressure — applying a bounded confidence-weighted pace adjustment from recorded quota history when available and attaching weekly `drain` timing (`drainStartAt` / `drainNow` when `fiveHourMax` and weekly reset are known) — and mirrors unfiltered advice to local `rizzstructions` for in-chat switch nudges. Pass `--all-pools` to include media pools or repeated `--subscription <id>` flags (`?subscriptions=a,b`) to rank an explicit subset without falling back to unlisted subscriptions or updating `rizzstructions`. Run `quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear]` to snooze or resume in-chat switch nudges.
- **`fit`**: queries `POST /v1/fit` to check whether a task (`--task-class`, `--size S|M|L|XL`, `--tokens`, or `--room-estimate`) can finish within live 5-hour (`weeklyEquivalentLeft`) and weekly remaining quota on a preferred `--provider` (accounting for `fitSafetyFactor` and active provider leases), returning `allow`, `refuse_fit`, or `unknown` alongside strictly fitting `recommendedAlternatives[]` in weekly-pressure-first order.
- **`unreserved`**: creates, lists, or removes one-off unreserved calendar windows with ordered `priorities` selectors (`chain:<name>`, `project:<name>`, `model:<name>`, `task:<id>`, `all`, or comma-combined criteria); mutations trigger an immediate debounced room-planning pass.
- **`sync-activity`**: pushes hour-truncated UTC timestamps from local OpenCode/Claude histories (last 4 weeks, no prompt text or file paths) to `PUT /v1/activity/:machineId` so multi-machine subscriptions share one global activity union.
- **`sync-quota`**: auto-detects installed local workstation CLIs (`agy usage --json` for Google Antigravity, `codex app-server` `account/rateLimits/read` for OpenAI Codex) and skips absent binaries cleanly unless `--provider` is passed explicitly, or ingests a normalized allowlisted quota snapshot JSON object from `stdin` (`--from-stdin [--subscription <id>]`, e.g. piped from `ide-adapter quota ingest`), pushing normalized windows to `PUT /v1/limits/:subscription` and refreshing local `rizzstructions` advice. Use `quotapus sync-quota install --yes [--interval <1..60>]` to install a reversible periodic timer (`systemd --user` on Linux/WSL or `launchd` on macOS); remove it with `quotapus sync-quota uninstall` (also cleaned automatically by `quotapus uninstall`). For IDE-specific `statusLine` wiring or stream parsers (such as Claude Code), use `ide-adapter quota wire|unwire|status|ingest`.

Exit codes: `0` on success, `1` on config/secret refusal, failing `doctor` check, or unreachable gateway, and `2` on unknown command or flag.

## Configuration, secrets, and HTTP surface

Config path resolution order: `--config <path>` → `QUOTAPUS_CONFIG` → `~/.config/quotapus/config.json`.

- **HTTP routes**: `POST /v1/chat/completions` (enforces `allowedModels`; refuses `tools`/`functions`/`tool_choice`), `GET /v1/models` (live allowed model list without calling upstream), `GET /limits` (merges live API and reported snapshots with `fiveHourMax`, `weeklyEquivalentLeft`, staleness/reset honesty, and `fitSafetyFactor`), `GET /v1/advise` (supports `?subscription`, `?subscriptions`, `?allPools`, and weekly `drain` timing), `POST/DELETE /v1/advise/dismiss`, `POST /v1/fit` (pre-start task quota-fit gate & fitting alternatives), `POST /v1/usage/sessions`, `POST /v1/estimates/observations`, `GET /v1/estimates/calibration`, `GET/POST/DELETE /v1/leases/:subscription` and `POST /v1/leases/:subscription/(acquire|renew|release)` (exclusive per-subscription provider run leases persisted across restarts), `GET/PUT /v1/limits/:subscription`, `GET /v1/limits/history`, `GET/POST/DELETE /v1/unreserved-windows`, `GET/PUT /v1/activity`, and `GET /health`. Non-loopback binds (`bindHost` / `QUOTAPUS_HOST`) require `QUOTAPUS_API_TOKEN` (>= 16 chars) and authenticate every route except `/health`; a bind without such a token is refused, whoever starts the server.
- **Planning and state options**: configure optional `fiveHourMax` (`"<subscription>"` or `"<subscription>/<pool>"` in `(0, 1]`), `providerLeases` (`{ minTtlSeconds?, maxTtlSeconds? }`, default `1..3600`), `taskEstimation` (`tokenWeights`, `providerTokenWeights`, `sizePriors`, `tokensPerWeeklyPercent`, `quantile`, `minSamples`, `retentionDays`), `fitSafetyFactor` (default `1.05`), global `batchPriorities`, and `stateDir` (`QUOTAPUS_STATE_DIR` overrides) for persisting unreserved windows, per-machine activity snapshots, latest multi-provider quota snapshots (`quota-snapshots/`), append-only monthly JSONL quota history (`quota-history/`), anonymized task observations (`task-observations/`), and active provider run leases (`provider-leases.json`, mode `0600`).
- **Secret isolation**: configure `subscriptionKeys.<provider>` using `sops://PATH#KEY`, `env://NAME`, or `file://PATH` (`chmod 600`). Never paste or log raw API keys in config files or terminal output.
- **Hot reload**: editing `allowedModels` in `config.json` applies to subsequent calls within 200 ms and updates `cmoniq-tools.json`; malformed edits are logged and ignored so the previous valid config stays active.
