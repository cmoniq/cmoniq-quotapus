/**
 * Tests for Track 4 burn-rate and projected-waste quota history analytics (SRQ-QTP-027):
 * - Per-pool burn rate, projected unused room, depletion time, and pace classification
 * - Reset boundaries, resetAt jitter tolerance, and small rounding bounce suppression
 * - Honest insufficient_history guard and confidence tiers
 * - Seeded property & metamorphic tests (bounds, monotonicity, mutual exclusivity, permutation invariance)
 * - Bounded pace-aware ranking in `adviseSubscriptions` with static fallback
 * - End-to-end HTTP `GET /v1/limits/history?summary=1`, CLI `quotapus limits --history --summary`, and `GET /v1/advise`
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  QuotapusServer,
  adviseSubscriptions,
  analyzeQuotaHistory,
  computePaceAdjustedPressure,
  createScheduleRouteHandler,
  recordQuotaSnapshot,
  renderLimitsHistorySummary,
  type LimitsAnswer,
  type QuotaHistoryEntry,
} from "../src/index.js"
import { buildConfigFor, KEY, runCli } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const API_CRED = "invented-analytics-test-cred-0123456789"
const BASE_MS = Date.parse("2026-12-25T18:00:00.000Z")

function entryAt(
  subscription: string,
  offsetHours: number,
  windows: QuotaHistoryEntry["windows"],
  source = "test-cli",
): QuotaHistoryEntry {
  const iso = new Date(BASE_MS + offsetHours * 3_600_000).toISOString()
  return { subscription, label: subscription.toUpperCase(), source, readAt: iso, recordedAt: iso, windows }
}

function isoOffset(hours: number): string {
  return new Date(BASE_MS + hours * 3_600_000).toISOString()
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("SRQ-QTP-027: quota burn-rate and projected-waste analytics", () => {
  it("computes burn rate, projected waste, depletion, and pace statuses across pools", () => {
    const reset48 = isoOffset(48)
    const entries: QuotaHistoryEntry[] = [
      // Underburning pool: 0.72 -> 0.60 over 24h => 0.50%/h vs need 1.25%/h => projected 36% unused.
      entryAt("claude", -24, [{ model: "general", window: "week", shareLeft: 0.72, resetAt: reset48 }]),
      entryAt("claude", 0, [{ model: "general", window: "week", shareLeft: 0.6, resetAt: reset48 }]),
      // Overburning pool: 0.90 -> 0.50 over 20h => 2.00%/h vs need 1.04%/h => depletes in 25h.
      entryAt("google", -20, [{ model: "gemini", window: "week", shareLeft: 0.9, resetAt: reset48 }]),
      entryAt("google", 0, [{ model: "gemini", window: "week", shareLeft: 0.5, resetAt: reset48 }]),
      // On-pace pool: 0.74 -> 0.50 over 24h => 1.00%/h vs need 1.04%/h (paceRatio ~0.96).
      entryAt("minimax", -24, [
        { model: "general", window: "week", shareLeft: 0.74, resetAt: reset48 },
        { model: "idlepool", window: "5h", shareLeft: 1 },
      ]),
      entryAt("minimax", 0, [
        { model: "general", window: "week", shareLeft: 0.5, resetAt: reset48 },
        { model: "idlepool", window: "5h", shareLeft: 1 },
      ]),
      // Exhausted & expired pools.
      entryAt("openai", -10, [{ model: "codex", window: "week", shareLeft: 0.2, resetAt: reset48 }]),
      entryAt("openai", 0, [{ model: "codex", window: "week", shareLeft: 0, resetAt: reset48 }]),
      entryAt("stale", -4, [{ model: "general", window: "week", shareLeft: 0.5, resetAt: isoOffset(-1) }]),
      entryAt("stale", -2, [{ model: "general", window: "week", shareLeft: 0.4, resetAt: isoOffset(-1) }]),
    ]

    const summary = analyzeQuotaHistory(entries, { now: new Date(BASE_MS) })
    assert.equal(summary.totalEntries, entries.length)

    const claude = summary.pools.find((p) => p.subscription === "claude")!
    assert.equal(claude.state, "known")
    assert.equal(claude.paceStatus, "underburning")
    assert.equal(claude.confidence, "high")
    assert.ok(Math.abs((claude.burnRatePerHour ?? 0) - 0.005) < 1e-6)
    assert.ok(Math.abs((claude.projectedUnusedAtReset ?? 0) - 0.36) < 1e-3)
    assert.equal(claude.projectedDepletionHours, undefined)

    const google = summary.pools.find((p) => p.subscription === "google")!
    assert.equal(google.paceStatus, "overburning")
    assert.equal(google.confidence, "medium")
    assert.ok(Math.abs((google.burnRatePerHour ?? 0) - 0.02) < 1e-6)
    assert.equal(google.projectedUnusedAtReset, 0)
    assert.ok(Math.abs((google.projectedDepletionHours ?? 0) - 25) < 1e-3)
    assert.equal(google.projectedDepletionAt, isoOffset(25))

    const minimaxWeek = summary.pools.find((p) => p.subscription === "minimax" && p.window === "week")!
    assert.equal(minimaxWeek.paceStatus, "on_pace")

    const minimaxIdle = summary.pools.find((p) => p.subscription === "minimax" && p.model === "idlepool")!
    assert.equal(minimaxIdle.paceStatus, "idle")

    const openai = summary.pools.find((p) => p.subscription === "openai")!
    assert.equal(openai.paceStatus, "exhausted")
    assert.equal(openai.projectedUnusedAtReset, 0)

    const stale = summary.pools.find((p) => p.subscription === "stale")!
    assert.equal(stale.paceStatus, "expired")

    const rendered = renderLimitsHistorySummary({ summary })
    assert.match(rendered, /Quota burn-rate & projected-waste summary:/)
    assert.match(rendered, /underburning — ~36% projected unused at reset/)
    assert.match(rendered, /overburning — depletes in ~1d 1h/)
    assert.match(rendered, /on pace/)
  })

  it("handles window resets, resetAt jitter, and small rounding bounces without false consumption", () => {
    const oldReset = isoOffset(-10)
    const newReset = isoOffset(158)
    const newResetJitter = new Date(Date.parse(newReset) + 3 * 60_000).toISOString()

    const entries: QuotaHistoryEntry[] = [
      // Previous week segment: 0.30 -> 0.10 over 10h (consumption = 0.20)
      entryAt("claude", -20, [{ model: "general", window: "week", shareLeft: 0.3, resetAt: oldReset }]),
      entryAt("claude", -11, [{ model: "general", window: "week", shareLeft: 0.12, resetAt: oldReset }]),
      // Reset happened at -10h: shareLeft jumps to 1.00 and resetAt moves forward -> boundary!
      entryAt("claude", -9, [{ model: "general", window: "week", shareLeft: 1.0, resetAt: newReset }]),
      // Small +1% quantization bounce and 3-min resetAt jitter -> NOT a reset, zero consumption.
      entryAt("claude", -8, [{ model: "general", window: "week", shareLeft: 1.0, resetAt: newResetJitter }]),
      // Current week burn: 1.00 -> 0.80 over 8h (consumption = 0.20)
      entryAt("claude", 0, [{ model: "general", window: "week", shareLeft: 0.8, resetAt: newReset }]),
    ]

    const summary = analyzeQuotaHistory(entries, { now: new Date(BASE_MS) })
    const claude = summary.pools[0]!
    assert.equal(claude.resetCount, 1)
    assert.equal(claude.intervalCount, 3) // [-20,-11], [-9,-8], [-8,0]
    assert.ok(Math.abs(claude.observedHours - 18) < 1e-4)
    assert.ok(Math.abs(claude.observedConsumption - 0.38) < 1e-4)
    assert.ok(Math.abs((claude.burnRatePerHour ?? 0) - 0.38 / 18) < 1e-5)
  })

  it("reports insufficient_history honestly when samples or observed span are below threshold", () => {
    const reset48 = isoOffset(48)
    const reset4 = isoOffset(4)
    const entries: QuotaHistoryEntry[] = [
      // Only 1 reading -> insufficient.
      entryAt("solo", 0, [{ model: "general", window: "week", shareLeft: 0.7, resetAt: reset48 }]),
      // 2 weekly readings only 30m apart (<1h minimum) -> insufficient.
      entryAt("shortweek", -0.5, [{ model: "general", window: "week", shareLeft: 0.75, resetAt: reset48 }]),
      entryAt("shortweek", 0, [{ model: "general", window: "week", shareLeft: 0.7, resetAt: reset48 }]),
      // 2 5h readings 20m apart (>=15m minimum for 5h) -> known with low confidence!
      entryAt("fiveh", -1 / 3, [{ model: "general", window: "5h", shareLeft: 0.9, resetAt: reset4 }]),
      entryAt("fiveh", 0, [{ model: "general", window: "5h", shareLeft: 0.8, resetAt: reset4 }]),
    ]

    const summary = analyzeQuotaHistory(entries, { now: new Date(BASE_MS) })
    const solo = summary.pools.find((p) => p.subscription === "solo")!
    assert.equal(solo.state, "insufficient_history")
    assert.equal(solo.paceStatus, "insufficient_history")
    assert.equal(solo.confidence, "none")
    assert.equal(solo.burnRatePerHour, undefined)
    assert.match(solo.reason, /only 1 reading/)

    const shortWeek = summary.pools.find((p) => p.subscription === "shortweek")!
    assert.equal(shortWeek.state, "insufficient_history")
    assert.equal(shortWeek.burnRatePerHour, undefined)
    assert.match(shortWeek.reason, /need >= 1h/)

    const fiveh = summary.pools.find((p) => p.subscription === "fiveh")!
    assert.equal(fiveh.state, "known")
    assert.equal(fiveh.confidence, "low")
    assert.ok(Math.abs((fiveh.burnRatePerHour ?? 0) - 0.3) < 1e-4)
  })

  it("satisfies bounds, monotonicity, mutual-exclusivity, and permutation-invariance properties", () => {
    const rand = mulberry32(20261225)
    for (let trial = 0; trial < 30; trial += 1) {
      const horizonHours = 1 + rand() * 140
      const resetAt = isoOffset(horizonHours)
      const stepCount = 3 + Math.floor(rand() * 8)
      let share = 0.5 + rand() * 0.5
      let t = -(2 + rand() * 48)
      const span = -t
      const series: QuotaHistoryEntry[] = []
      for (let s = 0; s < stepCount; s += 1) {
        const readOffset = t + (span * s) / (stepCount - 1)
        series.push(entryAt("prop", readOffset, [{ model: "general", window: "week", shareLeft: share, resetAt }]))
        share = Math.max(0.01, share - rand() * 0.08)
      }

      const forward = analyzeQuotaHistory(series, { now: new Date(BASE_MS) })
      const shuffled = [...series].sort(() => rand() - 0.5)
      const permuted = analyzeQuotaHistory(shuffled, { now: new Date(BASE_MS) })
      assert.deepEqual(permuted, forward, `permutation invariance failed on trial ${trial}`)

      const pool = forward.pools[0]!
      assert.equal(pool.state, "known")
      assert.ok((pool.burnRatePerHour ?? -1) >= 0)
      assert.ok((pool.projectedUnusedAtReset ?? -1) >= 0)
      assert.ok((pool.projectedUnusedAtReset ?? 2) <= pool.currentShareLeft + 1e-9)
      if ((pool.projectedUnusedAtReset ?? 0) > 0) {
        assert.equal(pool.projectedDepletionHours, undefined, "unused room and depletion must be mutually exclusive")
      }

      // Monotonicity: higher burn rate must not increase effective pace-adjusted pressure.
      const req = pool.requiredRatePerHour!
      const pSlow = computePaceAdjustedPressure(req, { ...pool, burnRatePerHour: req * 0.2 }).effectivePressurePerHour
      const pFast = computePaceAdjustedPressure(req, { ...pool, burnRatePerHour: req * 1.5 }).effectivePressurePerHour
      assert.ok(pFast <= pSlow + 1e-12, "faster burn rate must monotonically reduce effective pressure")
      assert.ok(pFast >= req * 0.5 - 1e-12, "pace adjustment must remain bounded above 0.5 * requiredRate")
    }
  })

  it("applies bounded pace adjustment in adviseSubscriptions while preserving static fallback", () => {
    const reset40 = isoOffset(40)
    const reset168 = isoOffset(168)
    const reset4 = isoOffset(4)
    const nowIso = isoOffset(0)
    const limits: LimitsAnswer = {
      readAt: nowIso,
      subscriptions: [
        {
          id: "overburn",
          label: "Overburn",
          state: "known",
          windows: [
            { id: "general:week", model: "general", window: "week", state: "known", readAt: nowIso, shareLeft: 0.5, resetAt: reset40 },
            { id: "general:5h", model: "general", window: "5h", state: "known", readAt: nowIso, shareLeft: 0.8, resetAt: reset4 },
          ],
        },
        {
          id: "underburn",
          label: "Underburn",
          state: "known",
          windows: [
            { id: "general:week", model: "general", window: "week", state: "known", readAt: nowIso, shareLeft: 0.48, resetAt: reset40 },
            { id: "general:5h", model: "general", window: "5h", state: "known", readAt: nowIso, shareLeft: 0.8, resetAt: reset4 },
          ],
        },
        {
          id: "fresh",
          label: "Fresh",
          state: "known",
          windows: [
            { id: "general:week", model: "general", window: "week", state: "known", readAt: nowIso, shareLeft: 1.0, resetAt: reset168 },
            { id: "general:5h", model: "general", window: "5h", state: "known", readAt: nowIso, shareLeft: 1.0, resetAt: reset4 },
          ],
        },
      ],
    }

    // Without history: static weekly-pressure-first puts overburn (1.25%/h) ahead of underburn (1.20%/h).
    const staticAdvice = adviseSubscriptions(limits, { now: new Date(BASE_MS) })
    assert.equal(staticAdvice.paceAdjusted, undefined)
    assert.deepEqual(staticAdvice.recommended.map((c) => c.subscription), ["overburn", "underburn", "fresh"])

    // With 24h history: overburn burns 1.80%/h (0% projected waste) while underburn burns 0.10%/h (~44% waste).
    const history: QuotaHistoryEntry[] = [
      entryAt("overburn", -24, [{ model: "general", window: "week", shareLeft: 0.932, resetAt: reset40 }]),
      entryAt("overburn", 0, [{ model: "general", window: "week", shareLeft: 0.5, resetAt: reset40 }]),
      entryAt("underburn", -24, [{ model: "general", window: "week", shareLeft: 0.504, resetAt: reset40 }]),
      entryAt("underburn", 0, [{ model: "general", window: "week", shareLeft: 0.48, resetAt: reset40 }]),
    ]

    const paceAdvice = adviseSubscriptions(limits, { now: new Date(BASE_MS), history })
    assert.equal(paceAdvice.paceAdjusted, true)
    assert.deepEqual(paceAdvice.recommended.map((c) => c.subscription), ["underburn", "overburn", "fresh"])
    assert.equal(paceAdvice.recommended[0]?.burn?.paceStatus, "underburning")
    assert.match(paceAdvice.recommended[0]?.reason ?? "", /projected unused/)
    assert.equal(paceAdvice.recommended[1]?.burn?.paceStatus, "overburning")
    assert.match(paceAdvice.recommended[1]?.reason ?? "", /depletes in/)
  })

  it("serves GET /v1/limits/history?summary=1, quotapus limits --history --summary, and history-aware GET /v1/advise", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-analytics-e2e-"))
    const stateDir = join(tempDir, "state")
    const provider = new StandInProvider()
    const nowDate = new Date(BASE_MS)
    const reset40 = isoOffset(40)
    const reset4 = isoOffset(4)

    recordQuotaSnapshot(
      stateDir,
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-statusline",
        readAt: isoOffset(-24),
        windows: [
          { model: "general", window: "week", shareLeft: 0.74, resetAt: reset40 },
          { model: "general", window: "5h", shareLeft: 0.9, resetAt: reset4 },
        ],
      },
      { now: new Date(BASE_MS - 24 * 3_600_000) },
    )
    recordQuotaSnapshot(
      stateDir,
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-statusline",
        readAt: isoOffset(0),
        windows: [
          { model: "general", window: "week", shareLeft: 0.62, resetAt: reset40 },
          { model: "general", window: "5h", shareLeft: 0.85, resetAt: reset4 },
        ],
      },
      { now: nowDate },
    )

    try {
      const providerUrl = await provider.start()
      const server = new QuotapusServer({
        config: () => buildConfigFor(providerUrl),
        providerKey: () => KEY,
        subscriptionKey: () => undefined,
        apiToken: API_CRED,
        stateDir: () => stateDir,
        now: () => nowDate,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          onScheduleChange: () => {},
          now: () => nowDate,
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseUrl = `http://127.0.0.1:${port}`
      const remoteEnv = { QUOTAPUS_REMOTE_URL: baseUrl, QUOTAPUS_API_TOKEN: API_CRED }

      try {
        // 1. Invalid summary query parameter refused with 400.
        const badQuery = await fetch(`${baseUrl}/v1/limits/history?summary=bogus`, {
          headers: { authorization: `Bearer ${API_CRED}` },
        })
        assert.equal(badQuery.status, 400)

        // 2. CLI refuses --summary without --history (exit 2).
        const noHist = await runCli(["limits", "--summary"], remoteEnv)
        assert.equal(noHist.code, 2)
        assert.match(noHist.stderr, /require --history/)

        // 3. `quotapus limits --history --summary --json` and text output.
        const sumJson = await runCli(["limits", "--history", "--summary", "--subscription", "claude", "--json"], remoteEnv)
        assert.equal(sumJson.code, 0, sumJson.stderr)
        const parsed = JSON.parse(sumJson.stdout) as {
          entries: unknown[]
          summary: { pools: Array<{ subscription: string; window: string; paceStatus: string; projectedUnusedAtReset?: number }> }
        }
        assert.equal(parsed.entries.length, 2)
        const claudeWeek = parsed.summary.pools.find((p) => p.subscription === "claude" && p.window === "week")
        assert.equal(claudeWeek?.paceStatus, "underburning")
        assert.ok(Math.abs((claudeWeek?.projectedUnusedAtReset ?? 0) - 0.42) < 1e-3)

        const sumText = await runCli(["limits", "--history", "--summary", "--subscription", "claude"], remoteEnv)
        assert.equal(sumText.code, 0, sumText.stderr)
        assert.match(sumText.stdout, /Quota burn-rate & projected-waste summary:/)
        assert.match(sumText.stdout, /~42% projected unused at reset/)

        // 4. `GET /v1/advise` includes burn analytics automatically from stateDir history.
        const adviseRes = await fetch(`${baseUrl}/v1/advise`, {
          headers: { authorization: `Bearer ${API_CRED}` },
        })
        assert.equal(adviseRes.status, 200)
        const adviseBody = (await adviseRes.json()) as {
          paceAdjusted?: boolean
          recommended: Array<{ subscription: string; burn?: { paceStatus: string }; reason: string }>
        }
        assert.equal(adviseBody.paceAdjusted, true)
        assert.equal(adviseBody.recommended[0]?.subscription, "claude")
        assert.equal(adviseBody.recommended[0]?.burn?.paceStatus, "underburning")
        assert.match(adviseBody.recommended[0]?.reason ?? "", /projected unused/)
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
