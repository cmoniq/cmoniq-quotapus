# Native Decision Record: quotapus Subscription-Advice Policy & Generic Contribution

- **Tasks:** `t-f0e47e` (`t-2a66c8`, `t-7da6b6`, `t-fa62e0`, `t-cc2f71`)
- **Owner:** `@cmoniq/cmoniq-quotapus` (sole owner of subscription-advice policy and wording; `rizzstructions` owns only generic advice delivery state)
- **Requirements:** `SRQ-QTP-025`, `SRQ-RIZ-079`, `SRQ-RIZ-040`, `SRQ-RIZ-109`, `SRQ-RIZ-110`, `SRQ-RIZ-111`
- **Proving sources:**
  - `src/quota-advice-policy.ts`
  - `src/quota-advice-contribution.ts`
  - `src/rizzstructions-publish.ts`
  - `rizzdeck/rizzdeck.json` and `rizzdeck/files/quota-advice.md`
  - `rizzplay/quotapus.json`
  - `test/quotapus-quota-advice-policy.test.ts` and `test/quotapus-quota-advice-contribution.test.ts`
  - `08_devOps_projects/rizzstructions/test/generic-advice-delivery-state.test.ts`, `test/quota-advice-cutover.test.ts`, and `test/contribution-packed-boundary.test.ts`

## 1. Underlying Need

Developers with multiple AI coding subscriptions (Claude, OpenAI, Google, MiniMax) frequently lose expiring weekly or 5-hour quota on one subscription while working in an IDE tied to another subscription that has plenty of time left. Checking `quotapus advise` manually before every chat turn does not scale, while loud or repetitive banners disrupt flow.

The workstation therefore needs a low-noise, dismissible, once-per-target switch nudge surfaced in interactive IDE sessions only when switching is genuinely worthwhile—with quotapus as the sole owner of quota policy and wording, and `rizzstructions` kept generic.

## 2. Available Evidence

quotapus holds authoritative local signals that neither the generic `rizzstructions` runtime nor an external onboarding agent owns:

1. **Ranked subscription advice (`AdviceAnswer`):** produced by `adviseSubscriptions()` from live/reported quota snapshots (`<stateDir>/quota-snapshots/`), 14-day burn-rate history (`<stateDir>/quota-history/`), five-hour cap configuration (`fiveHourMax`), and weekly drain latches (`<stateDir>/drain-latches.json`).
2. **Persistent dismissals (`<stateDir>/quota-advice-dismissals.json`, mode `0600`):** auto-expiring global (`*`), per-subscription, and per-pool snoozes written atomically by `POST /v1/advise/dismiss` and cleared by `DELETE /v1/advise/dismiss`.
3. **Owner enablement (`cmoniq-tools.json` + `CMONIQ_DISABLED=1`):** read through `@cmoniq/cmoniq-config` so disabled tools or disabled IDEs stay silent.
4. **Local `rizzstructions` capability discovery (`service.json`):** PID-verified loopback URL plus optional `contributionContract: 1` advertisement.
5. **Compiled contribution content (`rizzplay/quotapus.json`):** static three-form templates (`full`, `brief`, `nudge`), `factKeys`, `pace`, `maxAgeMs`, `settledBy`, and deterministic `sha256` content `digest` compiled by `@cmoniq/cmoniq-rizzler`.

*Note on independent comparison:* Any later independent onboarding comparison must not constrain this native implementation; quotapus retains its owner-only signals (burn-rate-adjusted urgency, private mode-`0600` dismissal store, live reset windows, and revision tracking) while publishing only minimal declared `contribute.facts` over the standard contract.

## 3. Intervention

