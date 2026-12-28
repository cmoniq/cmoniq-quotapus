<!-- generated: public-kit.readme-header -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/lockup-light.svg" />
    <img src="./assets/lockup-light.svg" alt="quotapus by Cmoniq — Use every drop of your AI subscription room" width="720" height="110" />
  </picture>
</p>

<p align="center"><strong>Stop wasting paid AI subscription room before the reset — track every 5-hour and weekly window live, govern every tool's model calls through one local gateway, and schedule unused room with Pro (coming soon).</strong></p>

<p align="center">
  <img src="./assets/badges.svg" alt="Apache-2.0 · Node.js >= 22.19 · Loopback Only · lockodile Keys" width="624" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@cmoniq/cmoniq-quotapus"><img src="https://img.shields.io/npm/v/%40cmoniq%2Fcmoniq-quotapus?style=flat-square&amp;color=0EB39C&amp;label=npm" alt="npm version" /></a>
  &nbsp;
  <a href="https://github.com/cmoniq/cmoniq-quotapus/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cmoniq/cmoniq-quotapus/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="CI status" /></a>
</p>

<p align="center">
  <a href="docs/quickstart.md"><strong>Quickstart</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="docs/reference.md"><strong>Technical Reference</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="llms.txt"><strong><code>llms.txt</code> (For Agents)</strong></a>
</p>
<!-- /generated -->

---

**quotapus** (`@cmoniq/cmoniq-quotapus`) is one local loopback process (`127.0.0.1`) that tracks the room left across your AI subscriptions and serves every direct language-model call from your developer tools outside of agent sessions. It resolves subscription keys through `@cmoniq/cmoniq-lockodile` so no caller holds a raw key, enforces an explicit model allowlist with hot-reloading JSON config, and writes structured per-call usage archives via `@cmoniq/cmoniq-logging`.

