# Changelog

All notable changes to `@cmoniq/cmoniq-quotapus` are documented in this file.

## 0.10.0 - 2026-12-31

### Breaking

- `quotapus` no longer reads the formats of Claude Code itself; `ide-adapter` 0.20.0 does that now. The flags `--from-claude-statusline`, `--from-claude-stream-json` and `--print-status` of `sync-quota` and the flag `--claude-statusline` of `sync-quota install` are gone. They exit with code 2 and name the command that replaces them.
  To move a status line that `quotapus` had set up, install `@cmoniq/cmoniq-ide-adapter` and run `ide-adapter quota wire --ide claude-code`. If you changed the command of the status line yourself, `wire` leaves it alone, so replace the command by hand.
- `quotapus uninstall` and `quotapus sync-quota uninstall` leave the status line of Claude Code in place. Remove it with `ide-adapter quota unwire --ide claude-code`.
- The package no longer exports the functions, types and constants for Claude Code, such as `parseClaudeStatusLineInput`, `streamClaudeStreamJson` and `claudeSettingsPath`. The parsers have the same names in `@cmoniq/cmoniq-ide-adapter`; `claudeSettingsPath` is called `claudeQuotaSettingsPath` there.

### Added

- `quotapus fit` tells before a task starts whether it fits into the room that is left in a subscription. The answer is `allow`, `refuse_fit` or `unknown`, with other subscriptions that have enough room. The estimate comes from earlier tasks, from a size (`S` to `XL`) or from your own number of tokens. The exit code is 0 for all three answers, so scripts should read the answer with `--json`.
- The gateway offers the same check over HTTP as `POST /v1/fit`. It learns from finished tasks through `POST /v1/usage/sessions` and `POST /v1/estimates/observations`, and `GET /v1/estimates/calibration` shows what it has learned. The optional setting `taskEstimation` adjusts the estimates.
- `quotapus sync-quota --from-stdin` takes the limits of any subscription as JSON, so you can connect a source of your own.

### Changed

- `quotapus --help` shows the commands for several computers only when you have set up such a connection. `quotapus help --all` always shows every command.

## 0.9.0 - 2026-12-31

### added

- port quota-advice policy, wording, and rizzdeck contribution into quotapus (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-040)

### changed

- update interface map enrichment and SRQ verification cells for quota-advice ownership (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-040)

### Documentation

- document quotapus quota-advice ownership, interop contract, and native decision (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-040)
- use canonical lowercase quotapus terminology in native-decision doc (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-040)
- record native decision and observable quota facts for quota-advice (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-040)

## 0.8.0 - 2026-12-29

### Added

- Support subset subscription advice (`--subscriptions` / `?subscriptions=...`), returning per-subscription exclusion reasons and rejecting unknown or conflicting filters.
- Add weekly drain timing (`drainNow`, `startDrainAt`, and `drainReason`) with a persisted latch across restarts so active drain advice stays active until the weekly window resets.
- Add `fiveHourMax` room projection and persisted provider run leases (`POST/GET/DELETE /v1/leases`) so callers can coordinate active runs across subscriptions.
- Stream Claude `stream-json` NDJSON input line-by-line during quota sync while preserving sibling rate-limit windows.

### Documentation

- Document subset advice, drain timing, `fiveHourMax`, streaming Claude NDJSON ingest, and provider run leases.

## 0.7.1 - 2026-12-28

### Changed

- `quotapus init` records who runs the service in the tools registry and keeps a recorded systemd user unit. The messages of `quotapus limits` name the command that starts the service.

### Fixed

- A single outdated reading that shows more room than before is ignored. A higher value counts as an early refill only after three readings in a row confirm it within 30 minutes.
- The usage analysis reads its full 14 days. A limit of 10,000 readings could cut it short before.

## 0.7.0 - 2026-12-28

### Added

- Refuse unauthenticated non-loopback server binds unless an API token is configured, logging only token length on refusal.
- Resolve optional `@cmoniq-pro/quotapus-pro` extensions by probing the scoped package first with `cmoniq-tools.json` and XDG data directory fallback.

### Changed

- Require `@cmoniq/cmoniq-rizzler` `^0.5.0`.

### Fixed

- Enforce strict validation on `limits` response and snapshot fields.
- Load `remote.env` fallback configuration in CLI targets, isolate `systemctl` calls during `quotapus uninstall`, add `OnActiveSec` to the sync timer unit, and detect inactive or elapsed sync timers in `quotapus doctor`.
- Emit periodic 20-second progress notices during silent upstream provider calls.

### Documentation

- Document `@cmoniq-pro/quotapus-pro` extension resolution, `remote.env` fallback and active sync-timer checks, unauthenticated non-loopback bind refusal, and the Node.js `22.19` requirement.

## 0.6.0 - 2026-12-26

### Added

