```bash
quotapus serve [--config <path>]
quotapus check [--config <path>]
quotapus limits [--config <path>] [--json]
```

- **`serve`**: starts the loopback HTTP gateway on `127.0.0.1:<port>`, watches `config.json` for hot reloads (200 ms debounce), syncs served models to `cmoniq-tools.json`, and loads any installed Pro extension unless `QUOTAPUS_EXTENSION=""` is set.
- **`check`**: validates `config.json` and verifies that the active provider's secret reference resolves without starting the server or printing the secret value.
- **`limits`**: queries `GET /limits` on the running local gateway to report each tracked subscription window (`shareLeft`, `resetAt`, `readAt`, `status`) or `state: "unknown"` with its reason. `quotapus limits` never reads subscription keys directly.

Exit codes: `0` on success, `1` on config/secret refusal, failing `doctor` check, or unreachable gateway, and `2` on unknown command or flag.
