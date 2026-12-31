/**
 * Tests for multi-subscription subset advice (`GET /v1/advise?subscriptions=...` and
 * repeated `--subscription` flags on `quotapus advise`) (SRQ-QTP-029, WF-QTP-02).
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { adviseSubscriptions } from "../src/advise.js"
import type { LimitsAnswer } from "../src/limits.js"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { BASE_ISO, BASE_NOW, makePoolSubscription } from "./advise-fixtures.js"
import { buildConfigFor, KEY, runCli } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const TEST_TOKEN = ["subset", "advice", "token", "0123456789"].join("-")

async function startMockRizzstructions(): Promise<{
  readonly url: string
  readonly publications: Array<Record<string, unknown>>
  readonly close: () => Promise<void>
}> {
  const publications: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/state") {
        publications.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    publications,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("SRQ-QTP-029: multi-subscription subset advice", () => {
  it("ranks only named subscriptions even when an unlisted subscription has higher pressure", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "minimax",
          label: "MiniMax",
          source: "minimax-api",
          pools: [
            { model: "general", weekShare: 0.95, weekResetHours: 5, fiveHourShare: 0.9, fiveHourResetHours: 1 },
          ],
        }),
        makePoolSubscription({
          id: "claude",
          label: "Claude",
          source: "claude-statusline",
          pools: [
            { model: "general", weekShare: 0.4, weekResetHours: 48, fiveHourShare: 0.8, fiveHourResetHours: 3 },
          ],
        }),
        makePoolSubscription({
          id: "google",
          label: "Google",
          source: "agy-cli",
          pools: [
            { model: "gemini", weekShare: 0.8, weekResetHours: 24, fiveHourShare: 0.9, fiveHourResetHours: 2 },
          ],
        }),
      ],
    }

    const unfiltered = adviseSubscriptions(limits, { now: BASE_NOW })
    assert.equal(unfiltered.recommended[0]?.subscription, "minimax")

    const subset = adviseSubscriptions(limits, {
      now: BASE_NOW,
      subscriptions: ["claude", "google"],
    })
    assert.deepEqual(subset.subscriptionsFilter, ["claude", "google"])
    assert.deepEqual(
      subset.recommended.map((c) => `${c.subscription}/${c.pool}`),
      ["google/gemini", "claude/general"],
    )
    assert.equal(
      subset.recommended.some((c) => c.subscription === "minimax"),
      false,
      "unlisted minimax must never appear in subset recommendations",
    )
    assert.equal(
      subset.excluded.some((e) => e.subscription === "minimax"),
      false,
      "unlisted minimax must not appear in subset exclusions",
    )
  })

  it("returns recommended: [] with explicit exclusion reasons when all named subscriptions are ineligible", () => {
    const limits: LimitsAnswer = {
      readAt: BASE_ISO,
      subscriptions: [
        makePoolSubscription({
          id: "minimax",
          label: "MiniMax",
          source: "minimax-api",
          pools: [
            { model: "general", weekShare: 0.9, weekResetHours: 12, fiveHourShare: 0.9, fiveHourResetHours: 2 },
          ],
        }),
        {
          id: "claude",
          label: "Claude",
          state: "unknown",
          source: "claude-statusline",
          reason: 'last reported quota from "claude-statusline" at 2026-12-23T00:00:00.000Z is older than 24h',
          windows: [],
        },
        makePoolSubscription({
          id: "google",
          label: "Google",
          source: "agy-cli",
          pools: [
            { model: "gemini", weekShare: 0, weekResetHours: 10, fiveHourShare: 0.5, fiveHourResetHours: 2 },
          ],
        }),
        makePoolSubscription({
          id: "openai",
          label: "OpenAI",
          source: "codex-app-server",
          note: "rate_limit_reached",
          pools: [
            { model: "codex", weekShare: 0.2, weekResetHours: 20, fiveHourShare: 0, fiveHourResetHours: 1 },
          ],
        }),
      ],
    }

    const subset = adviseSubscriptions(limits, {
      now: BASE_NOW,
      subscriptions: ["claude", "google", "openai", "missing-sub"],
    })
    assert.deepEqual(subset.recommended, [])
    assert.equal(subset.excluded.find((e) => e.subscription === "claude")?.kind, "stale")
    assert.match(subset.excluded.find((e) => e.subscription === "claude")?.reason ?? "", /older than 24h/)
    assert.equal(subset.excluded.find((e) => e.subscription === "google")?.kind, "exhausted")
    assert.equal(subset.excluded.find((e) => e.subscription === "openai")?.kind, "rate_limited")
    assert.equal(subset.excluded.find((e) => e.subscription === "missing-sub")?.kind, "unknown")
    assert.match(subset.excluded.find((e) => e.subscription === "missing-sub")?.reason ?? "", /missing-sub/)
  })

  it("serves GET /v1/advise?subscriptions=... and repeated CLI --subscription without publishing to rizzstructions", async () => {
    const standIn = new StandInProvider()
    const rizz = await startMockRizzstructions()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-subset-advise-"))
    let now = new Date("2026-12-25T16:00:00.000Z")
    const prevRizzUrl = process.env.RIZZSTRUCTIONS_SERVICE_URL
    process.env.RIZZSTRUCTIONS_SERVICE_URL = rizz.url

    try {
      const address = await standIn.start()
      const config = buildConfigFor(address)
      const server = new QuotapusServer({
        config: () => config,
        providerKey: () => KEY,
        subscriptionKey: () => KEY,
        apiToken: TEST_TOKEN,
        stateDir: () => stateDir,
        now: () => now,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          onScheduleChange: () => {},
          now: () => now,
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseUrl = `http://127.0.0.1:${port}`
      const authHeaders = { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" }

      try {
        // Push Claude (lower pressure) and Google (higher pressure) while MiniMax is also available via standIn.
        const pushClaude = await fetch(`${baseUrl}/v1/limits/claude`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            source: "claude-stream-json",
            readAt: now.toISOString(),
            windows: [
              { model: "general", window: "5h", shareLeft: 0.8, resetAt: new Date(now.getTime() + 3 * 3_600_000).toISOString() },
              { model: "general", window: "week", shareLeft: 0.4, resetAt: new Date(now.getTime() + 60 * 3_600_000).toISOString() },
            ],
          }),
        })
        assert.equal(pushClaude.status, 200)

        const pushGoogle = await fetch(`${baseUrl}/v1/limits/google`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            source: "agy-cli",
            readAt: now.toISOString(),
            windows: [
              { model: "gemini", window: "5h", shareLeft: 0.9, resetAt: new Date(now.getTime() + 2 * 3_600_000).toISOString() },
              { model: "gemini", window: "week", shareLeft: 0.85, resetAt: new Date(now.getTime() + 24 * 3_600_000).toISOString() },
            ],
          }),
        })
        assert.equal(pushGoogle.status, 200)

        // Invalid subscriptions query params must return HTTP 400.
        for (const badQuery of [
          "?subscriptions=",
          "?subscriptions=claude,",
          "?subscriptions=,google",
          "?subscriptions=claude,,google",
          "?subscriptions=claude,BAD!",
          "?subscription=claude&subscriptions=google",
        ]) {
          const badRes = await fetch(`${baseUrl}/v1/advise${badQuery}`, { headers: authHeaders })
          assert.equal(badRes.status, 400, `expected 400 for ${badQuery}`)
        }

        // Valid subset query returns only google & claude and NEVER publishes to rizzstructions.
        const subRes = await fetch(`${baseUrl}/v1/advise?subscriptions=claude,google`, { headers: authHeaders })
        assert.equal(subRes.status, 200)
        const subBody = (await subRes.json()) as {
          subscriptionsFilter?: string[]
          recommended: Array<{ subscription: string; pool: string }>
          excluded: Array<{ subscription: string }>
        }
        assert.deepEqual(subBody.subscriptionsFilter, ["claude", "google"])
        assert.deepEqual(
          subBody.recommended.map((c) => `${c.subscription}/${c.pool}`),
          ["google/gemini", "claude/general"],
        )
        assert.equal(subBody.recommended.some((c) => c.subscription === "minimax"), false)

        // CLI repeated --subscription flags query the subset and leave rizzstructions untouched.
        const remoteEnv = {
          QUOTAPUS_REMOTE_URL: baseUrl,
          QUOTAPUS_API_TOKEN: TEST_TOKEN,
          RIZZSTRUCTIONS_SERVICE_URL: rizz.url,
        }
        const cliMulti = await runCli(
          ["advise", "--subscription", "claude", "--subscription", "google", "--json"],
          remoteEnv,
        )
        assert.equal(cliMulti.code, 0, cliMulti.stderr)
        const cliParsed = JSON.parse(cliMulti.stdout) as {
          subscriptionsFilter?: string[]
          recommended: Array<{ subscription: string; pool: string }>
        }
        assert.deepEqual(cliParsed.subscriptionsFilter, ["claude", "google"])
        assert.deepEqual(
          cliParsed.recommended.map((c) => `${c.subscription}/${c.pool}`),
          ["google/gemini", "claude/general"],
        )

        // Invalid CLI repeated --subscription refuses with exit code 2.
        const cliInvalid = await runCli(
          ["advise", "--subscription", "claude", "--subscription", "BAD!"],
          remoteEnv,
        )
        assert.equal(cliInvalid.code, 2)
        assert.match(cliInvalid.stderr, /^REFUSED:/)

        // Advance clock past 24h so both claude and google snapshots become stale while minimax is still live.
        now = new Date(now.getTime() + 26 * 3_600_000)
        const staleRes = await fetch(`${baseUrl}/v1/advise?subscriptions=claude,google`, { headers: authHeaders })
        assert.equal(staleRes.status, 200)
        const staleBody = (await staleRes.json()) as {
          recommended: unknown[]
          excluded: Array<{ subscription: string; kind: string; reason: string }>
        }
        assert.deepEqual(staleBody.recommended, [])
        assert.equal(staleBody.excluded.find((e) => e.subscription === "claude")?.kind, "stale")
        assert.equal(staleBody.excluded.find((e) => e.subscription === "google")?.kind, "stale")

        // Give any async best-effort HTTP call a brief tick, then confirm ZERO rizzstructions publications.
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(rizz.publications.length, 0, "filtered subset advice must never update rizzstructions")
      } finally {
        await server.close()
      }
    } finally {
      if (prevRizzUrl === undefined) delete process.env.RIZZSTRUCTIONS_SERVICE_URL
      else process.env.RIZZSTRUCTIONS_SERVICE_URL = prevRizzUrl
      await standIn.stop()
      await rizz.close()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
