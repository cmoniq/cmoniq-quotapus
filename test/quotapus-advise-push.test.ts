/**
 * Tests for dismissible subscription-advice nudges and best-effort machine-state
 * publication from quotapus to local rizzstructions (SRQ-QTP-025, WF-QTP-02).
 */

import assert from "node:assert/strict"
import { mkdtempSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { adviseSubscriptions } from "../src/advise.js"
import {
  DISMISS_ALL_TARGET,
  addAdviceDismissal,
  adviseDismissalsPath,
  clearAdviceDismissals,
  isCandidateDismissed,
  parseDismissDurationHours,
  readActiveDismissals,
} from "../src/advise-dismiss-store.js"
import {
  QUOTA_ADVICE_NAMESPACE,
  publishQuotaAdviceToRizzstructions,
  rizzstructionsServiceUrl,
} from "../src/rizzstructions-publish.js"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfigFor, KEY, runCli, waitFor } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const BASE_NOW = new Date("2026-12-25T16:00:00.000Z")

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

describe("advice dismissal store (SRQ-QTP-025)", () => {
  it("validates durations, writes mode 0600 atomically, prunes expired entries, and matches targets", () => {
    assert.equal(parseDismissDurationHours("30m"), 0.5)
    assert.equal(parseDismissDurationHours("4h"), 4)
    assert.equal(parseDismissDurationHours("2d"), 48)
    assert.equal(parseDismissDurationHours("6"), 6)
    assert.equal(parseDismissDurationHours("0"), undefined)
    assert.equal(parseDismissDurationHours("200h"), undefined)
    assert.equal(parseDismissDurationHours("bogus"), undefined)

    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-dismiss-store-"))

    // Reject invalid payloads loudly.
    assert.equal(addAdviceDismissal(stateDir, { unknown: 1 }, BASE_NOW).ok, false)
    assert.equal(addAdviceDismissal(stateDir, { subscription: "BAD!" }, BASE_NOW).ok, false)
    assert.equal(addAdviceDismissal(stateDir, { pool: "general" }, BASE_NOW).ok, false)
    assert.equal(addAdviceDismissal(stateDir, { forHours: 4, until: "2026-12-26T00:00:00Z" }, BASE_NOW).ok, false)
    assert.equal(addAdviceDismissal(stateDir, { until: "2026-12-25T15:00:00Z" }, BASE_NOW).ok, false)
    assert.equal(addAdviceDismissal(stateDir, { forHours: 999 }, BASE_NOW).ok, false)

    // Default dismissal: wildcard "*" for 4h.
    const addedAll = addAdviceDismissal(stateDir, {}, BASE_NOW)
    assert.equal(addedAll.ok, true)
    assert.equal(addedAll.dismissal.subscription, DISMISS_ALL_TARGET)
    assert.equal(addedAll.dismissal.until, "2026-12-25T20:00:00.000Z")
    assert.equal(statSync(adviseDismissalsPath(stateDir)).mode & 0o777, 0o600)
    assert.equal(
      isCandidateDismissed({ subscription: "claude", pool: "general" }, addedAll.active, BASE_NOW.getTime()),
      true,
    )

    // Expired at 20:00:01Z -> pruned automatically.
    const afterExpiry = new Date("2026-12-25T20:00:01.000Z")
    assert.equal(readActiveDismissals(stateDir, afterExpiry).length, 0)
    assert.equal(
      isCandidateDismissed({ subscription: "claude", pool: "general" }, addedAll.active, afterExpiry.getTime()),
      false,
    )

    // Clear wildcard before verifying pool-scoped dismissal for google/gemini only.
    assert.equal(clearAdviceDismissals(stateDir, {}, BASE_NOW).removed, 1)
    const addedPool = addAdviceDismissal(
      stateDir,
      { subscription: "google", pool: "gemini", forHours: 8 },
      BASE_NOW,
    )
    assert.equal(addedPool.ok, true)
    assert.equal(
      isCandidateDismissed({ subscription: "google", pool: "gemini" }, addedPool.active, BASE_NOW.getTime()),
      true,
    )
    assert.equal(
      isCandidateDismissed({ subscription: "google", pool: "3p" }, addedPool.active, BASE_NOW.getTime()),
      false,
    )

    // Clear only google/gemini.
    const cleared = clearAdviceDismissals(stateDir, { subscription: "google", pool: "gemini" }, BASE_NOW)
    assert.equal(cleared.removed, 1)
    assert.equal(readActiveDismissals(stateDir, BASE_NOW).length, 0)
  })
})

