/**
 * Tests for the manual-task subscription advisor (SRQ-QTP-024).
 *
 * Covers boundary cases, tie-breaking, exclusion safety, metamorphic/property invariants
 * (permutation invariance and monotonicity), HTTP route auth/validation, and CLI end-to-end
 * output including the compact `Recommended now:` footer inside `quotapus limits`.
 */

import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  ADVISE_STRATEGY,
  adviseSubscriptions,
  periodHoursOfWindow,
} from "../src/advise.js"
import { formatDurationUntil, renderAdvice, renderAdviceSummary } from "../src/advise-report.js"
import type { LimitsAnswer, LimitsSubscription } from "../src/limits.js"
import { renderLimits } from "../src/limits-report.js"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfigFor, call, KEY, runCli, scratch, startServer } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const BASE_NOW = new Date("2026-12-25T14:44:25.000Z")
const BASE_ISO = BASE_NOW.toISOString()

function hoursFromBase(hours: number): string {
  return new Date(BASE_NOW.getTime() + Math.round(hours * 3_600_000)).toISOString()
}

function makePoolSubscription(params: {
  id: string
  label: string
  source?: string
  note?: string
  pools: ReadonlyArray<{
    model: string
    weekShare?: number
    weekResetHours?: number
    fiveHourShare?: number
    fiveHourResetHours?: number
    fiveHourIdle?: boolean
    fiveHourUnknownReason?: string
  }>
}): LimitsSubscription {
  const windows: LimitsSubscription["windows"][number][] = []
  for (const pool of params.pools) {
    if (pool.weekShare !== undefined) {
      windows.push({
        id: `${pool.model}:week`,
        model: pool.model,
        window: "week",
        state: "known",
        shareLeft: pool.weekShare,
        ...(pool.weekResetHours !== undefined ? { resetAt: hoursFromBase(pool.weekResetHours) } : {}),
        readAt: BASE_ISO,
      })
    }
    if (pool.fiveHourUnknownReason !== undefined) {
      windows.push({
        id: `${pool.model}:5h`,
        model: pool.model,
        window: "5h",
        state: "unknown",
        reason: pool.fiveHourUnknownReason,
        readAt: BASE_ISO,
      })
    } else if (pool.fiveHourShare !== undefined) {
      windows.push({
        id: `${pool.model}:5h`,
        model: pool.model,
        window: "5h",
        state: "known",
        shareLeft: pool.fiveHourShare,
        ...(!pool.fiveHourIdle && pool.fiveHourResetHours !== undefined
          ? { resetAt: hoursFromBase(pool.fiveHourResetHours) }
          : {}),
        readAt: BASE_ISO,
      })
    }
  }
  return {
    id: params.id,
    label: params.label,
    state: "known",
    ...(params.source ? { source: params.source } : {}),
    ...(params.note ? { note: params.note } : {}),
    windows,
  }
}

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

