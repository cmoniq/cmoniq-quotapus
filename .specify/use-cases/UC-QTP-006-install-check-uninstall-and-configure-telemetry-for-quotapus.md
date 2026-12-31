---
title: "UC-QTP-006 — Install, check, uninstall, and manage optional telemetry for quotapus"
draft_state: ai-generated
verified: 2026-12-27
ai_reason: "Approved by the developer (1A, 2026-12-27) from 06_agents_working_directory/process-review/drafts/2026-12-27-spec-reconciliation-cluster-requirements-v2.md."
---

# UC-QTP-006 — Install, check, uninstall, and manage optional telemetry for quotapus

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-004](../intent/PRQ-QTP-004-optional-telemetry-and-lifecycle-stay-local-first.md)
>
> **Realised by:** `src/cli.ts`, `src/telemetry.ts`, `src/lifecycle.ts`

## Story

A developer checks `quotapus` installation health with `quotapus doctor --json`, optionally inspects or enables default-off anonymous daily pulses or submits redacted product feedback, and cleanly uninstalls `quotapus` (including clearing `installId` when `quotapus uninstall --purge` removes the last registered Cmoniq tool).

## Actors

the developer (primary) · coding agent

## Trigger

The developer or an agent runs `quotapus telemetry`, `quotapus feedback`, `quotapus doctor`, or `quotapus uninstall`.

## Basic flow

1. `quotapus` exposes `quotapus telemetry` and `quotapus feedback`, delegating settings to `cmoniq-config` and redacting summaries through `cmon-logging`.
2. `quotapus doctor --json` reports `telemetry` status (`dailyPulse`, `checkIns`).
3. While `dailyPulse` is `false`, `quotapus` sends zero network requests; when opted in, `quotapus` opportunistically sends daily and `uninstall` pulses, clears `installId` when `quotapus uninstall --purge` removes the last registered Cmoniq tool, and records local usage counters.

## Postcondition

Optional telemetry stays off by default, voluntary feedback is redacted before sending, and `uninstall --purge` cleans up `installId` when no other Cmoniq tool remains registered.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | `quotapus telemetry` and `quotapus feedback`, `doctor --json` telemetry status, zero-network default, opt-in daily/uninstall pulses, `--purge` cleanup, and local usage recording work as specified | `test/telemetry-cli.test.ts` |

Covered by `SRQ-QTP-017` in [the system requirements](../system-requirements/quotapus.md).