1. **Policy & wording live in quotapus (`src/quota-advice-policy.ts`):** quotapus evaluates provider mapping, model overrides, freshness, urgency margin, reset expiration, global/subscription/pool dismissals, disabled-owner state, tip cadence, and exact three-form instruction wording.
2. **Compiled rizzdeck contribution (`quotapus/quota-advice`):** `rizzdeck/rizzdeck.json` declares `contributions[0]` with:
   - `id: "quota-advice"`, canonical `ref: "quotapus/quota-advice"`
   - `wireId: "quota-advice"` (preserves historical delivery and adherence ID)
   - `supersedesLegacyRuleId: "quota-advice"` (retained in compiled `rizzplay/quotapus.json` to prevent double emission if paired with an older `rizzstructions` build that still carries the retired legacy built-in rule; cut-over `rizzstructions` removed its built-in rule in `t-fa62e0`)
   - `on: ["prompt"]`, `priority: "low"`, `pace: { perRevision: true }`, `maxAgeMs: 1800000`
   - `settledBy` and `followUpChecks` matching `\bquotapus\s+advise\s+dismiss\b`
   - Closed `factKeys`: `targetKey`, `topSubscription`, `topLabel`, `topPool`, `topReason`, `activeSubscription`, `activeContext`, `dismissCommand`
   - Exact three-form wording and commands (`quotapus advise`, `quotapus advise dismiss --subscription <subscription>`, `quotapus advise dismiss`)
3. **Fail-open publisher (`src/rizzstructions-publish.ts`):**
   - Feature-detects `contributionContract: 1` in `service.json`.
   - When `contributionContract: 1` is advertised, publishes **only** `POST /state` (`scope: "machine"`, `contribute`) as active (when actionable) or `withdraw: true` (when suppressed), tracking monotonic revisions in `<stateDir>/quota-advice-contribution-state.json` (mode `0600`) so periodic refreshes of the same `#1` target keep the same revision while target switches or dismissal transitions bump the revision.
   - Falls back to the legacy `namespace: "quota-advice"` machine-state payload only when talking to older `rizzstructions` services whose `service.json` omits `contributionContract: 1` (skipped when owner is disabled).
4. **Generic delivery state in `rizzstructions` (`t-7da6b6`, `t-fa62e0`):**
   - `rizzstructions` holds zero quota-advice policy, provider mapping, or wording (`conditional-instructions/quota-advice.ts` and `companions/quotapus-session-state.ts` removed).
   - `rizzstructions` handles only generic contribution matching, pacing, expiry, confirmed handoff suppression (`POST /handoff`), restart persistence (`SessionMemory`), and standalone operation when `quotapus` is absent.

## 4. Expected Behaviour (Actionable vs. Silent)

| Policy rule | Actionable (nudge eligible) | Silent (suppressed / withdrawn) | Boundary at exact equality |
| :--- | :--- | :--- | :--- |
| **Owner enablement** | `quotapus` enabled (or unregistered standalone) and `CMONIQ_DISABLED !== "1"` | `CMONIQ_DISABLED=1`, registry `enabled: false`, `tools.quotapus.enabled: false`, per-IDE disabled, or unreadable registry | Disabled wins (fail-closed silent) |
| **Freshness (past age)** | `nowMs - readAtMs <= 1_800_000` (30 min) | `nowMs - readAtMs > 1_800_000` or missing/invalid `readAt` | `nowMs - readAtMs === 1_800_000` is **actionable** |
| **Freshness (future skew)** | `readAtMs - nowMs <= 1_800_000` (30 min) | `readAtMs - nowMs > 1_800_000` | `readAtMs - nowMs === 1_800_000` is **actionable** |
| **Top urgency** | `top.primaryUrgency > 0` (valid candidate fields) | No valid `#1` candidate or `top.primaryUrgency <= 0` | `top.primaryUrgency === 0` is **silent** |
| **Window reset** | Every reported `week.resetAt` and `fiveHour.resetAt` has `resetMs > nowMs` | Either `week.resetAt` or `fiveHour.resetAt` has `resetMs <= nowMs` | `resetMs === nowMs` is **silent** |
| **Global dismissal** | No active `subscription: "*"` entry with `untilMs > nowMs` | Active `subscription: "*"` entry with `untilMs > nowMs` | `untilMs === nowMs` is **expired (actionable)** |
| **Individual dismissal** | No active dismissal matching `top.subscription` (all pools) or `top.subscription + top.pool` | Active dismissal matching `top.subscription` (no `pool`) or `top.subscription` + `top.pool` with `untilMs > nowMs` | `untilMs === nowMs` is **expired (actionable)**; other pools stay **actionable** |
| **Provider mapping & model override** | Recognizable `model` overrides `program`; else `claude-code -> claude`, `codex -> openai`, `antigravity -> google`; resolved subscription `!== top.subscription` | Active subscription is `undefined` (e.g. `opencode` with no/unknown model) or equals `top.subscription` | `activeSubscription === top.subscription` is **silent** |
| **Urgency margin** | Active subscription absent from `recommended`, or `activePool.primaryUrgency <= 0`, or `top.primaryUrgency >= activePool.primaryUrgency * 1.25` | `activePool.primaryUrgency > 0` and `top.primaryUrgency < activePool.primaryUrgency * 1.25` | `top / active === 1.25` is **actionable**; `activePool.primaryUrgency === 0` is **actionable** |
| **Tip cadence** | `nudgedTarget !== targetKey` (first tip in session or `#1` target changed -> `revision` bumped) | `nudgedTarget === targetKey` (same `#1` target already confirmed in session -> same `revision`) | Same `targetKey` stays **silent**; new `targetKey` fires once |

