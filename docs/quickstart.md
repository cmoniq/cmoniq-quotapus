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

- **Know your room before you spend it** — `quotapus limits` and `quotapus sync-quota` track every provider's remaining share, reset times, and chronological history (`--history`) without the CLI ever touching a secret.
- **Burn expiring room first** — `quotapus advise` ranks eligible subscription pools by weekly expiration pressure and, when paired with `rizzstructions`, delivers low-noise dismissible switch nudges right in chat.
- **Govern allowed models in one JSON file** — update `allowedModels` once and every tool sees the change on the next call, with zero restarts.
- **Isolate subscription keys** — only `quotapus serve` resolves your `sops://`, `env://`, or `file://` reference via `@cmoniq/cmoniq-lockodile`.

---

## 5-Minute Install

Requires **Node.js >= 22**.

```bash
# 1. Install globally and initialize starter config, registry entry, and bundled skills
npm install -g @cmoniq/cmoniq-quotapus
quotapus init --yes

# 2. Verify config, secret reference, tools registry, and bundled skills
quotapus doctor --json

# 3. Validate config and key resolution (fails loudly with the exact cause if anything is wrong)
quotapus check --config ~/.config/quotapus/config.json

# 4. Start the local gateway (loopback 127.0.0.1 only)
quotapus serve --config ~/.config/quotapus/config.json
```

In a second terminal, sync workstation provider quotas, query live subscription room, and get manual-task advice:

```bash
quotapus sync-quota
quotapus limits
quotapus advise
curl -s http://127.0.0.1:8791/v1/models
curl -s http://127.0.0.1:8791/health
```

---

## Copy-Paste Agent Prompt

Paste this prompt into your coding agent so it installs `quotapus`, verifies your config, and inspects your live subscription room:

```text
Install @cmoniq/cmoniq-quotapus globally (`npm install -g @cmoniq/cmoniq-quotapus`).
Run `quotapus init --yes` to write the starter `~/.config/quotapus/config.json` (it holds only an `env://` or `file://` key reference, never a raw API key), to register `tools.quotapus` in `cmoniq-tools.json`, and to install the bundled skills.
Run `quotapus doctor --json` to confirm the config, the key reference, the registry entry, and the bundled skills, and follow the `remediation` command of every check that fails.
Once `quotapus serve` is running on 127.0.0.1, run `quotapus limits --json` and report the share left and next reset time for each window.
```

---

## Core Recipes

### Record quotas across all providers and view history

`quotapus sync-quota` collects normalized quota windows from local workstation CLIs (Google Antigravity and OpenAI Codex) and pushes them to `PUT /v1/limits/:subscription`, while MiniMax polls live via its token-plan API:

```bash
# Sync all detected local CLI providers
quotapus sync-quota

# Pipe Claude Code statusLine JSON into quotapus (strips local paths and fails open)
quotapus sync-quota --from-claude-statusline --print-status

# Inspect recorded quota history across providers
quotapus limits --history --limit 20
```

### Get manual-task advice and dismissible in-chat nudges

Run `quotapus advise` (or read the `Recommended now:` footer of `quotapus limits`) to see which subscription pool will lose weekly room fastest so you avoid burning a freshly reset subscription first:

```bash
quotapus advise
quotapus advise --all-pools --json
```

When `rizzstructions` is running locally, `quotapus` automatically publishes advice as machine-wide state (`POST /state`, `scope: "machine"`, `namespace: "quota-advice"`). `rizzstructions` then emits a low-noise 1-line switch nudge in OpenCode, Claude Code, Codex, or Antigravity only when `#1` is another subscription with significantly higher urgency (or the active subscription is exhausted). Snooze or resume nudges any time:

```bash
# Snooze all switch nudges for 4 hours (default) or target one subscription
quotapus advise dismiss --for 4h
quotapus advise dismiss --subscription claude --for 2h

# Resume nudges immediately
quotapus advise dismiss --clear
```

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
- `"sops:///path/to/secrets.yaml#key"` — SOPS-encrypted secret reference

### Optional upgrade to quotapus Pro

When `@cmoniq/cmoniq-quotapus-pro` is installed alongside Free Core, `quotapus serve` loads it automatically via its extension seam and runs activity-aware 15-minute room planning (paired with `taskybara` for unattended overnight batch work). To explicitly disable extension loading while testing Free Core alone, set `QUOTAPUS_EXTENSION=""`.

### Clean Uninstall

```bash
# 1. Stop quotapus serve (or your systemd user unit), then unregister quotapus
quotapus uninstall

# 2. Remove the global CLI package
npm uninstall -g @cmoniq/cmoniq-quotapus
```

`quotapus uninstall` removes bundled skills and the `tools.quotapus` entry from `~/.config/cmoniq/cmoniq-tools.json` while keeping `~/.config/quotapus/config.json` and log archives under `~/.local/state/cmon-logging/quotapus/` intact. Pass `quotapus uninstall --purge` if you also want to delete `config.json`.

<!-- generated: public-kit.docs-footer -->
---

<p align="center">
  <a href="reference.md"><strong>Next: Technical Reference &rarr;</strong></a>
  <br /><br />
  <img src="../assets/cmoniq-wordmark.svg" alt="Cmoniq" height="20" />
</p>
<!-- /generated -->
