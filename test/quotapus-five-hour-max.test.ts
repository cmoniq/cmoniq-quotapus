/**
 * Tests for general per-subscription / per-pool `fiveHourMax` startup config validation and
 * `GET /limits` / `quotapus limits --json` enrichment without `batchRooms` (SRQ-QTP-031, WF-QTP-02).
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { parseConfig } from "../src/config.js"
import { resolveFiveHourMax, validateFiveHourMaxValue } from "../src/five-hour-max.js"
import type { LimitsAnswer } from "../src/limits.js"
import { readLimits } from "../src/limits.js"
import { recordQuotaSnapshot } from "../src/quota-store.js"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfig, buildConfigFor, KEY, runCli } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

describe("SRQ-QTP-031: general fiveHourMax config validation and /limits enrichment", () => {
  it("accepts subscription and subscription/pool fiveHourMax without batchRooms and refuses invalid values", () => {
    const valid = parseConfig(
      JSON.stringify({
        port: 8791,
        upstream: { baseUrl: "http://127.0.0.1:9/v1", provider: "minimax" },
        allowedModels: ["minimax-m3.1-flash"],
        subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
        fiveHourMax: {
          minimax: 0.1,
          claude: 0.13,
          "google/gemini": 0.25,
        },
      }),
    )
    assert.equal(valid.ok, true)
    if (!valid.ok) return
    assert.deepEqual(valid.config.fiveHourMax, {
      minimax: 0.1,
      claude: 0.13,
      "google/gemini": 0.25,
    })
    assert.equal(resolveFiveHourMax(valid.config, "minimax", "general"), 0.1)
    assert.equal(resolveFiveHourMax(valid.config, "claude", "general"), 0.13)
    assert.equal(resolveFiveHourMax(valid.config, "google", "gemini"), 0.25)
    assert.equal(resolveFiveHourMax(valid.config, "google", "3p"), undefined)

    // Non-finite numbers (NaN, Infinity) rejected by value validator.
    assert.equal(validateFiveHourMaxValue(Number.NaN, "claude").ok, false)
    assert.equal(validateFiveHourMaxValue(Number.POSITIVE_INFINITY, "claude").ok, false)

    // Startup config refusal for 0, negative, > 1, non-number, and bad keys.
    for (const badFiveHourMax of [
      "not-an-object",
      { claude: 0 },
      { claude: -0.1 },
      { claude: 1.01 },
      { claude: "0.13" },
      { "BAD!": 0.2 },
      { "google/gemini/extra": 0.25 },
      { "google/": 0.25 },
    ]) {
      const parsed = parseConfig(
        JSON.stringify({
          port: 8791,
          upstream: { baseUrl: "http://127.0.0.1:9/v1", provider: "minimax" },
          allowedModels: ["minimax-m3.1-flash"],
          subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
          fiveHourMax: badFiveHourMax,
        }),
      )
      assert.equal(parsed.ok, false, `expected config refusal for ${JSON.stringify(badFiveHourMax)}`)
      if (!parsed.ok) assert.match(parsed.reason, /fiveHourMax/)
    }
  })

  it("attaches fiveHourMax and weeklyEquivalentLeft on GET /limits and quotapus limits --json without batchRooms", async () => {
    const standIn = new StandInProvider()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-fhm-limits-"))
    const now = new Date()
    const reset5h = new Date(now.getTime() + 3 * 3_600_000).toISOString()
    const resetWeek = new Date(now.getTime() + 40 * 3_600_000).toISOString()

    recordQuotaSnapshot(
      stateDir,
      {
        subscription: "claude",
        label: "Claude",
        source: "claude-stream-json",
        readAt: now.toISOString(),
        windows: [
          { model: "general", window: "5h", shareLeft: 0.5, resetAt: reset5h },
          { model: "general", window: "week", shareLeft: 0.6, resetAt: resetWeek },
        ],
      },
      { now },
    )
    recordQuotaSnapshot(
      stateDir,
      {
        subscription: "google",
        label: "Google",
        source: "agy-cli",
        readAt: now.toISOString(),
        windows: [
          { model: "gemini", window: "5h", shareLeft: 0.8, resetAt: reset5h },
          { model: "gemini", window: "week", shareLeft: 0.9, resetAt: resetWeek },
          { model: "3p", window: "5h", shareLeft: 1.0 },
          { model: "3p", window: "week", shareLeft: 0.5, resetAt: resetWeek },
        ],
      },
      { now },
    )

    try {
      const address = await standIn.start()
      const config = buildConfigFor(address)
      const configWithFiveHourMax = buildConfig({
        ...config,
        batchRooms: {},
        fiveHourMax: { minimax: 0.1, claude: 0.13, "google/gemini": 0.25 },
      })

      const direct = await readLimits({
        config: () => configWithFiveHourMax,
        subscriptionKey: () => KEY,
        stateDir: () => stateDir,
        now: () => now,
      })

      const claude5h = direct.subscriptions
        .find((s) => s.id === "claude")
        ?.windows.find((w) => w.window === "5h")
      assert.equal(claude5h?.fiveHourMax, 0.13)
      assert.ok(Math.abs((claude5h?.weeklyEquivalentLeft ?? 0) - 0.5 * 0.13) < 1e-9)

      const gemini5h = direct.subscriptions
        .find((s) => s.id === "google")
        ?.windows.find((w) => w.model === "gemini" && w.window === "5h")
      assert.equal(gemini5h?.fiveHourMax, 0.25)
      assert.ok(Math.abs((gemini5h?.weeklyEquivalentLeft ?? 0) - 0.8 * 0.25) < 1e-9)

      const tp5h = direct.subscriptions
        .find((s) => s.id === "google")
        ?.windows.find((w) => w.model === "3p" && w.window === "5h")
      assert.equal(tp5h?.fiveHourMax, undefined)

      const minimax5h = direct.subscriptions
        .find((s) => s.id === "minimax")
        ?.windows.find((w) => w.model === "general" && w.window === "5h")
      assert.equal(minimax5h?.fiveHourMax, 0.1)
      assert.ok(
        Math.abs((minimax5h?.weeklyEquivalentLeft ?? 0) - (minimax5h?.shareLeft ?? 0) * 0.1) < 1e-9,
      )

      // End-to-end HTTP GET /limits, GET /v1/advise (drain advice uses config fiveHourMax), and CLI limits --json.
      const server = new QuotapusServer({
        config: () => configWithFiveHourMax,
        providerKey: () => KEY,
        subscriptionKey: () => KEY,
        stateDir: () => stateDir,
        now: () => now,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          onScheduleChange: () => {},
          now: () => now,
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      try {
        const cli = await runCli(["limits", "--json"], {
          QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
          QUOTAPUS_API_TOKEN: "",
        })
        assert.equal(cli.code, 0, cli.stderr)
        const parsed = JSON.parse(cli.stdout) as LimitsAnswer
        const cliClaude5h = parsed.subscriptions
          .find((s) => s.id === "claude")
          ?.windows.find((w) => w.window === "5h")
        assert.equal(cliClaude5h?.fiveHourMax, 0.13)
        assert.ok(Math.abs((cliClaude5h?.weeklyEquivalentLeft ?? 0) - 0.065) < 1e-9)

        const adviseRes = await fetch(`http://127.0.0.1:${port}/v1/advise?subscriptions=claude,google`)
        assert.equal(adviseRes.status, 200)
        const adviseJson = (await adviseRes.json()) as {
          recommended: Array<{
            subscription: string
            pool: string
            drain?: { status: string; fiveHourMax?: number }
          }>
        }
        const claudeCandidate = adviseJson.recommended.find((c) => c.subscription === "claude")
        assert.equal(claudeCandidate?.drain?.status, "known")
        assert.equal(claudeCandidate?.drain?.fiveHourMax, 0.13)
      } finally {
        await server.close()
      }
    } finally {
      await standIn.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