## 5. Observable Quota Facts: Suppressed vs. Actionable Tip

A separate agent (without reading quotapus internal memory) can inspect four public/local surfaces:
- `quotapus advise --json` (or `GET /v1/advise`)
- `GET /state?scope=machine&contribution=quotapus/quota-advice` on local `rizzstructions`
- Bundled/installed `rizzplay/quotapus.json` (`contributions[]` entry)
- `cmoniq-tools.json` (`enabled`, `tools.quotapus.enabled`, `ides`)

| Case | Observable facts in `quotapus advise --json` & `cmoniq-tools.json` | Observable `quotapus/quota-advice` contribution state | Expected outcome |
| :--- | :--- | :--- | :--- |
| **Actionable tip** (e.g. Antigravity on Google while Claude `#1` is `2.5` vs Google `1.5`) | `readAt` within 30m of clock; `recommended[0]` = `claude/general` (`primaryUrgency: 2.5`, future `week.resetAt` & `fiveHour.resetAt`, non-empty `reason`); `recommended[1]` = `google/gemini` (`primaryUrgency: 1.5`, ratio `1.67 >= 1.25`); no matching active entry in `dismissals[]`; `quotapus` enabled | `state: "published"` (or `"handed_off"` after confirmed emission); `facts` holds `{ targetKey: "claude/general", topSubscription: "claude", topLabel: "Claude", topPool: "general", topReason, activeSubscription, activeContext, dismissCommand: "quotapus advise dismiss --subscription claude" }`; `match.excludePrograms` lists `["claude-code"]`; `expiresAt` = earliest reset or `readAt + 30m + 1ms` | Fires once on `"prompt"` with `id: "quota-advice"` (priority `low`) naming `Claude / general`, `quotapus advise`, and `quotapus advise dismiss --subscription claude` |
| **Suppressed: below 1.25x margin** | `recommended[0].primaryUrgency / activePool.primaryUrgency < 1.25` (e.g. `1.24 / 1.0`) | Program for that subscription is listed in `match.excludePrograms` (or `state: "withdrawn"` when no subscription meets the margin) | Silent for that subscription; other exhausted/lower subscriptions remain eligible |
| **Suppressed: already on `#1`** (or model override points to `#1`) | Active IDE/model resolves to `recommended[0].subscription` (e.g. `claude-code` or `antigravity` with `model: "claude-sonnet-4"`) | `#1`'s default program is in `match.excludePrograms`; `evaluateQuotaSwitchNudge` returns `undefined` | Silent |
| **Suppressed: unknown active subscription** | IDE has no default provider mapping (e.g. `opencode`) and no recognized model override | `resolveActiveSubscription(program, model)` returns `undefined`; `evaluateQuotaSwitchNudge` returns `undefined` | Silent |
| **Suppressed: stale or future snapshot** | `abs(nowMs - Date.parse(readAt)) > 1_800_000` | `state: "withdrawn"` (published withdrawal, `suppressionReason: "stale-snapshot"` or `"future-snapshot"`) or `state: "expired"` once `observedAt` ages past `maxAgeMs` / `expiresAt` | Silent |
| **Suppressed: expired reset window** | `recommended[0].week.resetAt <= now` or `recommended[0].fiveHour.resetAt <= now` | `state: "withdrawn"` (`suppressionReason: "reset-expired"`) or `state: "expired"` (`expiresAt <= now`) | Silent |
| **Suppressed: global / subscription / pool dismissal** | `dismissals[]` contains `{ subscription: "*", until > now }`, `{ subscription: top.subscription, until > now }`, or `{ subscription: top.subscription, pool: top.pool, until > now }` | `state: "withdrawn"` (`suppressionReason: "dismissed-global"` / `"dismissed-subscription"` / `"dismissed-pool"`); revision bumped on withdrawal | Silent; held context receives withdrawal notice |
| **Suppressed: no positive candidate** | `recommended` is `[]` or `recommended[0].primaryUrgency <= 0` | `state: "withdrawn"` (`suppressionReason: "no-candidate"` / `"non-positive-urgency"`) | Silent |
| **Suppressed: disabled owner** | `CMONIQ_DISABLED=1`, or `cmoniq-tools.json` has `enabled: false` or `tools.quotapus.enabled: false` | `state: "withdrawn"` (`suppressionReason: "owner-disabled"`); `rizzstructions` also ignores disabled owners | Silent |
| **Suppressed: already nudged (tip cadence)** | Same `recommended[0]` (`targetKey`) already confirmed delivered in session | `revision` unchanged across periodic refreshes; session ledger has `deliveredRevision >= revision` (or `settledRevision >= revision` after `quotapus advise dismiss`) | Silent until `#1` `targetKey` changes (bumping `revision`) or dismissal clears |

