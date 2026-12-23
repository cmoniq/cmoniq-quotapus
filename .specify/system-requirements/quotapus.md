---
title: "System requirements — quotapus"
draft_state: ai-generated
verified: 2026-12-05
ai_reason: "Written from the requirements that Simon approved on 2026-12-05 (draft v4 with his correction of SRQ-QTP-008), but not yet reviewed as a page."
---

# System requirements — quotapus

These rows say what Simon wants, **also when it is not built yet**. Simon approved them on 2026-12-05; the planning of
batch tasks (UC-QTP-005, SRQ-QTP-011 and SRQ-QTP-012) and the change of SRQ-QTP-006 on 2026-12-07.
**`open`** means not built. **`implemented`** means completely built, but with missing or incomplete proof.
**`verified`** means built and proved by its tests. **`partial`** means required and only partly built.

quotapus is one process per machine. Every direct model call of the developer's tools outside of agents
goes through it; it validates requested models against its allowed models, holds the subscription keys,
records the usage, knows the room left in the subscriptions, and plans batch tasks into unused room.

## Terms

| Term | Meaning |
|---|---|
| **caller** | A program of the developer that needs answers of a language model outside of an agent: today reqoncile and rizzstructions. |
| **request** | A chat completion of the OpenAI protocol that names the requested model (and optionally its caller). |
| **subscription** | A paid plan of the developer at a model provider: MiniMax (an API subscription), Claude and Google (only tracked). |
| **window** | A period of a subscription with its own limit, for example the 5-hour and the weekly window of MiniMax. |
| **subscription key** | The secret with which quotapus calls a provider (today only the MiniMax key). |
| **the room left** | The share left of each window of each subscription, with the time of the next reset. |
| **batch task** | A rattorney task that is marked as batch work, with its quotapus model and its room estimate. quotapus plans when it runs. |
| **quotapus model** | An allowed model configured in quotapus. The subscription it uses follows from the configuration. |
| **room estimate** | The share of the weekly window, of the subscription of its quotapus model, that a batch task is expected to use. |
| **5-hour-max** | The share of the weekly window that one 5-hour window of a subscription can use at most - a value of the configuration of quotapus for each subscription; MiniMax starts at 0.2. |
| **the likelihood that the developer works in an hour** | For one hour of the week (for example Monday 14:00-15:00 local time): the share of the last 4 weeks in which the developer sent a message in a session of OpenCode or Claude Code in that hour - 0 never, 1 every week. For a 5-hour window: the average of its five hours. |
| **the room kept for the developer** | In each 5-hour window until the weekly reset: the likelihood that the developer works in it, times the 5-hour-max. |
| **room plan** | For each batch task: the 5-hour windows until the weekly reset in which it runs, *next week*, or *unknown* with the reason. |

## UC-QTP-001 — Get an answer from a language model

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-001 | quotapus shall forward a request only to the model named in the request when that model is allowed by its configuration, refusing disallowed models without calling a provider. | test/quotapus-calls.test.ts — "answers with the answer of the provider and logs one structured cmon-logging line", "refuses a disallowed or missing model without calling the provider and logs the refusal", "accepts any caller label without a knownTools whitelist" | UC-QTP-001 | verified |
| SRQ-QTP-003 | IF a call to the provider fails, THEN quotapus shall pass the error to the caller. | test/quotapus-calls.test.ts — the tests of "the errors of the provider" (`limit_reached`, `upstream_refused`, `upstream_unreachable`, `bad_upstream_answer`) and timeout handling ("answers a call that lasts longer than a minute", "cuts a call that passes the time limit of the configuration") | UC-QTP-001 | verified |
| SRQ-QTP-004 | quotapus shall not write a subscription key into an answer, a log or an error message. | test/quotapus-calls.test.ts — "answers with the answer of the provider and logs one structured cmon-logging line", "answers a refused key with upstream_refused"; test/quotapus-service.test.ts — "is read through the resolver of the secrets" (PRQ-QTP-003), "names the reference and never the value of a key it cannot read" | UC-QTP-001 | verified |
| SRQ-QTP-006 | WHEN quotapus answers or refuses a call, it shall log on one line the caller (`caller`), the model (`model`), the model tokens of the request (`prompt_tokens`) and of the answer (`completion_tokens`), the status of its answer (`status`), the reason of a refusal or the reason that the provider gives for a failed call (`reason`), and the duration (`duration_ms`). | test/quotapus-calls.test.ts — "answers with the answer of the provider and logs one structured cmon-logging line", "refuses a disallowed or missing model without calling the provider and logs the refusal", "records the reason of the provider for a failed call" (cmon-logging events `quotapus.call.answered`, `quotapus.call.refused`, `quotapus.call.failed`); test/quotapus-call-fields.test.ts — "the outcome line of a call names exactly the fields of the row"; test/quotapus-logging.test.ts — "names every field of the row when the call is answered", "names every field of the row when the call is refused", "is an ERROR line with its event and its cause" | UC-QTP-001 | verified |

