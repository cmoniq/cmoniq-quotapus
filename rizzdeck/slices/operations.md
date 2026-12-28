```bash
quotapus serve [--config <path>]
quotapus check [--config <path>]
quotapus limits [--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]
quotapus advise [--config <path>] [--subscription <id>] [--all-pools] [--json]
quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear] [--json]
quotapus unreserved add --start <iso> --end <iso> --reason "<text>" --priority <selector> [--priority ...] [--json]
quotapus unreserved list [--json]
quotapus unreserved remove <id> [--json]
quotapus sync-activity [--machine <id>] [--subscription <id>] [--json]
quotapus sync-quota [--provider <google|openai>...] [--from-claude-statusline] [--print-status] [--machine <id>] [--dry-run] [--json]
quotapus sync-quota install [--yes] [--interval <minutes>] [--claude-statusline] [--env-file <path>] [--config <path>] [--json]
quotapus sync-quota uninstall [--json]
```

- **`serve`**: starts the HTTP gateway on `127.0.0.1:<port>` by default (or `bindHost` / `QUOTAPUS_HOST` with fail-closed `QUOTAPUS_API_TOKEN` >= 16 chars), watches `config.json` for hot reloads (200 ms debounce), syncs served models to `cmoniq-tools.json`, and loads any installed Pro extension unless `QUOTAPUS_EXTENSION=""` is set. When `tools.quotapus.serviceOwner` in the tools registry names a systemd user unit, use `systemctl --user start|restart|stop <unit>`, never a second `quotapus serve`.
- **`check`**: validates `config.json` and verifies that the active provider's secret reference resolves without starting the server or printing the secret value.
- **`limits`**: queries `GET /limits` on the local or remote (`QUOTAPUS_REMOTE_URL` + `QUOTAPUS_API_TOKEN`, falling back to `~/.config/quotapus/remote.env` when `--config` is not passed) gateway to report each tracked subscription window (`shareLeft`, `fiveHourMax`, `weeklyEquivalentLeft`, `resetAt`, `readAt`, `status`) and `fitSafetyFactor`, or `state: "unknown"` with its reason, ending with a compact `Recommended now:` summary. Pass `--history` (with optional `--summary`, `--subscription`, `--since`, `--until`, `--limit`) to inspect recorded JSONL quota history or burn-rate & projected-waste analytics via `GET /v1/limits/history`. `quotapus limits` never reads subscription keys directly.
- **`advise`**: queries `GET /v1/advise` to rank eligible coding subscription pools for manual tasks by weekly expiration pressure — applying a bounded confidence-weighted pace adjustment from recorded quota history when available so underburning pools projected to leave unused room outrank already overburning pools (preferring active `5h` timers over idle clocks and excluding exhausted, unknown, or media pools by default) — and mirrors fresh advice to local `rizzstructions` for in-chat switch nudges. Pass `--all-pools` to include media pools or `--subscription <id>` to narrow to one provider. Run `quotapus advise dismiss [--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear]` to snooze or resume in-chat switch nudges.
- **`unreserved`**: creates, lists, or removes one-off unreserved calendar windows with ordered `priorities` selectors (`chain:<name>`, `project:<name>`, `model:<name>`, `task:<id>`, `all`, or comma-combined criteria); mutations trigger an immediate debounced room-planning pass.
- **`sync-activity`**: pushes hour-truncated UTC timestamps from local OpenCode/Claude histories (last 4 weeks, no prompt text or file paths) to `PUT /v1/activity/:machineId` so multi-machine subscriptions share one global activity union.
- **`sync-quota`**: auto-detects installed local workstation CLIs (`agy usage --json` for Google Antigravity, `codex app-server` `account/rateLimits/read` for OpenAI Codex) and skips absent binaries cleanly unless `--provider` is passed explicitly, or ingests Claude Code `statusLine` JSON from `stdin` via `--from-claude-statusline [--print-status]`, pushing normalized windows to `PUT /v1/limits/:subscription` and refreshing local `rizzstructions` advice. Use `quotapus sync-quota install --yes [--interval <1..60>] [--claude-statusline]` to install a reversible periodic timer (`systemd --user` on Linux/WSL or `launchd` on macOS) and optionally wire Claude Code's `statusLine` without overwriting existing user settings; remove it with `quotapus sync-quota uninstall` (also cleaned automatically by `quotapus uninstall`).

Exit codes: `0` on success, `1` on config/secret refusal, failing `doctor` check, or unreachable gateway, and `2` on unknown command or flag.
