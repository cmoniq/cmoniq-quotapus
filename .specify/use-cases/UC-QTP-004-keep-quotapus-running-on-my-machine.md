---
title: "UC-QTP-004 — Keep quotapus running on my machine"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that the developer approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# UC-QTP-004 — Keep quotapus running on my machine

> **Status:** Built.
>
> **Required by:** [PRQ-QTP-001](../intent/PRQ-QTP-001-models-for-direct-calls-are-configured-in-one-place.md)
>
> **Realised by:** `scripts/install_systemd_unit.sh`, `src/cli.ts`


## Story

the developer sets up a new machine. The tools should find quotapus without anybody starting it by hand, and without the
startup script (the developer, 2026-11-30: *"no process shall ever rely on the startup script"*).

## Actors

the developer

## Trigger

A machine is set up, or quotapus has stopped.

## Basic flow

1. The developer installs quotapus on the machine once.
2. The user session starts, and quotapus runs with it.
3. The tools reach quotapus.

## Alternative flows

- **2a. quotapus ends unexpectedly:** the user session starts it again.
- **2b. The developer is not logged in, and lingering is off:** quotapus does not run, and the tools handle it gracefully (`Linger=no` on the workstation on 2026-12-05).
- **2c. The configuration or a subscription key cannot be loaded:** quotapus does not start, and its message names why.
- **2d. Shared network service (`bindHost` / `QUOTAPUS_HOST`):** when explicitly configured to listen on a non-loopback interface, quotapus refuses to start unless `QUOTAPUS_API_TOKEN` (at least 16 characters) is set, and rejects every request except `GET /health` without a matching `Authorization: Bearer` header (`SRQ-QTP-018`).

## Postcondition

While the user session runs, quotapus runs and accepts requests only from loopback (`127.0.0.1`) by default, allowing non-loopback connections only when explicitly configured with fail-closed bearer token authentication (`SRQ-QTP-018`).

## Acceptance criteria (planned)

After the installation, `systemctl --user status` shows quotapus active; after quotapus is killed, it runs
again; by default it listens on the loopback interface only (and refuses non-loopback startup without a
`>= 16`-character `QUOTAPUS_API_TOKEN`); nothing of it needs the startup script.
