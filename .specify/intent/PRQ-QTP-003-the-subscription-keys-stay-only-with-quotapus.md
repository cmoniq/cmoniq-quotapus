---
title: "PRQ-QTP-003 — The subscription keys stay only with quotapus"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that the developer approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# PRQ-QTP-003 — The subscription keys stay only with quotapus

> **Vision:** [VIS-QTP-001](../vision/VIS-QTP-001-governed-model-access-and-subscription-room.md)

## Statement

The subscription keys shall stay only with quotapus.

## Rationale

A tool that holds a subscription key can spend the subscription without a limit and without a trace in the
usage of quotapus.

## Scope

**In scope:** the configurations, the logs and the answers of quotapus and of the tools. **Absolute
prohibition:** no tool configuration contains a subscription key. **Deferred by the developer:** an agent that reads
the secrets store itself can read every secret (the developer, 2026-12-05: *"we defer that to later"*).

## Success evidence

After the test suites, a search of the logs, the answers and the error messages finds no subscription key;
the configurations of the tools name none.
