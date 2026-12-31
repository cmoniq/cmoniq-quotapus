---
title: "UC-QTP-005 — Plan batch tasks in the room I leave unused"
draft_state: reviewed
reviewed_by: The developer
reviewed: 2026-12-07
verified: 2026-12-08
---

# UC-QTP-005 — Plan batch tasks in the room I leave unused

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-002](../intent/PRQ-QTP-002-model-usage-follows-the-room-left-in-the-subscriptions.md)
>
> **Realised by:** `src/extension.ts`, `src/schedule-routes.ts`, `src/unreserved-store.ts`, `src/activity-store.ts`, `src/task-selector.ts`, `src/config.ts`, `src/cli.ts` (Pro automated batch room planning engine is specified in `quotapus-pro` under `UC-QPP-001` and `UC-QPP-002`)


## Story

On a quiet week the developer leaves a third of the MiniMax week unused, and at the reset it is lost. The audits of his
projects could have used it, but they can wait for their time - late in the week, earlier when many are open, and
never in the hours in which he usually works.

## Actors

the developer (primary); an agent that works on batch tasks (supporting)

## Trigger

15 minutes have passed since quotapus last planned.

## Precondition

quotapus runs; the batch tasks are in rattorney.

## Basic flow

1. quotapus plans the open batch tasks of rattorney into the room that the developer leaves unused until the weekly reset, and writes the room plan into each batch task.
2. An agent asks rattorney for the ready tasks; rattorney lists a batch task as ready while its room plan includes the current 5-hour window.
3. The agent claims the batch task; rattorney records the weekly share left.
4. The agent closes the batch task; rattorney records the weekly share left and the difference as its measured use.

## Alternative flows

- **1a. A batch task does not fit before the weekly reset:** its room plan says *next week*; the developer sees it in the list of tasks. Rejoins step 2.
- **1b. The room left is unknown:** the room plan of each batch task says *unknown*, with the reason; no batch task is ready. Ends in failure until the next planning.
- **1c. The developer works more than usual:** the next planning moves the batch tasks later or into next week.

## Postcondition

The batch tasks have run in the room that the developer left unused; the developer's usual hours stayed free of them.

## Acceptance criteria (planned)

With a stand-in of the room left and given likelihoods, quotapus writes room plans that place the batch tasks according to the configured `windowOrder` option (`"latest-first"` by default, `"earliest-first"`, or `"immediate"`), respecting 5-hour and weekly developer reserves, refusing invalid `windowOrder` values, and moving what does not fit into next week; a batch task is ready only in its window; a run against the real subscription shows the measured use of a batch task.