<!-- generated: public-kit.readme-glance -->
- **Why** — Live subscription room before every reset · One governed loopback gateway · Subscription keys stay in one process · Hot-reloading config & zero-dependency callers → [more](#why-quotapus)
- **Better with** — <img src="./assets/companions/rizzstructions.svg" alt="" width="20" height="20" align="absmiddle" /> rizzstructions · <img src="./assets/companions/tracehound.svg" alt="" width="20" height="20" align="absmiddle" /> tracehound → [gains](#better-with-cmoniq)
- **Start** — `npm install -g @cmoniq/cmoniq-quotapus` then `quotapus init --yes` → [Get Started](#get-started)
- **Surface** — `quotapus serve [--config <path>]` · `quotapus check [--config <path>]` · `quotapus limits [--config <path>] [--history] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]` · `quotapus advise [dismiss] [--config <path>] [--subscription <id>] [--all-pools] [--json]` · `quotapus unreserved <subcommand> [...]` · `quotapus sync-activity [--machine <id>] [--subscription <id>] [--json]` · `quotapus sync-quota [--provider <name>...] [--from-claude-statusline] [--print-status] [--machine <id>] [--dry-run] [--json]` · `quotapus init [--config <path>] [--yes] [--force] [--json]` · `quotapus update [--config <path>] [--json]` · `quotapus doctor [--config <path>] [--json]` · `quotapus uninstall [--config <path>] [--purge] [--json]` · `quotapus version` / `help` · `POST /v1/chat/completions` · `GET /v1/models` · `GET /limits` · `GET /v1/advise` · `POST/DELETE /v1/advise/dismiss` · `GET/PUT /v1/limits/:subscription` · `GET /v1/limits/history` · `GET /health` · `/v1/unreserved-windows` · `/v1/activity` → [Interface Surface](#interface-surface)
<!-- /generated -->

<!-- diagram-spec: ./assets/architecture.json -->
<p align="center">
  <img src="./assets/architecture.svg" alt="Before quotapus: scattered API keys and blind rate limits vs. After quotapus: one loopback gateway with lockodile keys and live subscription room" width="840" />
</p>

```text
WITHOUT quotapus — guessing your limits while keys scatter across tools:
  tool A holds raw API key -> calls unapproved model -> weekly room expires unused or hits 429 blind

WITH quotapus — one governed local gateway with live subscription room:
  1. quotapus limits      see 5-hour and weekly share left + exact reset times (never reads keys from CLI)
  2. POST /v1/chat/completions  OpenAI-compatible loopback gateway; refuses disallowed models before calling upstream
  3. lockodile keys       keys live only in quotapus (sops://, env://, file://) — never in logs or responses
  4. Optional Pro seam    load quotapus Pro to schedule batch tasks into unused windows before the weekly reset
```

<p align="center"><sub><em>Live subscription room tracking and one governed local gateway for your coding tools.</em></sub></p>

## Why quotapus

- **Live subscription room before every reset** — query `GET /limits` or `quotapus limits --json` for every 5-hour and weekly window's share left, reset timestamp, and reading time — or an explicit `unknown` state with the exact reason instead of silent guesses.
- **One governed loopback gateway** — route every tool's OpenAI-compatible `POST /v1/chat/completions` call through `127.0.0.1`; disallowed models, missing models, and unsupported tool payloads are refused before touching any provider.
- **Subscription keys stay in one process** — resolve secrets via `@cmoniq/cmoniq-lockodile` (`sops://`, `env://`, `file://` mode `600`); keys go solely into upstream auth headers and never appear in logs, answers, or error messages.
- **Hot-reloading config & zero-dependency callers** — edit `~/.config/quotapus/config.json` and `GET /v1/models` plus active allowlists update on the next request (invalid edits are refused while the previous config keeps serving); tools talk over plain HTTP and fail gracefully if stopped.

<!-- generated: public-kit.readme-companions -->
## Better with Cmoniq

quotapus runs on its own. Each tool below adds a gain when it runs next to it.

<details>
<summary><img src="./assets/companions/rizzstructions.svg" alt="" width="20" height="20" align="absmiddle" />&nbsp; <strong>+ rizzstructions</strong> — Route model-assisted target identification through quotapus's local gateway and push dismissible in-chat subscription-switch nudges into rizzstructions.</summary>

rizzstructions sends optional target identification requests to quotapus over loopback HTTP using only allowed models, while quotapus pushes ranked subscription advice and active dismissals to rizzstructions (POST /state, scope: machine, namespace: quota-advice) for low-noise in-chat switch nudges across all supported IDEs.

```bash
npm install -g @cmoniq/cmoniq-rizzstructions
rizzstructions init --yes
```

→ [github.com/cmoniq/cmoniq-rizzstructions](https://github.com/cmoniq/cmoniq-rizzstructions)

</details>

<details>
<summary><img src="./assets/companions/tracehound.svg" alt="" width="20" height="20" align="absmiddle" />&nbsp; <strong>+ tracehound</strong> — Inspect every quotapus call outcome, refusal, and config reload archive read-only alongside sibling tools in one timeline.</summary>

quotapus writes structured cmon-logging archives (quotapus.call.answered, quotapus.call.refused, quotapus.call.failed) with caller, model, tokens, status, reason, and duration so tracehound can inspect usage and failures without reading keys.

```bash
npm install -g @cmoniq/cmoniq-tracehound
tracehound summary --program quotapus --json
```

→ [github.com/cmoniq/cmoniq-tracehound](https://github.com/cmoniq/cmoniq-tracehound)

</details>

<sub>All Cmoniq tools: <a href="https://cmoniq.eu">cmoniq.eu</a></sub>
<!-- /generated -->

## Get Started

Requires **Node.js >= 22.19**.

```bash
npm install -g @cmoniq/cmoniq-quotapus                          # 1. Install quotapus globally
quotapus init --yes                                             # 2. Write the starter config, register quotapus, install the bundled skills
quotapus doctor --json                                          # 3. Check config, key resolution, registry entry, and bundled skills
quotapus serve --config ~/.config/quotapus/config.json          # 4. Start the loopback gateway (127.0.0.1:8791)
quotapus limits --json                                          # 5. Inspect live subscription room and resets
```

> [!TIP]
> Want a copy-paste prompt for your coding agent, a sample `config.json`, or a `systemd --user` service setup? See the **[5-Minute Quickstart](docs/quickstart.md)**.

## Interface Surface

| Command / Surface | Purpose |
| :--- | :--- |
| `quotapus serve [--config <path>]` | Run the loopback HTTP gateway (`127.0.0.1`) with live config hot-reload |
| `quotapus check [--config <path>]` | Verify config schema and subscription key resolution before starting |
| `quotapus limits [--config <path>] [--history] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]` | Query live 5-hour and weekly subscription room (including `weeklyEquivalentLeft` on tracked `5h` windows and a compact `Recommended now:` summary) and resets, or recorded JSONL quota history (`--history`), from the local or remote (`QUOTAPUS_REMOTE_URL` or `~/.config/quotapus/remote.env`) gateway |
| `quotapus advise [dismiss] [--config <path>] [--subscription <id>] [--all-pools] [--json]` | Recommend which coding subscription pool to use right now for manual tasks, mirror advice to local `rizzstructions` for in-chat switch nudges, and snooze or clear nudges with `quotapus advise dismiss` |
| `quotapus unreserved <subcommand> [...]` | Manage one-off unreserved calendar windows (`add`, `list`, `remove` with `--start`, `--end`, `--reason`, `--priority`) that bypass developer reserves with `1.05x` whole-task quota protection |
| `quotapus sync-activity [--machine <id>] [--subscription <id>] [--json]` | Push hour-truncated local OpenCode/Claude active hours to a remote `quotapus` server for multi-machine developer-activity union (`PRQ-BRD-003` safe — timestamps only) |
| `quotapus sync-quota [--provider <name>...] [--from-claude-statusline] [--print-status] [--machine <id>] [--dry-run] [--json]` | Collect live quotas from local workstation CLIs (`agy usage --json`, `codex app-server`) or Claude Code `statusLine` stdin JSON and push normalized snapshots to `PUT /v1/limits/:subscription` |
| `quotapus init [--config <path>] [--yes] [--force] [--json]` | Write the starter `config.json`, register `tools.quotapus`, and install the bundled skills (refuses without `--yes`) |
| `quotapus update [--config <path>] [--json]` | Refresh `tools.quotapus` and the bundled skills from the active config without overwriting `config.json` |
| `quotapus doctor [--config <path>] [--json]` | Verify config validity, key resolution, the `tools.quotapus` registry entry, and the bundled skills |
| `quotapus uninstall [--config <path>] [--purge] [--json]` | Remove the bundled skills and unregister `tools.quotapus` from `cmoniq-tools.json` (add `--purge` to also delete `config.json`) |
| `quotapus version` / `help` | Print package version or per-level CLI usage |
| `POST /v1/chat/completions` · `GET /v1/models` · `GET /limits` · `GET /v1/advise` · `POST/DELETE /v1/advise/dismiss` · `GET/PUT /v1/limits/:subscription` · `GET /v1/limits/history` · `GET /health` · `/v1/unreserved-windows` · `/v1/activity` | OpenAI-compatible gateway, live model list, unified multi-provider quota report, manual subscription advisor & nudge dismissals, snapshot ingest & JSONL history query, health check, unreserved windows, and multi-machine activity sync (a non-loopback bind is refused without a bearer token of >= 16 characters) |

## Free Core vs. quotapus Pro

- **Free Core (`@cmoniq/cmoniq-quotapus`, `Apache-2.0`):** Multi-provider live subscription room reporting and history (`GET /limits`, `quotapus limits`, `quotapus sync-quota`), manual-task subscription advising (`GET /v1/advise`, `quotapus advise`), loopback OpenAI-compatible gateway (`POST /v1/chat/completions`, `GET /v1/models`, `GET /health`), hot-reloading allowlist config, lockodile secret isolation, structured `cmon-logging` archives, and the deterministic `init` / `update` / `doctor` / `uninstall` lifecycle with the bundled `use-quotapus` and `install-quotapus` skills.
- **quotapus Pro (commercial extension, standalone or via Cmoniq Pro):** Plugs into `quotapus serve`'s optional extension seam (`@cmoniq/cmoniq-quotapus-pro`) to compute 15-minute activity-aware room plans that spend expiring surplus before the weekly reset and unlocks unattended overnight batch execution with `taskybara`. Free Core runs cleanly on its own with zero background nagging.

<!-- generated: public-kit.readme-footer -->
## Documentation

| Document | What's Inside |
| :--- | :--- |
| **[Quickstart Guide](docs/quickstart.md)** | 5-minute install, copy-paste agent prompt, config setup, checking subscription room live, routing tool calls, and clean uninstall |
| **[Technical Reference](docs/reference.md)** | Complete CLI commands and flags, HTTP routes (/v1/chat/completions, /v1/models, /limits, /health), hot-reloading JSON config, lockodile secret references, extension seam, and structured logs |
| **[`llms.txt`](llms.txt)** | Compact machine-friendly entry point for coding agents |

## License

> [!NOTE]
> Licensed under **Apache License 2.0 (`Apache-2.0`)** — free, local, open source software running on your machine.

---

<p align="center">
  <img src="./assets/cmoniq-wordmark.svg" alt="Cmoniq" height="24" />
  <br />
  <sub>Part of the <strong>Cmoniq</strong> modular AI-engineering toolset &middot; <code>@cmoniq/cmoniq-quotapus</code></sub>
</p>
<!-- /generated -->
