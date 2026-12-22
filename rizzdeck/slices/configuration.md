Config path resolution order: `--config <path>` → `QUOTAPUS_CONFIG` → `~/.config/quotapus/config.json`.

- **Loopback HTTP routes**: `POST /v1/chat/completions` (enforces `allowedModels`; refuses `tools`/`functions`/`tool_choice`), `GET /v1/models` (live allowed model list without calling upstream), `GET /limits`, and `GET /health`.
- **Secret isolation**: configure `subscriptionKeys.<provider>` using `env://NAME`, `file://PATH` (`chmod 600`), `op://Vault/Item/field`, or `sops://PATH#KEY`. Never paste or log raw API keys in config files or terminal output.
- **Hot reload**: editing `allowedModels` in `config.json` applies to subsequent calls within 200 ms and updates `cmoniq-tools.json`; malformed edits are logged and ignored so the previous valid config stays active.
