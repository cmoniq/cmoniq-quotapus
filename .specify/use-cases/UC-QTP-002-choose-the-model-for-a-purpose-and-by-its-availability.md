---
title: "UC-QTP-002 — Configure allowed models and subscriptions in quotapus"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Updated per the developer's Wave A Option A decision on 2026-12-10."
---

# UC-QTP-002 — Configure allowed models and subscriptions in quotapus

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-001](../intent/PRQ-QTP-001-models-for-direct-calls-are-configured-in-one-place.md)
>
> **Realised by:** `src/config.ts`, `src/server.ts`


## Story

the developer adds a new model to his subscription or temporarily disables a model whose weekly window is nearly
used up. He edits quotapus's configuration file, and quotapus applies the valid change immediately
without a restart.

## Actors

the developer

## Trigger

The developer wants to update allowed models, upstream endpoints, or subscription settings in quotapus.

## Precondition

quotapus is installed.

## Basic flow

1. The developer looks at the room left (UC-QTP-003).
2. The developer edits the allowed models or subscription settings in quotapus's configuration.
3. The developer saves the configuration, and quotapus reloads it.
4. Every subsequent request uses the updated configuration without restarting quotapus.

## Alternative flows

- **3a. The configuration is not valid:** quotapus refuses it and names why. At a start, quotapus does not start; at a change, it keeps the previous configuration. Ends in failure.

## Postcondition

quotapus serves requests using the latest valid configuration.

## Acceptance criteria (planned)

Saving a valid configuration takes effect on the next request without a restart; saving an invalid
configuration is refused with the reason while keeping the previous configuration active.
