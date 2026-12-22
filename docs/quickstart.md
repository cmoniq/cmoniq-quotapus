<!-- generated: public-kit.docs-breadcrumb -->
<p align="left">
  <img src="../assets/icon.svg" alt="quotapus" width="28" height="28" align="absmiddle" />
  &nbsp;&nbsp;
  <a href="../README.md">README</a> &nbsp;/&nbsp; <strong>Quickstart</strong> &nbsp;/&nbsp; <a href="reference.md">Technical Reference</a> &nbsp;/&nbsp; <a href="../llms.txt"><code>llms.txt</code></a>
</p>
<!-- /generated -->

# quotapus Quickstart

Check how much room is left across your AI subscription windows and funnel every tool's direct model calls through one governed local gateway in under five minutes.

---

## Why quotapus

When helper scripts and engineering tools hold their own provider keys and call models directly, you lose visibility into weekly subscription limits and risk wasting paid room before reset — or hitting rate limits mid-work. **quotapus** puts one local loopback process in front of those calls:

- **Know your room before you spend it** — `quotapus limits` reports each window's remaining share and exact reset time without the CLI ever touching a secret.
- **Govern allowed models in one JSON file** — update `allowedModels` once and every tool sees the change on the next call, with zero restarts.
- **Isolate subscription keys** — only `quotapus serve` resolves your `env://`, `file://`, `op://`, or `sops://` reference via `@cmoniq/cmoniq-lockodile`.

---

## 5-Minute Install

Requires **Node.js >= 20**.

```bash
# 1. Install globally
npm install -g @cmoniq/cmoniq-quotapus

# 2. Create ~/.config/quotapus/config.json
mkdir -p ~/.config/quotapus
cat > ~/.config/quotapus/config.json <<'EOF'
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
EOF

# 3. Validate config and key resolution (fails loudly with the exact cause if anything is wrong)
quotapus check --config ~/.config/quotapus/config.json

# 4. Start the local gateway (loopback 127.0.0.1 only)
quotapus serve --config ~/.config/quotapus/config.json
```

In a second terminal, query live subscription room and served models:

```bash
quotapus limits --json
curl -s http://127.0.0.1:8791/v1/models
curl -s http://127.0.0.1:8791/health
```

---

## Copy-Paste Agent Prompt

Paste this prompt into your coding agent so it installs `quotapus`, verifies your config, and inspects your live subscription room:

```text
Install @cmoniq/cmoniq-quotapus globally (`npm install -g @cmoniq/cmoniq-quotapus`).
Verify the binary with `quotapus version`, check `~/.config/quotapus/config.json` (creating it from the minimal schema with an `env://` or `file://` key reference if absent, without printing or storing any raw API key), and run `quotapus check` to confirm the config and secret reference resolve cleanly.
Once `quotapus serve` is running on 127.0.0.1, run `quotapus limits --json` and report the share left and next reset time for each window.
```

---

## Core Recipes

### Route a tool's model call through quotapus

Tools talk to `quotapus` over plain loopback HTTP — they take no runtime dependency on it:

```bash
curl -s http://127.0.0.1:8791/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "caller": "my-audit-script",
    "model": "minimax-m3.1-flash",
    "messages": [{ "role": "user", "content": "Summarize these test failures." }]
  }'
```

Requests for models outside `allowedModels` are refused locally (`kind: "refused"`, `reason: "model_not_allowed"`) before any upstream call is made.

### Update allowed models without restarting

Edit `allowedModels` in `~/.config/quotapus/config.json`. `quotapus serve` watches the file (200 ms debounce), reloads the allowlist automatically, updates `GET /v1/models`, and writes the active model list into `~/.config/cmoniq/cmoniq-tools.json`. If an edit contains invalid JSON or missing fields, `quotapus` logs the refusal and keeps serving the previous valid configuration.

### Store keys outside environment variables

Replace `"env://MINIMAX_API_KEY"` in `subscriptionKeys` with any lockodile reference:

- `"file:///path/to/key"` — local file readable only by owner (`chmod 600`)
- `"op://Vault/Item/field"` — 1Password CLI reference
- `"sops:///path/to/secrets.yaml#key"` — SOPS-encrypted secret reference

### Optional upgrade to quotapus Pro

When `@cmoniq/cmoniq-quotapus-pro` is installed alongside Free Core, `quotapus serve` loads it automatically via its extension seam and runs activity-aware 15-minute room planning (paired with `taskybara` for unattended overnight batch work). To explicitly disable extension loading while testing Free Core alone, set `QUOTAPUS_EXTENSION=""`.

---

## Clean Uninstall

```bash
# 1. Stop quotapus serve (or your systemd user unit), then unregister quotapus
quotapus uninstall

# 2. Remove the global CLI package
npm uninstall -g @cmoniq/cmoniq-quotapus
```

`quotapus uninstall` removes the `tools.quotapus` entry from `~/.config/cmoniq/cmoniq-tools.json` while keeping `~/.config/quotapus/config.json` and log archives under `~/.local/state/cmon-logging/quotapus/` intact. Pass `quotapus uninstall --purge` if you also want to delete `config.json`.

<!-- generated: public-kit.docs-footer -->
---

<p align="center">
  <a href="reference.md"><strong>Next: Technical Reference &rarr;</strong></a>
  <br /><br />
  <img src="../assets/cmoniq-wordmark.svg" alt="Cmoniq" height="20" />
</p>
<!-- /generated -->
