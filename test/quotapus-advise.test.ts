/**
 * Tests for the manual-task subscription advisor (SRQ-QTP-024, WF-QTP-02).
 *
 * Covers boundary cases, tie-breaking, exclusion safety, metamorphic/property invariants
 * (permutation invariance and monotonicity), and the rendering of the advice and of the
 * compact `Recommended now:` footer inside `quotapus limits`.
 *
 * The route and the command line that answer the advice live in
 * `quotapus-advise-cli.test.ts`.
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  ADVISE_STRATEGY,
  adviseSubscriptions,
  periodHoursOfWindow,
} from "../src/advise.js"
import { formatDurationUntil, renderAdvice, renderAdviceSummary } from "../src/advise-report.js"
import type { LimitsAnswer, LimitsSubscription } from "../src/limits.js"
import { renderLimits } from "../src/limits-report.js"
import { BASE_ISO, BASE_NOW, hoursFromBase, makePoolSubscription } from "./advise-fixtures.js"

describe("adviseSubscriptions (SRQ-QTP-024)", () => {
  it("ranks realistic multi-provider pools by weekly expiration pressure and excludes blocked/media pools", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "minimax",
          label: "MiniMax",
          source: "minimax-api",
          pools: [
            { model: "general", weekShare: 0.63, weekResetHours: 57.26, fiveHourShare: 0.63, fiveHourResetHours: 0.26 },
            { model: "video", weekShare: 1, weekResetHours: 57.26, fiveHourShare: 1, fiveHourResetHours: 9.26 },
          ],
        }),
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          source: "claude-statusline",
          pools: [
            { model: "general", weekShare: 0.58, weekResetHours: 41.26, fiveHourShare: 0.71, fiveHourResetHours: 3.43 },
          ],
        }),
        makePoolSubscription({
          id: "google",
          label: "Google",
          source: "agy-cli",
          pools: [
            { model: "gemini", weekShare: 0.97, weekResetHours: 73.93, fiveHourShare: 0.91, fiveHourResetHours: 3.48 },
            { model: "3p", weekShare: 0.5, weekResetHours: 131.33, fiveHourShare: 1, fiveHourIdle: true },
          ],
        }),
        makePoolSubscription({
          id: "openai",
          label: "OpenAI",
          source: "codex-app-server",
          note: "rate_limit_reached",
          pools: [
            { model: "codex", weekShare: 0, weekResetHours: 31.87, fiveHourShare: 1, fiveHourResetHours: 5 },
          ],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, { now: BASE_NOW })
    assert.equal(advice.strategy, ADVISE_STRATEGY)
    assert.equal(advice.includeAllPools, false)
    assert.deepEqual(
      advice.recommended.map((item) => `${item.subscription}/${item.pool}`),
      ["claude/general", "google/gemini", "minimax/general", "google/3p"],
    )
    assert.deepEqual(
      advice.recommended.map((item) => item.rank),
      [1, 2, 3, 4],
    )
    assert.equal(advice.recommended[0]!.fiveHourActive, true)
    assert.equal(advice.recommended[3]!.fiveHourActive, false)
    assert.match(advice.recommended[3]!.reason, /window idle/)

    const mediaExcluded = advice.excluded.find((item) => item.pool === "video")
    assert.equal(mediaExcluded?.kind, "media_pool")
    const openaiExcluded = advice.excluded.find((item) => item.subscription === "openai")
    assert.equal(openaiExcluded?.kind, "rate_limited")
    assert.match(openaiExcluded?.reason ?? "", /codex week: 0% left/)

    // Passing includeAllPools surfaces the media pool.
    const allPools = adviseSubscriptions(limits, { now: BASE_NOW, includeAllPools: true })
    assert.equal(allPools.includeAllPools, true)
    assert.equal(
      allPools.recommended.some((item) => item.subscription === "minimax" && item.pool === "video"),
      true,
    )

    // Filtering by subscription narrows both recommended and excluded entries.
    const googleOnly = adviseSubscriptions(limits, { now: BASE_NOW, subscription: "google" })
    assert.equal(googleOnly.subscriptionFilter, "google")
    assert.deepEqual(
      googleOnly.recommended.map((item) => `${item.subscription}/${item.pool}`),
      ["google/gemini", "google/3p"],
    )
    assert.equal(googleOnly.excluded.length, 0)
  })

  it("never recommends a freshly reset subscription over one with room resetting soon", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "fresh",
          label: "Fresh",
          pools: [{ model: "general", weekShare: 1.0, weekResetHours: 168, fiveHourShare: 1.0, fiveHourResetHours: 5 }],
        }),
        makePoolSubscription({
          id: "expiring",
          label: "Expiring",
          pools: [{ model: "general", weekShare: 0.5, weekResetHours: 12, fiveHourShare: 0.6, fiveHourResetHours: 2 }],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, { now: BASE_NOW })
    assert.deepEqual(
      advice.recommended.map((item) => item.subscription),
      ["expiring", "fresh"],
    )
    assert.ok((advice.recommended[0]!.weeklyUrgency ?? 0) > (advice.recommended[1]!.weeklyUrgency ?? 0))
  })

  it("breaks equal weekly pressure ties by active 5h over idle, then soonest active 5h reset", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "idle-5h",
          label: "Idle",
          pools: [{ model: "general", weekShare: 0.5, weekResetHours: 50, fiveHourShare: 1, fiveHourIdle: true }],
        }),
        makePoolSubscription({
          id: "fresh-5h",
          label: "Fresh5h",
          pools: [{ model: "general", weekShare: 0.5, weekResetHours: 50, fiveHourShare: 0.9, fiveHourResetHours: 4.8 }],
        }),
        makePoolSubscription({
          id: "soon-5h",
          label: "Soon5h",
          pools: [{ model: "general", weekShare: 0.5, weekResetHours: 50, fiveHourShare: 0.4, fiveHourResetHours: 0.5 }],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, { now: BASE_NOW })
    assert.deepEqual(
      advice.recommended.map((item) => item.subscription),
      ["soon-5h", "fresh-5h", "idle-5h"],
    )
  })

  it("excludes pools with exhausted 5h, exhausted week, unknown gating windows, or past resets", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        {
          id: "unreported",
          label: "Unreported",
          state: "unknown",
          reason: "no snapshot yet",
          windows: [],
        },
        makePoolSubscription({
          id: "empty-5h",
          label: "Empty5h",
          pools: [{ model: "general", weekShare: 0.9, weekResetHours: 20, fiveHourShare: 0, fiveHourResetHours: 1 }],
        }),
        makePoolSubscription({
          id: "empty-week",
          label: "EmptyWeek",
          pools: [{ model: "general", weekShare: 0, weekResetHours: 20, fiveHourShare: 1, fiveHourResetHours: 4 }],
        }),
        makePoolSubscription({
          id: "unknown-5h",
          label: "Unknown5h",
          pools: [{ model: "general", weekShare: 0.8, weekResetHours: 20, fiveHourUnknownReason: "reset passed" }],
        }),
        makePoolSubscription({
          id: "stale-week",
          label: "StaleWeek",
          pools: [{ model: "general", weekShare: 0.8, weekResetHours: -0.1, fiveHourShare: 0.8, fiveHourResetHours: 2 }],
        }),
        makePoolSubscription({
          id: "five-hour-only",
          label: "FiveHourOnly",
          pools: [{ model: "general", fiveHourShare: 0.5, fiveHourResetHours: 0.001 }],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, { now: BASE_NOW })
    assert.deepEqual(
      advice.recommended.map((item) => item.subscription),
      ["five-hour-only"],
    )
    assert.equal(Number.isFinite(advice.recommended[0]!.primaryUrgency), true)
    assert.equal(advice.excluded.find((e) => e.subscription === "unreported")?.kind, "unknown")
    assert.equal(advice.excluded.find((e) => e.subscription === "empty-5h")?.kind, "exhausted")
    assert.equal(advice.excluded.find((e) => e.subscription === "empty-week")?.kind, "exhausted")
    assert.equal(advice.excluded.find((e) => e.subscription === "unknown-5h")?.kind, "unknown")
    assert.equal(advice.excluded.find((e) => e.subscription === "stale-week")?.kind, "stale")
  })

  it("satisfies permutation invariance, monotonicity, and safety invariants across seeded cases", () => {
    let seed = 0x51a7_900d
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }

    for (let trial = 0; trial < 80; trial += 1) {
      const subs: LimitsSubscription[] = []
      for (let i = 0; i < 6; i += 1) {
        const weekShare = Math.round((0.05 + nextRand() * 0.95) * 100) / 100
        const weekResetHours = 1 + nextRand() * 167
        const idle = nextRand() < 0.25
        const fiveHourShare = idle ? 1 : Math.round((0.05 + nextRand() * 0.95) * 100) / 100
        const fiveHourResetHours = 0.2 + nextRand() * 4.8
        subs.push(
          makePoolSubscription({
            id: `sub-${i}`,
            label: `Sub ${i}`,
            pools: [
              {
                model: i === 5 ? "video" : "general",
                weekShare,
                weekResetHours,
                fiveHourShare,
                fiveHourResetHours,
                fiveHourIdle: idle,
              },
            ],
          }),
        )
      }

      const forward = adviseSubscriptions({ readAt: BASE_ISO, subscriptions: subs }, { now: BASE_NOW })
      const reversed = adviseSubscriptions(
        { readAt: BASE_ISO, subscriptions: [...subs].reverse() },
        { now: BASE_NOW },
      )

      assert.deepEqual(
        forward.recommended.map((c) => `${c.subscription}/${c.pool}`),
        reversed.recommended.map((c) => `${c.subscription}/${c.pool}`),
        `permutation invariance failed on trial ${trial}`,
      )
      for (const candidate of forward.recommended) {
        assert.ok(candidate.usableShareLeft > 0)
        assert.notEqual(candidate.pool, "video")
      }

      // Monotonicity: boosting the lowest-ranked pool's weekly share and making its reset sooner
      // must never worsen its rank.
      const last = forward.recommended.at(-1)
      if (last) {
        const boostedSubs = subs.map((sub) => {
          if (sub.id !== last.subscription) return sub
          return {
            ...sub,
            windows: sub.windows.map((w) =>
              w.window === "week"
                ? {
                    ...w,
                    shareLeft: Math.min(1, (w.shareLeft ?? 0) + 0.35),
                    resetAt: hoursFromBase(Math.max(0.5, (last.week?.hoursUntilReset ?? 10) * 0.4)),
                  }
                : w,
            ),
          }
        })
        const afterBoost = adviseSubscriptions(
          { readAt: BASE_ISO, subscriptions: boostedSubs },
          { now: BASE_NOW },
        )
        const newRank = afterBoost.recommended.find((c) => c.subscription === last.subscription)?.rank ?? 99
        assert.ok(newRank <= last.rank, `monotonicity failed: rank moved from ${last.rank} to ${newRank}`)
      }
    }
  })

  it("formats durations and window periods accurately across boundaries", () => {
    assert.equal(formatDurationUntil(0.005), "<1m")
    assert.equal(formatDurationUntil(16 / 60), "16m")
    assert.equal(formatDurationUntil(3), "3h")
    assert.equal(formatDurationUntil(3 + 26 / 60), "3h 26m")
    assert.equal(formatDurationUntil(48), "2d")
    assert.equal(formatDurationUntil(48 + 9), "2d 9h")
    assert.equal(periodHoursOfWindow("week"), 168)
    assert.equal(periodHoursOfWindow("5h"), 5)
    assert.equal(periodHoursOfWindow("day"), 24)
    assert.equal(periodHoursOfWindow("12h"), 12)
    assert.equal(periodHoursOfWindow("30d"), 720)
  })

  it("renders full advice, empty advice, and compact limits footer", () => {
    const empty = adviseSubscriptions({ readAt: BASE_ISO, subscriptions: [] }, { now: BASE_NOW })
    assert.match(renderAdvice(empty), /No eligible subscription pool/)
    assert.match(renderAdviceSummary(empty), /Recommended now: none/)

    const populated: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [{ model: "general", weekShare: 0.58, weekResetHours: 41.26, fiveHourShare: 0.71, fiveHourResetHours: 3.43 }],
        }),
      ],
    }
    const renderedLimits = renderLimits(populated)
    assert.match(renderedLimits, /Recommended now:/)
    assert.match(renderedLimits, /1\. Claude \/ general \(claude\)/)
  })
})
