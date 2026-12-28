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
- **`uninstall`**: removes rizzler-managed skills, rizzplays, and any quotapus-managed `sync-quota` timer or Claude `statusLine` entry (preserving custom user settings), unregisters `tools.quotapus` from `cmoniq-tools.json`, and leaves `config.json` and log archives untouched unless `--purge` is passed (which also deletes `config.json`).