describe("GET /v1/advise and quotapus advise CLI (SRQ-QTP-024)", () => {
  it("enforces bearer auth, rejects bad query params/methods, and serves ranked pools without leaking keys", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-advise-http-"))
    const bearerFixture = ["advise", "fixture", "bearer", "0123456789"].join("-")
    const now = new Date()
    const config = buildConfigFor(address)
    const server = new QuotapusServer({
      config: () => config,
      providerKey: () => KEY,
      subscriptionKey: () => KEY,
      apiToken: bearerFixture,
      stateDir: () => stateDir,
      now: () => now,
      extraRoute: createScheduleRouteHandler({
        stateDir: () => stateDir,
        onScheduleChange: () => {},
        now: () => now,
      }),
    })
    const port = await server.listen(0)

    try {
      // Unauthenticated request refused with 401.
      const unauth = await fetch(`http://127.0.0.1:${port}/v1/advise`)
      assert.equal(unauth.status, 401)

      // Push a Claude snapshot resetting in 24h with 60% weekly room left.
      const pushClaude = await fetch(`http://127.0.0.1:${port}/v1/limits/claude`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${bearerFixture}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "claude-statusline",
          readAt: now.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.7, resetAt: new Date(now.getTime() + 2 * 3_600_000).toISOString() },
            { model: "general", window: "week", shareLeft: 0.6, resetAt: new Date(now.getTime() + 24 * 3_600_000).toISOString() },
          ],
        }),
      })
      assert.equal(pushClaude.status, 200)

      // Method refusal and query parameter refusals.
      const wrongMethod = await fetch(`http://127.0.0.1:${port}/v1/advise`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(wrongMethod.status, 405)

      const badParam = await fetch(`http://127.0.0.1:${port}/v1/advise?bogus=1`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badParam.status, 400)

      const badSub = await fetch(`http://127.0.0.1:${port}/v1/advise?subscription=BAD!`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badSub.status, 400)

      const badFlag = await fetch(`http://127.0.0.1:${port}/v1/advise?allPools=maybe`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badFlag.status, 400)

      // Authenticated valid query.
      const ok = await fetch(`http://127.0.0.1:${port}/v1/advise`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(ok.status, 200)
      const bodyText = await ok.text()
      assert.equal(bodyText.includes(KEY), false, "must never leak provider subscription key")
      const body = JSON.parse(bodyText) as {
        recommended: Array<{ subscription: string; pool: string; rank: number }>
        excluded: Array<{ subscription: string; pool?: string; kind: string }>
      }
      assert.ok(body.recommended.some((c) => c.subscription === "claude" && c.pool === "general"))
      assert.ok(body.recommended.some((c) => c.subscription === "minimax" && c.pool === "general"))
      assert.ok(body.excluded.some((e) => e.subscription === "minimax" && e.pool === "video" && e.kind === "media_pool"))

      // CLI end-to-end via remote env (advise text, advise --json, --all-pools, limits footer).
      const remoteEnv = {
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: bearerFixture,
      }
      const cliText = await runCli(["advise"], remoteEnv)
      assert.equal(cliText.code, 0, cliText.stderr)
      assert.match(cliText.stdout, /Recommended subscriptions for manual tasks right now:/)
      assert.match(cliText.stdout, /1\. /)
      assert.match(cliText.stdout, /Not recommended:/)
      assert.equal(cliText.stdout.includes(KEY), false)

      const cliAllPools = await runCli(["advise", "--all-pools", "--json"], remoteEnv)
      assert.equal(cliAllPools.code, 0, cliAllPools.stderr)
      const parsedAll = JSON.parse(cliAllPools.stdout) as {
        includeAllPools: boolean
        recommended: Array<{ subscription: string; pool: string }>
      }
      assert.equal(parsedAll.includeAllPools, true)
      assert.ok(parsedAll.recommended.some((c) => c.subscription === "minimax" && c.pool === "video"))

      const cliFiltered = await runCli(["advise", "--subscription", "claude", "--json"], remoteEnv)
      assert.equal(cliFiltered.code, 0, cliFiltered.stderr)
      const parsedFiltered = JSON.parse(cliFiltered.stdout) as {
        subscriptionFilter: string
        recommended: Array<{ subscription: string }>
      }
      assert.equal(parsedFiltered.subscriptionFilter, "claude")
      assert.deepEqual(parsedFiltered.recommended.map((c) => c.subscription), ["claude"])

      const cliLimits = await runCli(["limits"], remoteEnv)
      assert.equal(cliLimits.code, 0, cliLimits.stderr)
      assert.match(cliLimits.stdout, /Recommended now:/)

      // CLI validation refusals (exit code 2).
      const missingSub = await runCli(["advise", "--subscription"], remoteEnv)
      assert.equal(missingSub.code, 2)
      assert.match(missingSub.stderr, /^REFUSED:/)

      const invalidSub = await runCli(["advise", "--subscription", "INVALID!"], remoteEnv)
      assert.equal(invalidSub.code, 2)
      assert.match(invalidSub.stderr, /^REFUSED:/)
    } finally {
      await server.close()
      await standIn.stop()
    }
  })

  it("works against a local loopback server using --config", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })
    const configPath = join(scratch, "advise-local.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        port,
        upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
        allowedModels: ["minimax-m3.1-flash"],
        subscriptionKeys: { minimax: "env://UNUSED_TEST_KEY" },
      }),
    )

    try {
      const answer = await call(port, undefined, "/v1/advise")
      assert.equal(answer.status, 200)
      assert.equal(answer.body.recommended[0].subscription, "minimax")
      assert.equal(answer.body.recommended[0].pool, "general")

      const cli = await runCli(["advise", "--config", configPath, "--json"], {
        QUOTAPUS_REMOTE_URL: "",
        QUOTAPUS_API_TOKEN: "",
      })
      assert.equal(cli.code, 0, cli.stderr)
      const parsed = JSON.parse(cli.stdout) as { recommended: Array<{ subscription: string; pool: string }> }
      assert.equal(parsed.recommended[0]?.subscription, "minimax")
      assert.equal(parsed.recommended[0]?.pool, "general")
    } finally {
      await server.close()
      await standIn.stop()
    }
  })
})
