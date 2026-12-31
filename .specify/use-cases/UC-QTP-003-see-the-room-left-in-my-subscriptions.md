---
title: "UC-QTP-003 — See the room left in my subscriptions"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that the developer approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# UC-QTP-003 — See the room left in my subscriptions

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-002](../intent/PRQ-QTP-002-model-usage-follows-the-room-left-in-the-subscriptions.md)
>
> **Realised by:** `src/limits.ts`, `src/token-plan.ts`, `src/quota-parse.ts`, `src/quota-store.ts`, `src/quota-evaluate.ts`, `src/quota-routes.ts`, `src/quota-parsers.ts`, `src/quota-collectors.ts`, `src/sync-quota-command.ts`, `src/advise.ts`, `src/advise-dismiss-store.ts`, `src/advise-report.ts`, `src/advise-route.ts`, `src/advise-command.ts`, `src/rizzstructions-publish.ts`, `src/limits-report.ts`, `src/server.ts`, `src/cli.ts`


## Story

Audits keep coming back as "not audited". The developer wants to know whether the MiniMax window is used up and when it
resets.

## Actors

the developer

## Trigger

The developer wants to choose a model, or to know why work waits.

## Precondition

quotapus is installed.

## Basic flow

1. The developer asks quotapus for the room left.
2. quotapus reads the state of each subscription where it can be read.
3. quotapus shows, for each window of each subscription, the share left, the time of the next reset and the time when the values were read.

## Alternative flows

- **1a. quotapus does not run:** the command says so. Ends in failure.
- **2a. The state of a subscription cannot be read:** quotapus shows it as unknown, with the reason, and shows the others. Rejoins step 3.

## Postcondition

The developer knows the room left in every subscription that can be read, and why the others are unknown.

## Acceptance criteria (planned)

Against a stand-in of the remains endpoint, the shares, the reset times and the read times are shown as the
stand-in reports them; a stand-in that does not answer gives "unknown" with the reason.