## 6. Separate Generic-Contract Follow-ups Flagged for Review

Throughout `t-f0e47e` (`t-2a66c8`, `t-7da6b6`, `t-fa62e0`, `t-cc2f71`), generic runtime code in `rizzstructions` and `rizzler` was kept strictly free of quota policy. Three optional generic-contract follow-ups remain flagged for separate review rather than folded into `t-f0e47e`:

1. **Model-override matching on machine-wide contributions (`rizzstructions/src/contributions/contribution-matcher.ts` & `rizzler`):**
   Today `ContributionPublicationMatch` supports `programs`, `excludePrograms`, `models`, `excludeModels`, `idePids`, `projects`, and `scopes`, and compiled `RizzdeckContributionMatch` adds regex `modelMatches` (which requires `sessionFacts.model` to be present). There is no `excludeModelMatches` regex and no disjunction for `(default-program IDE without overriding model) OR (any IDE with an overriding model)`. Without a generic matching extension (or per-session publication), a single machine-wide contribution cannot simultaneously fire for `claude-code` running `gemini-2.5-pro`, stay silent for `antigravity` running `claude-sonnet-4`, and stay silent for `opencode` with no model.
2. **Per-IDE `activeSubscription` / `activeContext` wording under one shared `wireId` (`rizzstructions/src/service/runtime-catalogue.ts` & `core/engine.ts`):**
   `RizzstructionsEngine` keys rules by `instruction.id = compiled.wireId ?? compiled.ref`, so multiple per-subscription contributions cannot share `wireId: "quota-advice"`. When a single machine-wide snapshot makes more than one subscription eligible (for example both `google` and `openai`), quotapus publishes `"your active subscription"` in machine-wide `contribute.facts` (while `renderQuotaAdviceInstruction(match)` and single-eligible-subscription machine publications emit the exact subscription name and pool reason).
3. **1 ms freshness-equality difference (`contribution-matcher.ts`):**
   `isContributionExpired` in `rizzstructions/src/contributions/contribution-matcher.ts` checks `nowMs - stored.observedAtMs >= compiled.maxAgeMs`, whereas quotapus's `evaluateQuotaSwitchNudge` checks `nowMs - readAtMs > 1_800_000` (so exact `1_800_000` ms is fresh in quotapus policy and expired under `>=`). quotapus encodes `expiresAt = readAtMs + 1_800_001` while `rizzdeck.json` declares `maxAgeMs: 1800000`; changing `contribution-matcher.ts` to `>` or standardizing on `>=` remains an optional generic-runtime follow-up.