## UC-QTP-002 — Configure allowed models and subscriptions in quotapus

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-010 | WHEN the configuration of quotapus changes, quotapus shall reload it (with file-watch debouncing) and use the changed configuration for every request that arrives after the reload is applied. | test/quotapus-service.test.ts — "takes a changed configuration for the next request" | UC-QTP-002 | verified |
| SRQ-QTP-013 | WHEN a program asks quotapus for its models (`GET /v1/models`), quotapus shall answer with the models its configuration allows at the moment of the question. | test/quotapus-service.test.ts — "answers the question which models it serves", "answers the changed models after a change of the configuration" | UC-QTP-002 | verified |
| SRQ-QTP-015 | WHEN quotapus starts or reloads its configuration, quotapus shall write the models its configuration allows into its entry in the registry of the tools (`cmoniq-tools.json`), leaving the entries of the other tools as they are. | test/quotapus-registry.test.ts — "names the models that quotapus serves when it starts", "names the models of a changed configuration", "keeps every other tool of the registry" | UC-QTP-002 | verified |

## UC-QTP-003 — See the room left in my subscriptions

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-008 | WHEN quotapus is asked for the room left, quotapus shall answer, for each window of each subscription, with the share left, the time of the next reset and the time when the values were read, or that the state is unknown, with the reason. | test/quotapus-limits.test.ts — "answers, for every window, with the share left, the reset and the time of the reading", "names the tracked subscriptions with the reason that it cannot know them", "never carries the key in its answer", "shows the room left on the command line without reading a key", "reads the key of the subscription when the server serves as its own process"; the live call of the remains endpoint of MiniMax with the key of the subscription answered the room left of every window on 2026-12-05 | UC-QTP-003 | verified |

## UC-QTP-004 — Keep quotapus running on my machine

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-005 | quotapus shall accept requests only from its own machine. | test/quotapus-service.test.ts — "listens on the loopback interface only" | UC-QTP-004 | verified |
| SRQ-QTP-009 | WHILE the user session of the developer runs, quotapus shall run. | test/quotapus-service.test.ts — "answers the question whether it runs"; the unit of systemd --user runs the process with the session of the user and starts it again after it was killed; test/quotapus-unit.test.ts — "the unit of quotapus names the path of the tools of the user", "the writer of the unit refuses to write without the file of the unit" | UC-QTP-004 | verified |

## UC-QTP-005 — Plan batch tasks in the room I leave unused

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-011 | WHEN quotapus starts and whenever 15 minutes have passed since quotapus last planned, quotapus shall compute the room plan of each open batch task of rattorney from the room left at that time and write the room plan into each task whose stored room plan is missing or changed. | quotapus-pro/test/quotapus-plan.test.ts — "the plan of every open batch task is written into the task", "an unknown room gives every batch task the plan unknown with the reason", "a batch task of a model that left the configuration gets the plan unknown naming both models", "the planning repeats every 15 minutes"; quotapus-pro/test/quotapus-plan-batch.test.ts — "roomPlansEqual ignores writtenAt and distinguishes kind, windows, and unknown reason", "SRQ-QTP-011: single list read, one batched write on initial plan, zero writes on unchanged tick", "SRQ-QTP-011/016: partial failure in batched write logs succeeded tasks and returns failed ids"; the plans are written into a store of the tests, and no plan carries the key of the subscription; test/quotapus-unit.test.ts — "the unit of quotapus names the path of the tools of the user"; the plan of the batch task t-2a89ad was written by the service on 2026-12-10 (the window 2026-12-13T07:00Z-12:00Z) after the unit named the path of the tools of the user — before that the planning failed every 15 minutes with "spawn rattorney ENOENT" | UC-QTP-005 | verified |
| SRQ-QTP-012 | WHEN quotapus computes room plans for open batch tasks of rattorney, quotapus shall place open batch tasks in creation order into the 5-hour windows until the weekly reset according to the explicit `windowOrder` option of the subscription batch room in the configuration of quotapus (`"latest-first"` by default to place into the lowest developer-activity likelihood 5-hour windows starting from the latest equal-likelihood 5-hour window, `"earliest-first"` to place into the lowest developer-activity likelihood 5-hour windows starting from the earliest equal-likelihood 5-hour window, or `"immediate"` to place into the current 5-hour window first and remaining 5-hour windows earliest-first), keeping the expiring current 5-hour window first whenever remaining 5-hour window capacity does not exceed the remaining weekly share, using no more of any 5-hour window than the 5-hour maximum minus the developer reserve of the 5-hour window and no more of the week than the remaining weekly share minus the developer reserve across allocated 5-hour windows; IF `windowOrder` holds any value other than `"latest-first"`, `"earliest-first"`, or `"immediate"`, THEN quotapus shall refuse the configuration with a message naming the subscription, the field `windowOrder`, the invalid value, and the allowed values `"latest-first"`, `"earliest-first"`, and `"immediate"`. | test/quotapus-window-order.test.ts, quotapus-pro/test/quotapus-window-order.test.ts, quotapus-pro/test/quotapus-plan.test.ts, and quotapus-pro/test/quotapus-expiring.test.ts cover latest-first, earliest-first, and immediate placement, 5h and weekly developer reserves, expiring current window, and config refusal on invalid windowOrder values; quotapus-pro/test/quotapus-activity.test.ts covers activity likelihoods | UC-QTP-005 | verified |
| SRQ-QTP-014 | IF the model of an open batch task is not allowed by the configuration of quotapus when quotapus plans, THEN quotapus shall write into that task the room plan `unknown` whose reason names the model of the task and the models quotapus allows. | quotapus-pro/test/quotapus-plan.test.ts — "a batch task of a model that left the configuration gets the plan unknown naming both models" | UC-QTP-005 | verified |
| SRQ-QTP-016 | WHEN quotapus writes the room plan of a batch task, quotapus shall log the id of the task, the model of the task, the kind of the plan and, for the plan `windows`, the windows of the plan. | quotapus-pro/test/quotapus-plan.test.ts — TST-QTP-016: "the line of a written plan names the task, the model, the kind and the windows", "the line of a plan that is not windows names no windows" | UC-QTP-005 | verified |