describe("quotapus -> rizzstructions machine-state push and CLI dismiss (SRQ-QTP-025)", () => {
  it("resolves service.json with PID liveness check and fails open when rizzstructions is absent", async () => {
    const emptyStateDir = mkdtempSync(join(tmpdir(), "quotapus-rizz-empty-"))
    assert.equal(rizzstructionsServiceUrl({ RIZZSTRUCTIONS_STATE_DIR: emptyStateDir }), undefined)

    // Dead PID in service.json is ignored.
    writeFileSync(
      join(emptyStateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:49999", pid: 999_999_999 }),
    )
    assert.equal(rizzstructionsServiceUrl({ RIZZSTRUCTIONS_STATE_DIR: emptyStateDir }), undefined)

    // Live PID (current process) resolves cleanly.
    writeFileSync(
      join(emptyStateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:49999/", pid: process.pid }),
    )
    assert.equal(
      rizzstructionsServiceUrl({ RIZZSTRUCTIONS_STATE_DIR: emptyStateDir }),
      "http://127.0.0.1:49999",
    )

    const emptyAdvice = adviseSubscriptions({ readAt: BASE_NOW.toISOString(), subscriptions: [] }, { now: BASE_NOW })
    const sentWhenAbsent = await publishQuotaAdviceToRizzstructions(emptyAdvice, {
      env: { RIZZSTRUCTIONS_STATE_DIR: join(emptyStateDir, "missing") },
    })
    assert.equal(sentWhenAbsent, false)
  })

  it("dismisses and clears nudges via HTTP and CLI and pushes machine state to local rizzstructions", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const mockRizz = await startMockRizzstructions()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-advise-push-"))
    const bearerFixture = ["advise", "dismiss", "fixture", "0123456789"].join("-")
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
      const env = {
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: bearerFixture,
        RIZZSTRUCTIONS_SERVICE_URL: mockRizz.url,
      }

      // Unauthenticated dismiss rejected with 401.
      const unauth = await fetch(`http://127.0.0.1:${port}/v1/advise/dismiss`, { method: "POST" })
      assert.equal(unauth.status, 401)

      // Dismiss claude for 6h via CLI -> persists dismissal & pushes updated advice to rizzstructions.
      const dismissRun = await runCli(["advise", "dismiss", "--subscription", "claude", "--for", "6h"], env)
      assert.equal(dismissRun.code, 0, dismissRun.stderr)
      assert.match(dismissRun.stdout, /Dismissed claude until/)

      const adviceRun = await runCli(["advise"], env)
      assert.equal(adviceRun.code, 0, adviceRun.stderr)
      assert.match(adviceRun.stdout, /Dismissed nudges:/)
      assert.match(adviceRun.stdout, /claude until/)

      assert.ok(mockRizz.publications.length >= 1, "expected quotapus to push quota-advice machine state")
      const lastPub = mockRizz.publications.at(-1)!
      assert.equal(lastPub.program, "quotapus")
      assert.equal(lastPub.scope, "machine")
      assert.equal(lastPub.namespace, QUOTA_ADVICE_NAMESPACE)
      const pushedAdvice = lastPub.value as { dismissals?: Array<{ subscription: string }> }
      assert.equal(pushedAdvice.dismissals?.[0]?.subscription, "claude")

      // Clear dismissals via CLI -> removes dismissal & pushes refreshed state.
      const clearRun = await runCli(["advise", "dismiss", "--clear"], env)
      assert.equal(clearRun.code, 0, clearRun.stderr)
      assert.match(clearRun.stdout, /Cleared 1 subscription-advice nudge dismissal/)
      const clearedPub = mockRizz.publications.at(-1)!.value as { dismissals?: unknown[] }
      assert.equal(clearedPub.dismissals, undefined)

      // CLI argument validation refusals exit 2.
      const badCombo = await runCli(["advise", "dismiss", "--clear", "--for", "4h"], env)
      assert.equal(badCombo.code, 2)
      assert.match(badCombo.stderr, /^REFUSED:/)

      const poolWithoutSub = await runCli(["advise", "dismiss", "--pool", "general"], env)
      assert.equal(poolWithoutSub.code, 2)
      assert.match(poolWithoutSub.stderr, /^REFUSED:/)
    } finally {
      await server.close()
      await mockRizz.close()
      await standIn.stop()
    }
  })

  it("publishes default unfiltered advice to rizzstructions and skips filtered --subscription and --all-pools views", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const mockRizz = await startMockRizzstructions()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-advise-scope-"))
    const bearerFixture = ["advise", "scope", "fixture", "0123456789"].join("-")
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

    const previousServiceUrl = process.env.RIZZSTRUCTIONS_SERVICE_URL
    delete process.env.RIZZSTRUCTIONS_SERVICE_URL

    try {
      const cliEnv = {
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: bearerFixture,
        RIZZSTRUCTIONS_SERVICE_URL: mockRizz.url,
      }

      // 1. Default unfiltered CLI `quotapus advise` publishes machine-wide advice.
      const defaultCli = await runCli(["advise", "--json"], cliEnv)
      assert.equal(defaultCli.code, 0, defaultCli.stderr)
      assert.equal(mockRizz.publications.length, 1, "unfiltered quotapus advise must publish once")
      const defaultPub = mockRizz.publications[0]!.value as {
        subscriptionFilter?: string
        includeAllPools?: boolean
      }
      assert.equal(defaultPub.subscriptionFilter, undefined)
      assert.equal(defaultPub.includeAllPools, false)

      // 2. Filtered CLI `--subscription <id>` succeeds without overwriting machine-wide advice.
      const subCli = await runCli(["advise", "--subscription", "minimax", "--json"], cliEnv)
      assert.equal(subCli.code, 0, subCli.stderr)
      const subBody = JSON.parse(subCli.stdout) as { subscriptionFilter?: string }
      assert.equal(subBody.subscriptionFilter, "minimax")
      assert.equal(mockRizz.publications.length, 1, "--subscription must not publish to rizzstructions")

      // 3. Expanded CLI `--all-pools` succeeds without overwriting machine-wide advice.
      const allPoolsCli = await runCli(["advise", "--all-pools", "--json"], cliEnv)
      assert.equal(allPoolsCli.code, 0, allPoolsCli.stderr)
      const allPoolsBody = JSON.parse(allPoolsCli.stdout) as { includeAllPools?: boolean }
      assert.equal(allPoolsBody.includeAllPools, true)
      assert.equal(mockRizz.publications.length, 1, "--all-pools must not publish to rizzstructions")

      // 4. Combined `--subscription` + `--all-pools` also skips publication.
      const combinedCli = await runCli(
        ["advise", "--subscription", "minimax", "--all-pools", "--json"],
        cliEnv,
      )
      assert.equal(combinedCli.code, 0, combinedCli.stderr)
      assert.equal(
        mockRizz.publications.length,
        1,
        "--subscription + --all-pools must not publish to rizzstructions",
      )

      // 5. HTTP route `/v1/advise` enforces the same unfiltered-only publication scope.
      process.env.RIZZSTRUCTIONS_SERVICE_URL = mockRizz.url
      const authHeaders = { authorization: `Bearer ${bearerFixture}` }

      const httpSub = await fetch(`http://127.0.0.1:${port}/v1/advise?subscription=minimax`, {
        headers: authHeaders,
      })
      assert.equal(httpSub.status, 200)

      const httpAllPools = await fetch(`http://127.0.0.1:${port}/v1/advise?allPools=1`, {
        headers: authHeaders,
      })
      assert.equal(httpAllPools.status, 200)

      const httpCombined = await fetch(
        `http://127.0.0.1:${port}/v1/advise?subscription=minimax&allPools=1`,
        { headers: authHeaders },
      )
      assert.equal(httpCombined.status, 200)

      // Trigger one unfiltered HTTP request afterwards so any fire-and-forget filtered pushes
      // would have landed before this unfiltered publication arrives.
      const httpDefault = await fetch(`http://127.0.0.1:${port}/v1/advise`, {
        headers: authHeaders,
      })
      assert.equal(httpDefault.status, 200)
      assert.equal(
        await waitFor(() => mockRizz.publications.length >= 2),
        true,
        "unfiltered GET /v1/advise must publish to rizzstructions",
      )
      assert.equal(
        mockRizz.publications.length,
        2,
        "filtered/allPools HTTP requests must not publish to rizzstructions",
      )
      const secondPub = mockRizz.publications[1]!.value as {
        subscriptionFilter?: string
        includeAllPools?: boolean
      }
      assert.equal(secondPub.subscriptionFilter, undefined)
      assert.equal(secondPub.includeAllPools, false)
    } finally {
      if (previousServiceUrl === undefined) {
        delete process.env.RIZZSTRUCTIONS_SERVICE_URL
      } else {
        process.env.RIZZSTRUCTIONS_SERVICE_URL = previousServiceUrl
      }
      await server.close()
      await mockRizz.close()
      await standIn.stop()
    }
  })
})
