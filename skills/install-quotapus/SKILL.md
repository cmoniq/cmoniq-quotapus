---
name: "install-quotapus"
description: "Install, initialize, verify, update, or uninstall @cmoniq/cmoniq-quotapus on a developer machine using non-interactive CLI commands with --json output."
license: "Apache-2.0"
---

# Install quotapus

## Bootstrap

Use this skill when installing, initializing, diagnosing, updating, or removing `@cmoniq/cmoniq-quotapus`.

## Safety Invariants

- Always pass `--json` to lifecycle commands so machine-readable results stay on `stdout` and diagnostics stay on `stderr`.
- Never write or print raw provider API keys in `config.json` or terminal output; store only lockodile secret references (`env://NAME`, `file://PATH`, `op://Vault/Item/field`, or `sops://PATH#KEY`).
- Never pass `--force` to `init` or `--purge` to `uninstall` unless the user explicitly asks to overwrite or delete `~/.config/quotapus/config.json`.

## 1. Install

Requires **Node.js >= 22**.

```bash
node --version
npm install -g @cmoniq/cmoniq-quotapus
quotapus version
```

## 2. Preview and Initialize

```bash
# Safe refusal preview without --yes (writes nothing, exit 1)
quotapus init --json

# Write starter config.json (if absent), register quotapus, and install bundled skills
quotapus init --yes --json

# Optional: initialize at a custom config path
quotapus init --yes --config /path/to/config.json --json
```

## 3. Verify with Doctor and Check

```bash
quotapus doctor --json
quotapus check
```

Inspect every entry in `checks[]` (`config`, `secret`, `registry`, `skills`). If any check reports `ok: false`, run its `remediation` command (for example, setting the secret reference or env var for `subscriptionKeys`) and re-run `quotapus doctor --json`.

Once healthy, start the loopback gateway and inspect live subscription room:

```bash
quotapus serve &
quotapus limits --json
```

## 4. Update

```bash
npm update -g @cmoniq/cmoniq-quotapus
quotapus update --json
quotapus doctor --json
```

`update` refreshes `tools.quotapus` (including active `allowedModels`) in `cmoniq-tools.json` and bundled skills without overwriting `config.json`.

## 5. Uninstall

```bash
# Remove bundled skills and unregister quotapus (keeps ~/.config/quotapus/config.json and log archives)
quotapus uninstall --json

# Remove bundled skills, unregister quotapus, and delete ~/.config/quotapus/config.json
quotapus uninstall --purge --json
```
