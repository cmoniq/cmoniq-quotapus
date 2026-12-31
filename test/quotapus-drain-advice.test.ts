/**
 * Tests for weekly drain start timing (`drainStartAt` / `drainNow`) on eligible advice
 * candidates (SRQ-QTP-030, WF-QTP-02).
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { adviseSubscriptions } from "../src/advise.js"
import { drainLatchesPath, readActiveDrainLatches } from "../src/advise-drain-latch.js"
import type { LimitsAnswer } from "../src/limits.js"
import { recordQuotaSnapshot } from "../src/quota-store.js"
import { QuotapusServer } from "../src/server.js"
import { BASE_ISO, BASE_NOW, hoursFromBase, makePoolSubscription } from "./advise-fixtures.js"
import { buildConfig, KEY } from "./helpers.js"

describe("SRQ-QTP-030: weekly drain start advice (drainStartAt and drainNow)", () => {
  it("computes exact drainStartAt and drainNow for idle 5h windows (Claude 0.13/26% -> 10h, Gemini 0.25/25% -> 5h)", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [
            { model: "general", weekShare: 0.26, weekResetHours: 24, fiveHourShare: 1, fiveHourIdle: true },
          ],
        }),
        makePoolSubscription({
          id: "google",
          label: "Google",
          pools: [
            { model: "gemini", weekShare: 0.25, weekResetHours: 24, fiveHourShare: 1, fiveHourIdle: true },
          ],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, {
      now: BASE_NOW,
      fiveHourMax: { claude: 0.13, "google/gemini": 0.25 },
    })

    const claude = advice.recommended.find((c) => c.subscription === "claude")
    assert.equal(claude?.drain?.status, "known")
    if (claude?.drain?.status === "known") {
      // 26% / 13% = 2 windows -> 10h before reset (24h - 10h = 14h from BASE_NOW).
      assert.equal(claude.drain.drainStartAt, hoursFromBase(14))
      assert.equal(claude.drain.drainNow, false)
      assert.equal(claude.drain.windowsNeeded, 2)
      assert.equal(claude.drain.fiveHourMax, 0.13)
    }

    const gemini = advice.recommended.find((c) => c.subscription === "google" && c.pool === "gemini")
    assert.equal(gemini?.drain?.status, "known")
    if (gemini?.drain?.status === "known") {
      // 25% / 25% = 1 window -> 5h before reset (24h - 5h = 19h from BASE_NOW).
      assert.equal(gemini.drain.drainStartAt, hoursFromBase(19))
      assert.equal(gemini.drain.drainNow, false)
      assert.equal(gemini.drain.windowsNeeded, 1)
      assert.equal(gemini.drain.fiveHourMax, 0.25)
    }

    // At exactly 10h before reset for Claude, drainNow flips to true.
    const atClaudeStart = new Date(BASE_NOW.getTime() + 14 * 3_600_000)
    const atStartAdvice = adviseSubscriptions(limits, {
      now: atClaudeStart,
      fiveHourMax: { claude: 0.13, "google/gemini": 0.25 },
    })
    const claudeAtStart = atStartAdvice.recommended.find((c) => c.subscription === "claude")
    assert.equal(claudeAtStart?.drain?.status, "known")
    if (claudeAtStart?.drain?.status === "known") {
      assert.equal(claudeAtStart.drain.drainStartAt, hoursFromBase(14))
      assert.equal(claudeAtStart.drain.drainNow, true)
    }
  })

  it("handles active 5h windows, overdue remainders (drainNow=true), and zero expiring share (drainNow=false)", () => {
    // Active 5h window resetting in 2h with 0.50 left (weekly-equivalent = 0.065),
    // weekly reset in 9h (only 1 full 5h window = 0.13 fits after 5h reset; 0.065 + 0.13 = 0.195 < 0.26).
    const overdueLimits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [
            { model: "general", weekShare: 0.26, weekResetHours: 9, fiveHourShare: 0.5, fiveHourResetHours: 2 },
          ],
        }),
      ],
    }

    const overdueAdvice = adviseSubscriptions(overdueLimits, {
      now: BASE_NOW,
      fiveHourMax: { claude: 0.13 },
    })
    const overdue = overdueAdvice.recommended[0]
    assert.equal(overdue?.drain?.status, "known")
    if (overdue?.drain?.status === "known") {
      assert.equal(overdue.drain.drainNow, true)
      assert.ok(Date.parse(overdue.drain.drainStartAt) <= BASE_NOW.getTime())
      assert.ok(Math.abs(overdue.drain.remainingCapacity - (0.5 * 0.13 + 0.13)) < 1e-9)
    }

    // Active 5h window resetting in 2h, weekly reset in 30h -> drain fits completely after 5h reset (at 20h from now).
    const futureActiveLimits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [
            { model: "general", weekShare: 0.26, weekResetHours: 30, fiveHourShare: 0.4, fiveHourResetHours: 2 },
          ],
        }),
      ],
    }
    const futureActiveAdvice = adviseSubscriptions(futureActiveLimits, {
      now: BASE_NOW,
      fiveHourMax: { claude: 0.13 },
    })
    const futureActive = futureActiveAdvice.recommended[0]
    assert.equal(futureActive?.drain?.status, "known")
    if (futureActive?.drain?.status === "known") {
      assert.equal(futureActive.drain.drainStartAt, hoursFromBase(20))
      assert.equal(futureActive.drain.drainNow, false)
    }

    // Zero expiring share (burn history shows pool will naturally finish all weekly quota before reset) -> drainNow=false.
    const weekResetIso = hoursFromBase(10)
    const tMinus4h = new Date(BASE_NOW.getTime() - 4 * 3_600_000).toISOString()
    const fastBurnHistory = [
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-stream-json",
        recordedAt: tMinus4h,
        readAt: tMinus4h,
        windows: [{ model: "general", window: "week", shareLeft: 0.7, resetAt: weekResetIso }],
      },
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-stream-json",
        recordedAt: BASE_ISO,
        readAt: BASE_ISO,
        windows: [{ model: "general", window: "week", shareLeft: 0.3, resetAt: weekResetIso }],
      },
    ]
    const zeroExpiringLimits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [
            { model: "general", weekShare: 0.3, weekResetHours: 10, fiveHourShare: 0.8, fiveHourResetHours: 2 },
          ],
        }),
      ],
    }
    const zeroExpiringAdvice = adviseSubscriptions(zeroExpiringLimits, {
      now: BASE_NOW,
      fiveHourMax: { claude: 0.13 },
      history: fastBurnHistory,
    })
    const zeroExpiring = zeroExpiringAdvice.recommended[0]
    assert.equal(zeroExpiring?.drain?.status, "known")
    if (zeroExpiring?.drain?.status === "known") {
      assert.equal(zeroExpiring.drain.expiringShare, 0)
      assert.equal(zeroExpiring.drain.drainNow, false)
    }
  })

  it("reports drain status unknown with explicit missing-field reason when fiveHourMax, weekly window, or weekly reset is absent", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          pools: [
            { model: "general", weekShare: 0.5, weekResetHours: 20, fiveHourShare: 0.8, fiveHourResetHours: 2 },
          ],
        }),
        makePoolSubscription({
          id: "five-hour-only",
          label: "FiveHourOnly",
          pools: [{ model: "general", fiveHourShare: 0.7, fiveHourResetHours: 2 }],
        }),
        makePoolSubscription({
          id: "idle-week",
          label: "IdleWeek",
          pools: [{ model: "general", weekShare: 1.0, fiveHourShare: 0.8, fiveHourResetHours: 2 }],
        }),
      ],
    }

    const advice = adviseSubscriptions(limits, {
      now: BASE_NOW,
      fiveHourMax: { "five-hour-only": 0.2, "idle-week": 0.2 },
    })

    const noMax = advice.recommended.find((c) => c.subscription === "claude")
    assert.equal(noMax?.drain?.status, "unknown")
    assert.match(noMax?.drain?.reason ?? "", /fiveHourMax/i)

    const noWeek = advice.recommended.find((c) => c.subscription === "five-hour-only")
    assert.equal(noWeek?.drain?.status, "unknown")
    assert.match(noWeek?.drain?.reason ?? "", /weekly window/i)

    const noWeekReset = advice.recommended.find((c) => c.subscription === "idle-week")
    assert.equal(noWeekReset?.drain?.status, "unknown")
    assert.match(noWeekReset?.drain?.reason ?? "", /weekly reset/i)
  })

  it("latches drainNow=true once begun even when burn lowers projectedUnusedAtReset, survives restart, and clears on reset or 0% left", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-drain-latch-"))
    const config = buildConfig({ batchRooms: {}, fiveHourMax: { claude: 0.13 } })
    let now = new Date("2026-12-28T10:00:00.000Z")
    const weekResetIso = "2026-12-28T20:00:00.000Z" // 10h ahead
    const fiveHourResetIso = "2026-12-28T13:00:00.000Z"

    const startAdviceServer = async (): Promise<{ server: QuotapusServer; baseUrl: string }> => {
      const server = new QuotapusServer({
        config: () => config,
        providerKey: () => KEY,
        stateDir: () => stateDir,
        now: () => now,
      })
      const port = await server.listen(0, "127.0.0.1")
      return { server, baseUrl: `http://127.0.0.1:${port}` }
    }

    // Seed Claude at 10h before reset with 26% left -> drainStartAt = now, drainNow = true.
    recordQuotaSnapshot(
      stateDir,
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-stream-json",
        readAt: now.toISOString(),
        windows: [
          { model: "general", window: "5h", shareLeft: 1.0 },
          { model: "general", window: "week", shareLeft: 0.26, resetAt: weekResetIso },
        ],
      },
      { now },
    )

    let instance = await startAdviceServer()
    try {
      const first = (await (await fetch(`${instance.baseUrl}/v1/advise?subscriptions=claude`)).json()) as {
        recommended: Array<{ drain?: { status: string; drainNow?: boolean; latched?: boolean } }>
      }
      assert.equal(first.recommended[0]?.drain?.status, "known")
      assert.equal(first.recommended[0]?.drain?.drainNow, true)
      assert.equal(statSync(drainLatchesPath(stateDir)).mode & 0o777, 0o600)
      assert.equal(readActiveDrainLatches(stateDir, now).length, 1)

      // Restart server and simulate fast drain burn (26% -> 14% in 2h = 6%/h -> projectedUnusedAtReset = 0).
      await instance.server.close()
      now = new Date("2026-12-28T12:00:00.000Z")
      recordQuotaSnapshot(
        stateDir,
        {
          subscription: "claude",
          label: "Claude",
          source: "claude-stream-json",
          readAt: now.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.7, resetAt: fiveHourResetIso },
            { model: "general", window: "week", shareLeft: 0.14, resetAt: weekResetIso },
          ],
        },
        { now },
      )
      instance = await startAdviceServer()

      const afterBurnRestart = (await (
        await fetch(`${instance.baseUrl}/v1/advise?subscriptions=claude`)
      ).json()) as {
        recommended: Array<{
          burn?: { projectedUnusedAtReset?: number }
          drain?: { status: string; drainNow?: boolean; latched?: boolean; expiringShare?: number }
        }>
      }
      assert.equal(afterBurnRestart.recommended[0]?.drain?.status, "known")
      assert.equal(afterBurnRestart.recommended[0]?.drain?.expiringShare, 0)
      assert.equal(afterBurnRestart.recommended[0]?.drain?.drainNow, true)
      assert.equal(afterBurnRestart.recommended[0]?.drain?.latched, true)

      // Once weekly quota hits 0% left, latch clears.
      now = new Date("2026-12-28T14:00:00.000Z")
      recordQuotaSnapshot(
        stateDir,
        {
          subscription: "claude",
          label: "Claude",
          source: "claude-stream-json",
          readAt: now.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.5, resetAt: "2026-12-28T18:00:00.000Z" },
            { model: "general", window: "week", shareLeft: 0, resetAt: weekResetIso },
          ],
        },
        { now },
      )
      const zeroRes = (await (await fetch(`${instance.baseUrl}/v1/advise?subscriptions=claude`)).json()) as {
        recommended: unknown[]
      }
      assert.deepEqual(zeroRes.recommended, [])
      assert.equal(readActiveDrainLatches(stateDir, now).length, 0)

      // Fresh week with new resetAt (7 days ahead) starts unlatched with drainNow=false.
      now = new Date("2026-12-28T20:05:00.000Z")
      recordQuotaSnapshot(
        stateDir,
        {
          subscription: "claude",
          label: "Claude",
          source: "claude-stream-json",
          readAt: now.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 1.0 },
            { model: "general", window: "week", shareLeft: 0.26, resetAt: "2027-01-04T20:00:00.000Z" },
          ],
        },
        { now },
      )
      const nextWeek = (await (await fetch(`${instance.baseUrl}/v1/advise?subscriptions=claude`)).json()) as {
        recommended: Array<{ drain?: { status: string; drainNow?: boolean; latched?: boolean } }>
      }
      assert.equal(nextWeek.recommended[0]?.drain?.status, "known")
      assert.equal(nextWeek.recommended[0]?.drain?.drainNow, false)
      assert.equal(nextWeek.recommended[0]?.drain?.latched, undefined)
    } finally {
      await instance.server.close()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
