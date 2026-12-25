```bash
quotapus serve [--config <path>]
quotapus check [--config <path>]
quotapus limits [--config <path>] [--history] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]
quotapus advise [--config <path>] [--subscription <id>] [--all-pools] [--json]
quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear] [--json]
quotapus unreserved add --start <iso> --end <iso> --reason "<text>" --priority <selector> [--priority ...] [--json]
quotapus unreserved list [--json]
quotapus unreserved remove <id> [--json]
quotapus sync-activity [--machine <id>] [--subscription <id>] [--json]
quotapus sync-quota [--provider <google|openai>...] [--from-claude-statusline] [--print-status] [--machine <id>] [--dry-run] [--json]
```

- **`serve`**: starts the HTTP gateway on `127.0.0.1:<port>` by default (or `bindHost` / `QUOTAPUS_HOST` with fail-closed `QUOTAPUS_API_TOKEN` >= 16 chars), watches `config.json` for hot reloads (200 ms debounce), syncs served models to `cmoniq-tools.json`, and loads any installed Pro extension unless `QUOTAPUS_EXTENSION=""` is set.
- **`check`**: validates `config.json` and verifies that the active provider's secret reference resolves without starting the server or printing the secret value.
- **`limits`**: queries `GET /limits` on the local or remote (`QUOTAPUS_REMOTE_URL` + `QUOTAPUS_API_TOKEN`) gateway to report each tracked subscription window (`shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, `resetAt`, `readAt`, `status`) and `fitSafetyFactor`, or `state: "unknown"` with its reason, ending with a compact `Recommended now:` summary. Pass `--history` (with optional `--subscription`, `--since`, `--until`, `--limit`) to inspect recorded JSONL quota history via `GET /v1/limits/history`. `quotapus limits` never reads subscription keys directly.
- **`advise`**: queries `GET /v1/advise` to rank eligible coding subscription pools for manual tasks by weekly expiration pressure (`weeklyShareLeft / hoursUntilWeeklyReset`, preferring active `5h` timers over idle clocks and excluding exhausted, unknown, or media pools by default) and mirrors fresh advice to local `rizzstructions` for in-chat switch nudges. Pass `--all-pools` to include media pools or `--subscription <id>` to narrow to one provider. Run `quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear]` to snooze or resume in-chat switch nudges.
- **`unreserved`**: creates, lists, or removes one-off unreserved calendar windows with ordered `priorities` selectors (`chain:<name>`, `project:<name>`, `model:<name>`, `task:<id>`, `all`, or comma-combined criteria); mutations trigger an immediate debounced room-planning pass.
- **`sync-activity`**: pushes hour-truncated UTC timestamps from local OpenCode/Claude histories (last 4 weeks, no prompt text or file paths) to `PUT /v1/activity/:machineId` so multi-machine subscriptions share one global activity union.
- **`sync-quota`**: collects local workstation quotas from Google Antigravity (`agy usage --json`) and OpenAI Codex (`codex app-server` `account/rateLimits/read`), or ingests Claude Code `statusLine` JSON from `stdin` via `--from-claude-statusline [--print-status]`, and pushes normalized windows to `PUT /v1/limits/:subscription`.

Exit codes: `0` on success, `1` on config/secret refusal, failing `doctor` check, or unreachable gateway, and `2` on unknown command or flag.
