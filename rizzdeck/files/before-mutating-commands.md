`quotapus unreserved add|remove`, `quotapus sync-quota install`, `quotapus init --yes`, and `quotapus uninstall` mutate live `quotapus` configuration, timers, or IDE wiring:

- Preview `init` or `sync-quota install` before passing `--yes`, and omit `--purge` on `uninstall` unless config deletion was explicitly requested.
- Keep `bindHost` on loopback (`127.0.0.1`) unless remote bearer-token authentication is intentionally configured.
- Run `quotapus check` (and `quotapus doctor --json` after lifecycle changes) to verify the updated configuration and secret references without printing plaintext credentials.
