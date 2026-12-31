/**
 * Fixed-clock policy, boundary, dismissal, provider-mapping, model-override, and
 * disabled-owner tests for Quotapus quota-advice (`t-2a66c8`, `SRQ-QTP-025`, `SRQ-RIZ-079`).
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  computeQuotaAdviceExpiresAt,
  evaluateMachineQuotaAdvice,
} from "../src/quota-advice-contribution.js"
import {
  QUOTA_ADVICE_MAX_AGE_MS,
  QUOTA_ADVICE_MIN_URGENCY_RATIO,
  evaluateQuotaSwitchNudge,
  inferSubscriptionFromModel,
  isQuotaAdviceOwnerDisabled,
  resolveActiveSubscription,
  type QuotaAdviceSnapshot,
} from "../src/quota-advice-policy.js"

const BASE_NOW_MS = Date.parse("2026-12-30T16:00:00.000Z")

function isoOffset(deltaMs: number, baseMs = BASE_NOW_MS): string {
  return new Date(baseMs + deltaMs).toISOString()
}

function makeSnapshot(
  overrides: Partial<QuotaAdviceSnapshot> = {},
  baseMs = BASE_NOW_MS,
): QuotaAdviceSnapshot {
  return {
    readAt: new Date(baseMs).toISOString(),
    recommended: [
      {
        rank: 1,
        subscription: "claude",
        label: "Claude",
        pool: "general",
        primaryUrgency: 2.5,
        reason: "57% week left (resets in 1d 16h, 1.49%/h)",
        week: { resetAt: isoOffset(40 * 3_600_000, baseMs) },
        fiveHour: { resetAt: isoOffset(3 * 3_600_000, baseMs) },
      },
      {
        rank: 2,
        subscription: "google",
        label: "Google",
        pool: "gemini",
        primaryUrgency: 1.5,
        reason: "95% week left (resets in 3d 1h, 0.89%/h)",
        week: { resetAt: isoOffset(73 * 3_600_000, baseMs) },
        fiveHour: { resetAt: isoOffset(3 * 3_600_000, baseMs) },
      },
    ],
    ...overrides,
  }
}

function writeToolsRegistry(dir: string, doc: unknown): NodeJS.ProcessEnv {
  const file = join(dir, "cmoniq-tools.json")
  writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2), "utf8")
  return { CMONIQ_TOOLS_FILE: file }
}

describe("quota-advice fixed-clock boundary rules (t-2a66c8)", () => {
  it("covers both sides of and equality at the 30-minute freshness boundary (past and future skew)", () => {
    const advice = makeSnapshot({}, BASE_NOW_MS)

    // Past age: 30m - 1ms (actionable), exact 30m (actionable), 30m + 1ms (stale/silent).
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS - 1),
      "readAt 30m-1ms ago must fire",
    )
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS),
      "readAt exactly 30m ago must fire (legacy > boundary)",
    )
    assert.equal(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS + 1),
      undefined,
      "readAt 30m+1ms ago must stay silent",
    )

    assert.equal(
      evaluateMachineQuotaAdvice(advice, { nowMs: BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS - 1 }).action,
      "publish",
    )
    assert.equal(
      evaluateMachineQuotaAdvice(advice, { nowMs: BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS }).action,
      "publish",
    )
    const staleMachine = evaluateMachineQuotaAdvice(advice, {
      nowMs: BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS + 1,
    })
    assert.equal(staleMachine.action, "withdraw")
    if (staleMachine.action === "withdraw") {
      assert.equal(staleMachine.suppressionReason, "stale-snapshot")
    }

    // Future clock skew: 30m - 1ms ahead (actionable), exact 30m ahead (actionable), 30m + 1ms ahead (silent).
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS - QUOTA_ADVICE_MAX_AGE_MS + 1),
      "readAt 30m-1ms in future must fire",
    )
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS - QUOTA_ADVICE_MAX_AGE_MS),
      "readAt exactly 30m in future must fire",
    )
    assert.equal(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS - QUOTA_ADVICE_MAX_AGE_MS - 1),
      undefined,
      "readAt 30m+1ms in future must stay silent",
    )
    const futureMachine = evaluateMachineQuotaAdvice(advice, {
      nowMs: BASE_NOW_MS - QUOTA_ADVICE_MAX_AGE_MS - 1,
    })
    assert.equal(futureMachine.action, "withdraw")
    if (futureMachine.action === "withdraw") {
      assert.equal(futureMachine.suppressionReason, "future-snapshot")
    }
  })

  it("covers both sides of and equality at urgency ratio (1.25x) and positive-urgency boundaries", () => {
    const base = makeSnapshot({}, BASE_NOW_MS)
    const topBase = base.recommended![0]!
    const activeBase = base.recommended![1]!

    // Urgency ratio boundaries: below 1.25x (silent), exact 1.25x (fires), above 1.25x (fires).
    const belowRatio = makeSnapshot({
      recommended: [
        { ...topBase, primaryUrgency: 1.25 * 2.0 - 0.0001 },
        { ...activeBase, primaryUrgency: 2.0 },
      ],
    })
    assert.equal(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice: belowRatio }, BASE_NOW_MS),
      undefined,
      "below 1.25x ratio must stay silent",
    )

    const exactRatio = makeSnapshot({
      recommended: [
        { ...topBase, primaryUrgency: QUOTA_ADVICE_MIN_URGENCY_RATIO * 2.0 },
        { ...activeBase, primaryUrgency: 2.0 },
      ],
    })
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice: exactRatio }, BASE_NOW_MS),
      "exact 1.25x ratio must fire",
    )

    const aboveRatio = makeSnapshot({
      recommended: [
        { ...topBase, primaryUrgency: QUOTA_ADVICE_MIN_URGENCY_RATIO * 2.0 + 0.0001 },
        { ...activeBase, primaryUrgency: 2.0 },
      ],
    })
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice: aboveRatio }, BASE_NOW_MS),
      "above 1.25x ratio must fire",
    )

    // Top urgency <= 0 boundary: negative (silent), exact 0 (silent), positive (fires when active absent).
    for (const badUrgency of [-0.01, 0]) {
      const nonPos = makeSnapshot({ recommended: [{ ...topBase, primaryUrgency: badUrgency }] })
      assert.equal(
        evaluateQuotaSwitchNudge({ program: "antigravity", advice: nonPos }, BASE_NOW_MS),
        undefined,
        `top.primaryUrgency=${badUrgency} must stay silent`,
      )
      const machineDecision = evaluateMachineQuotaAdvice(nonPos, { nowMs: BASE_NOW_MS })
      assert.equal(machineDecision.action, "withdraw")
      if (machineDecision.action === "withdraw") {
        assert.equal(machineDecision.suppressionReason, "non-positive-urgency")
      }
    }
    const tinyPositive = makeSnapshot({ recommended: [{ ...topBase, primaryUrgency: 0.001 }] })
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice: tinyPositive }, BASE_NOW_MS),
      "positive top urgency against absent active pool must fire",
    )

    // Active pool urgency <= 0 boundary: negative (fires), exact 0 (fires).
    for (const activeUrgency of [-0.1, 0]) {
      const activeZero = makeSnapshot({
        recommended: [
          { ...topBase, primaryUrgency: 0.5 },
          { ...activeBase, primaryUrgency: activeUrgency },
        ],
      })
      assert.ok(
        evaluateQuotaSwitchNudge({ program: "antigravity", advice: activeZero }, BASE_NOW_MS),
        `activePool.primaryUrgency=${activeUrgency} must fire`,
      )
    }
  })

  it("covers both sides of and equality at weekly and 5-hour reset boundaries", () => {
    const base = makeSnapshot({}, BASE_NOW_MS)
    const topBase = base.recommended![0]!
    const activeBase = base.recommended![1]!

    // Weekly reset: now - 1ms (silent), exact now (silent), now + 1ms (fires).
    for (const [delta, shouldFire] of [
      [-1, false],
      [0, false],
      [1, true],
    ] as const) {
      const snap = makeSnapshot({
        recommended: [
          { ...topBase, week: { resetAt: isoOffset(delta) }, fiveHour: { resetAt: isoOffset(3_600_000) } },
          activeBase,
        ],
      })
      const match = evaluateQuotaSwitchNudge({ program: "antigravity", advice: snap }, BASE_NOW_MS)
      assert.equal(match !== undefined, shouldFire, `week.resetAt delta=${delta}ms`)
      const machine = evaluateMachineQuotaAdvice(snap, { nowMs: BASE_NOW_MS })
      assert.equal(machine.action, shouldFire ? "publish" : "withdraw", `machine week.resetAt delta=${delta}ms`)
      if (!shouldFire && machine.action === "withdraw") {
        assert.equal(machine.suppressionReason, "reset-expired")
      }
    }

    // Five-hour reset: now - 1ms (silent), exact now (silent), now + 1ms (fires).
    for (const [delta, shouldFire] of [
      [-1, false],
      [0, false],
      [1, true],
    ] as const) {
      const snap = makeSnapshot({
        recommended: [
          { ...topBase, week: { resetAt: isoOffset(40 * 3_600_000) }, fiveHour: { resetAt: isoOffset(delta) } },
          activeBase,
        ],
      })
      const match = evaluateQuotaSwitchNudge({ program: "antigravity", advice: snap }, BASE_NOW_MS)
      assert.equal(match !== undefined, shouldFire, `fiveHour.resetAt delta=${delta}ms`)
      const machine = evaluateMachineQuotaAdvice(snap, { nowMs: BASE_NOW_MS })
      assert.equal(machine.action, shouldFire ? "publish" : "withdraw", `machine fiveHour.resetAt delta=${delta}ms`)
    }

    // computeQuotaAdviceExpiresAt picks the earliest reset when sooner than 30m+1ms, else readAt+30m+1ms.
    const soonReset = isoOffset(10 * 60_000)
    assert.equal(
      computeQuotaAdviceExpiresAt(BASE_NOW_MS, { ...topBase, fiveHour: { resetAt: soonReset } }),
      soonReset,
    )
    assert.equal(
      computeQuotaAdviceExpiresAt(BASE_NOW_MS, topBase),
      new Date(BASE_NOW_MS + QUOTA_ADVICE_MAX_AGE_MS + 1).toISOString(),
    )
  })
})

describe("quota-advice dismissals, provider mapping, model overrides, and disabled owner (t-2a66c8)", () => {
  it("enforces global, subscription-level, and pool-level dismissals with exact expiry boundaries", () => {
    // Global "*" dismissal: until = now + 1ms (silent), exact now (fires), now - 1ms (fires).
    const globalActive = makeSnapshot({ dismissals: [{ subscription: "*", until: isoOffset(1) }] })
    assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice: globalActive }, BASE_NOW_MS), undefined)
    const globalMachine = evaluateMachineQuotaAdvice(globalActive, { nowMs: BASE_NOW_MS })
    assert.equal(globalMachine.action, "withdraw")
    if (globalMachine.action === "withdraw") assert.equal(globalMachine.suppressionReason, "dismissed-global")

    const globalAtEquality = makeSnapshot({ dismissals: [{ subscription: "*", until: isoOffset(0) }] })
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice: globalAtEquality }, BASE_NOW_MS),
      "dismissal with until === now must be expired (fires)",
    )
    const globalPast = makeSnapshot({ dismissals: [{ subscription: "*", until: isoOffset(-1) }] })
    assert.ok(evaluateQuotaSwitchNudge({ program: "antigravity", advice: globalPast }, BASE_NOW_MS))

    // Subscription-level dismissal silences top subscription (any pool) but not other subscriptions.
    const subActive = makeSnapshot({ dismissals: [{ subscription: "claude", until: isoOffset(60_000) }] })
    assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice: subActive }, BASE_NOW_MS), undefined)
    const subMachine = evaluateMachineQuotaAdvice(subActive, { nowMs: BASE_NOW_MS })
    assert.equal(subMachine.action, "withdraw")
    if (subMachine.action === "withdraw") assert.equal(subMachine.suppressionReason, "dismissed-subscription")

    const otherSub = makeSnapshot({ dismissals: [{ subscription: "google", until: isoOffset(60_000) }] })
    assert.ok(evaluateQuotaSwitchNudge({ program: "antigravity", advice: otherSub }, BASE_NOW_MS))

    // Pool-level dismissal silences only matching subscription+pool; other pool still fires.
    const poolActive = makeSnapshot({
      dismissals: [{ subscription: "claude", pool: "general", until: isoOffset(60_000) }],
    })
    assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice: poolActive }, BASE_NOW_MS), undefined)
    const poolMachine = evaluateMachineQuotaAdvice(poolActive, { nowMs: BASE_NOW_MS })
    assert.equal(poolMachine.action, "withdraw")
    if (poolMachine.action === "withdraw") assert.equal(poolMachine.suppressionReason, "dismissed-pool")

    const otherPool = makeSnapshot({
      dismissals: [{ subscription: "claude", pool: "opus", until: isoOffset(60_000) }],
    })
    assert.ok(evaluateQuotaSwitchNudge({ program: "antigravity", advice: otherPool }, BASE_NOW_MS))
  })

  it("handles current subscription, provider mapping, and model overrides", () => {
    assert.equal(inferSubscriptionFromModel("claude-sonnet-4"), "claude")
    assert.equal(inferSubscriptionFromModel("anthropic/claude-opus-4"), "claude")
    assert.equal(inferSubscriptionFromModel("gemini-2.5-pro"), "google")
    assert.equal(inferSubscriptionFromModel("google/gemini-2.5-flash"), "google")
    assert.equal(inferSubscriptionFromModel("minimax-m3.1-flash"), "minimax")
    assert.equal(inferSubscriptionFromModel("openai/gpt-5-codex"), "openai")
    assert.equal(inferSubscriptionFromModel("gpt-5"), "openai")
    assert.equal(inferSubscriptionFromModel("o1-mini"), "openai")
    assert.equal(inferSubscriptionFromModel("o3"), "openai")
    assert.equal(inferSubscriptionFromModel("o4-mini"), "openai")
    assert.equal(inferSubscriptionFromModel("custom-local"), undefined)
    assert.equal(inferSubscriptionFromModel("   "), undefined)

    // Program defaults and model overrides.
    assert.equal(resolveActiveSubscription("claude-code", undefined), "claude")
    assert.equal(resolveActiveSubscription("codex", undefined), "openai")
    assert.equal(resolveActiveSubscription("antigravity", undefined), "google")
    assert.equal(resolveActiveSubscription("opencode", undefined), undefined)
    assert.equal(resolveActiveSubscription("claude-code", "gemini-2.5-pro"), "google")
    assert.equal(resolveActiveSubscription("antigravity", "claude-sonnet-4"), "claude")
    assert.equal(resolveActiveSubscription("opencode", "minimax-m3.1-flash"), "minimax")
    assert.equal(resolveActiveSubscription("antigravity", "custom-local"), "google")
    assert.equal(resolveActiveSubscription("opencode", "custom-local"), undefined)

    const advice = makeSnapshot({}, BASE_NOW_MS)
    // Already on #1 (claude-code): silent; model override away from #1 fires!
    assert.equal(evaluateQuotaSwitchNudge({ program: "claude-code", advice }, BASE_NOW_MS), undefined)
    const overriddenToGoogle = evaluateQuotaSwitchNudge(
      { program: "claude-code", model: "gemini-2.5-pro", advice },
      BASE_NOW_MS,
    )
    assert.equal(overriddenToGoogle?.activeSubscription, "google")
    assert.equal(overriddenToGoogle?.targetKey, "claude/general")

    // Model override onto #1 (antigravity running claude): silent!
    assert.equal(
      evaluateQuotaSwitchNudge({ program: "antigravity", model: "claude-sonnet-4", advice }, BASE_NOW_MS),
      undefined,
    )

    // OpenCode with minimax model fires; OpenCode without model stays silent.
    const opencodeMinimax = evaluateQuotaSwitchNudge(
      { program: "opencode", model: "minimax-m3.1-flash", advice },
      BASE_NOW_MS,
    )
    assert.equal(opencodeMinimax?.activeSubscription, "minimax")
    assert.equal(opencodeMinimax?.activePool, undefined)
    assert.equal(evaluateQuotaSwitchNudge({ program: "opencode", advice }, BASE_NOW_MS), undefined)

    // Codex (openai) is exhausted/absent -> fires with activePool undefined.
    const codexMatch = evaluateQuotaSwitchNudge({ program: "codex", advice }, BASE_NOW_MS)
    assert.equal(codexMatch?.activeSubscription, "openai")
    assert.equal(codexMatch?.activePool, undefined)
  })

  it("suppresses nudges when owner is disabled globally, per tool, per IDE, via env, or on malformed registry", () => {
    const dir = mkdtempSync(join(tmpdir(), "quotapus-disabled-owner-"))
    const advice = makeSnapshot({}, BASE_NOW_MS)
    try {
      const absentEnv: NodeJS.ProcessEnv = { CMONIQ_TOOLS_FILE: join(dir, "missing.json") }
      assert.equal(isQuotaAdviceOwnerDisabled(absentEnv), false)
      assert.ok(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, absentEnv))
      assert.equal(evaluateMachineQuotaAdvice(advice, { nowMs: BASE_NOW_MS, env: absentEnv }).action, "publish")

      const toolDisabledEnv = writeToolsRegistry(dir, {
        version: 1,
        tools: { quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: false } },
      })
      assert.equal(isQuotaAdviceOwnerDisabled(toolDisabledEnv), true)
      assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, toolDisabledEnv), undefined)
      const disabledDecision = evaluateMachineQuotaAdvice(advice, { nowMs: BASE_NOW_MS, env: toolDisabledEnv })
      assert.equal(disabledDecision.action, "withdraw")
      if (disabledDecision.action === "withdraw") {
        assert.equal(disabledDecision.suppressionReason, "owner-disabled")
      }

      const globalDisabledEnv = writeToolsRegistry(dir, {
        version: 1,
        enabled: false,
        tools: { quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: true } },
      })
      assert.equal(isQuotaAdviceOwnerDisabled(globalDisabledEnv), true)
      assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, globalDisabledEnv), undefined)

      const ideDisabledEnv = writeToolsRegistry(dir, {
        version: 1,
        tools: { quotapus: { enabled: true, ides: { antigravity: false } } },
      })
      assert.equal(isQuotaAdviceOwnerDisabled(ideDisabledEnv, "antigravity"), true)
      assert.equal(isQuotaAdviceOwnerDisabled(ideDisabledEnv, "codex"), false)
      assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, ideDisabledEnv), undefined)
      assert.ok(evaluateQuotaSwitchNudge({ program: "codex", advice }, BASE_NOW_MS, ideDisabledEnv))
      const machineIdeDecision = evaluateMachineQuotaAdvice(advice, { nowMs: BASE_NOW_MS, env: ideDisabledEnv })
      assert.equal(machineIdeDecision.action, "publish")
      if (machineIdeDecision.action === "publish") {
        assert.ok(machineIdeDecision.excludedPrograms.includes("antigravity"))
        assert.ok(machineIdeDecision.eligiblePrograms.includes("codex"))
      }

      const envOff: NodeJS.ProcessEnv = { ...absentEnv, CMONIQ_DISABLED: "1" }
      assert.equal(isQuotaAdviceOwnerDisabled(envOff), true)
      assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, envOff), undefined)

      const badEnv = writeToolsRegistry(dir, "{ not valid json")
      assert.equal(isQuotaAdviceOwnerDisabled(badEnv), true)
      assert.equal(evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS, badEnv), undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