## Several use cases

| ID | Requirement | Verification | Serves | State |
|---|---|---|---|---|
| SRQ-QTP-007 | IF quotapus cannot load a valid configuration with its subscription keys, THEN quotapus shall refuse that configuration with a message that names the reason. | test/quotapus-service.test.ts — "takes a changed configuration for the next request", "refuses a configuration that is not valid", "refuses to start with a configuration that cannot be loaded", "refuses to start with a key that cannot be read"; test/quotapus-logging.test.ts — "writes the refusal as an ERROR line with its event and its cause", "ends with the exit code of the run" | UC-QTP-002, UC-QTP-004 | verified |
| SRQ-QTP-017 | quotapus shall expose `quotapus telemetry [status\|preview\|enable\|mute\|disable\|reset-id] [--json]` and `quotapus feedback [--rating 1-5] [--category <cat>] [--summary <text>] [--origin human\|agent_assisted] [--dry-run\|--send] [--json]` delegating to `cmoniq-config` and redacting summaries through `cmon-logging`, shall report `telemetry` status (`dailyPulse`, `checkIns`) in `quotapus doctor --json`, shall opportunistically dispatch a `daily_pulse` when opted in and one opted-in `uninstall` pulse on `quotapus uninstall` without ever sending network requests while `dailyPulse` is `false`, shall clear `installId` when `quotapus uninstall --purge` removes the last registered Cmoniq tool, and shall record local command, refusal, and error counts in `$XDG_STATE_HOME/cmoniq/usage-state.json`. | Test — `test/telemetry-cli.test.ts` covers `quotapus telemetry`/`feedback` subcommands, `doctor --json` telemetry field, opt-in daily and uninstall pulses with zero network when off, `--purge` cleanup, and local usage recording. | UC-QTP-002, UC-QTP-004 | implemented |

## Reasons and limits

- **SRQ-QTP-001:** "only" is the positive form of "quotapus never switches to another model on its own". On 2026-12-10 Simon retired `SRQ-QTP-002` (`purpose` aliases and `knownTools` whitelist) so callers own model selection and any tiering/token-estimation hints directly.
- **SRQ-QTP-003:** On 2026-12-10 Simon simplified this row to pass provider errors straight through to the caller (without inspecting reset times on every call).
- **SRQ-QTP-005:** the workstation today. It is revisited with a stack on the board, where containers of the same machine will call quotapus.
- **SRQ-QTP-006:** The outcome of the call (answered, refused, failed) is the last word of the event of the line, not a field. The line replaces the usage log of its own that nothing read.
- **SRQ-QTP-007:** at a start, a refused configuration means that quotapus does not start; at a change (SRQ-QTP-010), quotapus keeps the previous configuration.
- **SRQ-QTP-008:** quotapus gives this answer to whoever asks — a tool, or the developer through the command.
- **SRQ-QTP-009:** proved by two checks: quotapus starts with the user session, and it runs again after it was killed. It never needs the startup script.
- **A failed model call** is handled gracefully by each tool. That is a development principle of the developer, not a requirement (Simon, 2026-12-05).
