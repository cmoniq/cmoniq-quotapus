---
title: "PRQ-QTP-001 — Direct model calls pass through quotapus using allowed models"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Updated per the developer's Wave A Option A decision on 2026-12-10."
---

# PRQ-QTP-001 — Direct model calls pass through quotapus using allowed models

> **Vision:** [VIS-QTP-001](../vision/VIS-QTP-001-governed-model-access-and-subscription-room.md)

## Statement

Direct language-model calls outside of agents shall pass through quotapus and use only models allowed by
its configuration.

## Rationale

When tools call model providers directly, usage tracking, allowed-model guardrails, and subscription
visibility fragment across every tool. Routing every direct call through one local gateway keeps allowed
models, keys, and usage accounting in one place without coupling quotapus to each caller's internal
purposes or tiers.

## Scope

**In scope:** every direct model call of the developer's tools outside of agent sessions, validated against
the allowed models configured in quotapus. **Out of scope:** the models of the agents' own sessions;
choosing a model automatically; governing caller-specific purposes or tiers (callers choose the model
they request).

## Who decides

The caller chooses which model to request (and owns any tiering or token-estimation hints); the developer
sets which models are allowed in quotapus's configuration. quotapus never switches to another model on
its own, also not when a limit is reached.

## Success evidence

Allowed models are configured in one file; requests for allowed models pass through quotapus and requests
for disallowed models are refused without calling a provider.
