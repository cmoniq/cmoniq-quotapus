---
title: "PRQ-QTP-004 — quotapus diagnostics, uninstallation, and optional telemetry stay local-first and opt-in"
draft_state: ai-generated
verified: 2026-12-27
ai_reason: "Approved by the developer (1A, 2026-12-27) from 06_agents_working_directory/process-review/drafts/2026-12-27-post-audit-spec-reconciliation-draft-v1.md."
---

# PRQ-QTP-004 — quotapus diagnostics, uninstallation, and optional telemetry stay local-first and opt-in

> **Vision:** [VIS-QTP-001](../vision/VIS-QTP-001-governed-model-access-and-subscription-room.md)

## Statement

quotapus shall run diagnostics, local usage recording, and clean uninstallation locally with zero network requests while telemetry is off, and shall send health pulses or redacted feedback only after explicit developer opt-in.

## Rationale

Keeping direct language-model access and subscription credentials inside one local boundary requires trustworthy local operation with zero silent phone-home calls. Explicit opt-in pulses and redacted feedback let the developer share health or friction signals without leaking credentials, prompts, or personal data, and clean uninstallation leaves no lingering `installId` behind when removing the last registered Cmoniq tool.

## Scope

**In scope:** `quotapus telemetry` and `quotapus feedback` commands, telemetry status in `quotapus doctor --json`, default-off anonymous daily and uninstall pulses, local command, refusal, and error counters in `usage-state.json`, and `installId` cleanup on `quotapus uninstall --purge` when removing the last registered Cmoniq tool.
**Out of scope:** direct language-model routing, subscription room accounting, subscription key storage, and third-party analytics trackers.

## Success evidence

While `dailyPulse` is `false`, running `quotapus telemetry`, `quotapus feedback --dry-run`, `quotapus doctor --json`, and `quotapus uninstall` produces zero network requests; opted-in pulses and redacted feedback delegate through `cmoniq-config` and `cmon-logging`; and `quotapus uninstall --purge` clears `installId` when removing the last registered Cmoniq tool.
