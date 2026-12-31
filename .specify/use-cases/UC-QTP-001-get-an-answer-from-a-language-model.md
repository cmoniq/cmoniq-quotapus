---
title: "UC-QTP-001 — Get an answer from a language model"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that the developer approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# UC-QTP-001 — Get an answer from a language model

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-001](../intent/PRQ-QTP-001-models-for-direct-calls-are-configured-in-one-place.md), [PRQ-QTP-003](../intent/PRQ-QTP-003-the-subscription-keys-stay-only-with-quotapus.md)
>
> **Realised by:** `src/server.ts`, `src/upstream.ts`, `src/config.ts`, `src/secrets.ts`, `src/call-outcome.ts`, `src/logger.ts`


## Story

reqoncile audits a requirement that changed. It requests a judgement from minimax-m3.1-flash through quotapus
without holding the developer's MiniMax key.

## Actors

a caller (primary) · the developer (stakeholder: the subscription pays)

## Trigger

The caller needs an answer from a language model.

## Precondition

quotapus runs.

## Basic flow

1. The caller sends a chat completion request naming a model to quotapus.
2. quotapus checks that the requested model is allowed by its configuration.
3. quotapus forwards the request to the provider with the subscription key.
4. The provider answers, and quotapus returns the answer to the caller.
5. quotapus records the usage of the call.

## Alternative flows

- **1a. quotapus does not run:** the caller handles it gracefully. Ends in failure.
- **2a. The requested model is not allowed by quotapus's configuration:** quotapus refuses the request without calling a provider. Ends in failure.
- **3a. The call to the provider fails:** quotapus passes the error to the caller and calls no other model. Ends in failure.
- **5a. The provider does not report the model tokens:** they are recorded as unknown. Rejoins the end.
- **Several callers at the same time:** each request takes the basic flow on its own.

## Postconditions

**After success:** the caller has the answer, and the usage is recorded. **After a failure:** the caller
has the error, no subscription key has left quotapus, and no other model was called.

## Acceptance criteria

Each alternative flow against a local stand-in of the provider; a search of the logs and the answers for the
stand-in's key finds nothing; a disallowed model reaches no provider.