- Record multi-provider quota snapshots and append-only monthly JSONL history via `PUT/GET /v1/limits/:subscription`, `GET /v1/limits/history`, and `quotapus sync-quota` (Google Antigravity `agy`, OpenAI Codex `codex`, and Claude Code `statusLine` stdin ingest).
- Add manual-task subscription advisor (`GET /v1/advise`, `quotapus advise`, and a compact `Recommended now:` footer in `quotapus limits`) plus persistent, auto-expiring switch-nudge dismissals (`quotapus advise dismiss`) and best-effort machine-state publication to local `rizzstructions`.
- Add turnkey workstation quota freshness: graceful CLI collector auto-detection in `quotapus sync-quota`, opt-in reversible periodic schedule installer (`quotapus sync-quota install|uninstall` for Linux/WSL `systemd --user` and macOS `launchd` plus non-destructive `--claude-statusline` wiring, cleaned up automatically on `quotapus uninstall`), and `quotapus doctor` `quota-freshness` (remote-aware) and `rizzstructions` reachability checks.
- Add observed burn-rate and projected-waste quota history analytics (`GET /v1/limits/history?summary=1`, `quotapus limits --history --summary`) and bounded confidence-weighted pace adjustment in `quotapus advise`.
- Add fail-closed bearer auth for non-loopback binds (`QUOTAPUS_API_TOKEN`), enriched `/limits` (`weeklyEquivalentLeft`), one-off unreserved calendar windows (`quotapus unreserved`), and multi-machine hour-truncated activity sync (`quotapus sync-activity`).

### Fixed

- Validate rotated provider keys during hot reloads before swapping active configuration.
- Mark MiniMax quota windows `unknown` cleanly when limit-reached code `2056` omits window data.
- Reject future timestamps outside the trailing 4-week window on `PUT /v1/activity/:machineId`.
- Use underscore event naming (`advise_dismiss`) for dismissal outcome logs and align CLI flag validation and help output.

### Documentation

- Refresh Quickstart, Technical Reference, `llms.txt`, and bundled skills for multi-provider quota recording, `sync-quota install|uninstall`, `limits --history --summary`, `advise` / `advise dismiss`, `rizzstructions` nudges, and remote-aware `doctor` checks.

## 0.5.0 - 2026-12-24

### Added

- Add opt-in telemetry (`quotapus telemetry`), feedback submission (`quotapus feedback`), `doctor` telemetry status, opt-in lifecycle pulses, local usage recording, and `rizzplay` `pushFunction` integration.

### Changed

- Require `@cmoniq/cmoniq-config` `^0.5.0` and `@cmoniq/cmoniq-logging` `^0.7.0`.

### Documentation

- Document `quotapus telemetry` and `quotapus feedback` across `README.md`, `docs/reference.md`, and `llms.txt`.

## 0.4.1 - 2026-12-23

### Fixed

- List all seven CLI subcommands consistently in help output and refusal messages.
- Use atomic TypeScript builds to prune stale build artifacts and isolate test environments from external extensions and live stores.

### Documentation

- Document the lifecycle commands in `README.md` and start the quickstart guide with `init` and `doctor`.

## 0.4.0 - 2026-12-22

### Added

- Add `init`, `update`, and `doctor` lifecycle commands with deterministic `--json` output and safe defaults.
- Ship bundled `use-quotapus` skill delivery via `@cmoniq/cmoniq-rizzler` across lifecycle commands and ship the compiled `install-quotapus` bootstrap skill.

### Changed

- Relicense `@cmoniq/cmoniq-quotapus` from FSL-1.1-ALv2 to Apache-2.0, update package `homepage` to `https://cmoniq.eu/#tool-quotapus`, add thin GitHub Actions CI workflow and live npm/CI badges, and require `@cmoniq/cmoniq-config` `^0.4.0` and `@cmoniq/cmoniq-rizzler` `^0.2.0`.

### Documentation

- Document lifecycle commands, bundled skill delivery, aligned Clean Uninstall instructions, and an embedded architecture diagram across `README.md`, `docs/quickstart.md`, `docs/reference.md`, and `llms.txt`.

## 0.3.1 - 2026-12-22

### changed

- parse and validate explicit batchRooms windowOrder option (SRQ-QTP-012, SRQ-QTP-007)
- ship verbatim FSL-1.1-ALv2 LICENSE (SRQ-HRN-116)

### quality

- reject a failure of the provider that quotapus does not know (SRQ-QTP-003)

### Documentation

- document batchRooms windowOrder option in reference.md (SRQ-QTP-012)

## 0.3.0 - 2026-12-22

### Added

- Add `quotapus uninstall` (`[--config <path>] [--purge] [--json]`) to unregister `tools.quotapus` from `cmoniq-tools.json` while keeping `config.json` and log archives intact unless `--purge` is passed.

### Documentation

- Document `quotapus uninstall` in `README.md`, `docs/quickstart.md`, `docs/reference.md`, and `llms.txt`.

## 0.2.0 - 2026-12-21

### Added

- Loopback HTTP gateway (`127.0.0.1`) serving OpenAI-compatible `POST /v1/chat/completions`, live `GET /v1/models`, `GET /limits`, and `GET /health` routes for direct tool calls outside agent sessions.
- Live subscription room reporting (`quotapus limits [--json]` and `GET /limits`) returning each window's remaining share, next reset timestamp, and read time — or an explicit `unknown` state with the reason.
- Hot-reloading JSON configuration (`~/.config/quotapus/config.json`) with allowlist enforcement, `cmoniq-tools.json` served-model sync, and isolated secret resolution via `@cmoniq/cmoniq-lockodile` (`env://`, `file://`, `op://`, `sops://`).
- Optional runtime extension seam (`QUOTAPUS_EXTENSION` / `@cmoniq/cmoniq-quotapus-pro`) for commercial room-plan scheduling without changing Free Core behavior when absent.
- Public Tier 2 kit (`README.md`, `docs/quickstart.md`, `docs/reference.md`, `llms.txt`, and `assets/`), structured `@cmoniq/cmoniq-logging` run archives, and uniform per-level CLI `--help` / refusal handling.

### Changed

- Read package version dynamically from `package.json`, resolved config/data roots via `@cmoniq/cmoniq-config`, and extracted Pro batch-task planning into the separate private `quotapus-pro` extension.
