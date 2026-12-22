---
name: "use-quotapus"
description: "Operate the quotapus loopback model gateway and subscription-room tracker via its CLI: initialize, update, diagnose, and uninstall the installation, validate config and lockodile secret references with check, inspect live subscription room with limits, and serve allowed models on loopback."
license: "Apache-2.0"
---

# Using `quotapus`

## What `quotapus` is

`quotapus` is a local loopback (`127.0.0.1:8791`) OpenAI-compatible model gateway and subscription-room tracker for engineering tools running outside interactive agent sessions. It holds subscription key references (`env://`, `file://`, `op://`, `sops://`) through `@cmoniq/cmoniq-lockodile`, enforces an `allowedModels` allowlist, reports remaining 5-hour and weekly subscription room, and logs structured per-call outcomes through `@cmoniq/cmoniq-logging`.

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
- **`doctor`**: read-only diagnostic check covering `config`, `secret` (active provider key resolution), `registry`, and `skills` drift. Exits `1` when any check fails and gives the exact `remediation` command.
- **`uninstall`**: removes rizzler-managed skills and rizzplays, unregisters `tools.quotapus` from `cmoniq-tools.json`, and leaves `config.json` and log archives untouched unless `--purge` is passed (which also deletes `config.json`).

## Serving, checking, and inspecting limits

```bash
quotapus serve [--config <path>]
quotapus check [--config <path>]
quotapus limits [--config <path>] [--json]
```

- **`serve`**: starts the loopback HTTP gateway on `127.0.0.1:<port>`, watches `config.json` for hot reloads (200 ms debounce), syncs served models to `cmoniq-tools.json`, and loads any installed Pro extension unless `QUOTAPUS_EXTENSION=""` is set.
- **`check`**: validates `config.json` and verifies that the active provider's secret reference resolves without starting the server or printing the secret value.
- **`limits`**: queries `GET /limits` on the running local gateway to report each tracked subscription window (`shareLeft`, `resetAt`, `readAt`, `status`) or `state: "unknown"` with its reason. `quotapus limits` never reads subscription keys directly.

Exit codes: `0` on success, `1` on config/secret refusal, failing `doctor` check, or unreachable gateway, and `2` on unknown command or flag.

## Configuration, secrets, and HTTP surface

Config path resolution order: `--config <path>` → `QUOTAPUS_CONFIG` → `~/.config/quotapus/config.json`.

- **Loopback HTTP routes**: `POST /v1/chat/completions` (enforces `allowedModels`; refuses `tools`/`functions`/`tool_choice`), `GET /v1/models` (live allowed model list without calling upstream), `GET /limits`, and `GET /health`.
- **Secret isolation**: configure `subscriptionKeys.<provider>` using `env://NAME`, `file://PATH` (`chmod 600`), `op://Vault/Item/field`, or `sops://PATH#KEY`. Never paste or log raw API keys in config files or terminal output.
- **Hot reload**: editing `allowedModels` in `config.json` applies to subsequent calls within 200 ms and updates `cmoniq-tools.json`; malformed edits are logged and ignored so the previous valid config stays active.
