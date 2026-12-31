---
title: "PRQ-QTP-002 — Model usage follows the room left in the subscriptions"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that the developer approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# PRQ-QTP-002 — Model usage follows the room left in the subscriptions

> **Vision:** [VIS-QTP-001](../vision/VIS-QTP-001-governed-model-access-and-subscription-room.md)

## Statement

Model usage shall be governed by the available room in the developer's subscriptions.

## Rationale

the developer, 2026-12-05: *"when I have room in my limits, audits can use more tokens, when I have already used a lot
and the limits will not reset soon, the limit shall be tougher"*.

The developer, 2026-12-07: *"the concept needs to allow for "planable" tasks like audits to use up subscription room
when it is available (weekly room most important)"*.

The Scope and the Success evidence were changed on 2026-12-07; The developer reviewed the changed sentences.

## Scope

**In scope:** the subscriptions of the developer (MiniMax, Claude, Google) and their windows. The room left can be
asked for (UC-QTP-003), and quotapus plans batch tasks into the room left (UC-QTP-005).
**Out of scope:** enforcing the limits (the developer: *"how we enforce the limits is a different topic"*); prices and
costs.

## Success evidence

Batch tasks run in the room that the developer leaves unused, and use up the weekly room before it is lost at
the reset. The share left of each MiniMax window and its reset time can be read from quotapus alone.
