/**
 * Pre-start task quota-fit gate, active lease deduction, alternative provider recommendation,
 * HTTP `POST /v1/fit`, and `quotapus fit` CLI — tests for SRQ-QTP-036 and WF-QTP-06.
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { QuotapusConfig } from "../src/config.js"
import { evaluateTaskFit, type FitAnswer } from "../src/fit.js"
import type { LimitsAnswer } from "../src/limits.js"
import { acquireProviderLease } from "../src/provider-lease-store.js"
import { recordQuotaSnapshot } from "../src/quota-store.js"
import { QuotapusServer } from "../src/server.js"
import { runCli } from "./helpers.js"

const NOW = new Date("2026-12-31T18:00:00.000Z")

function sampleLimits(): LimitsAnswer {
  return {
    readAt: NOW.toISOString(),
    fitSafetyFactor: 1.05,
    subscriptions: [
      {
        id: "claude",
        label: "Claude",
        state: "known",
        source: "reported",
        windows: [
          {
            id: "claude:general:5h",
            window: "5h",
            model: "general",
            state: "known",
            shareLeft: 0.20,
            fiveHourMax: 0.13,
            weeklyEquivalentLeft: 0.026,
            resetAt: "2026-12-31T20:00:00.000Z",
            readAt: NOW.toISOString(),
          },
          {
            id: "claude:general:week",
            window: "week",
            model: "general",
            state: "known",
            shareLeft: 0.40,
            resetAt: "2027-01-03T00:00:00.000Z",
            readAt: NOW.toISOString(),
          },
        ],
      },
      {
        id: "minimax",
        label: "MiniMax",
        state: "known",
        source: "live-api",
        windows: [
          {
            id: "minimax:general:5h",
            window: "5h",
            model: "general",
            state: "known",
            shareLeft: 0.80,
            fiveHourMax: 0.20,
            weeklyEquivalentLeft: 0.16,
            resetAt: "2026-12-31T21:00:00.000Z",
            readAt: NOW.toISOString(),
          },
          {
            id: "minimax:general:week",
            window: "week",
            model: "general",
            state: "known",
            shareLeft: 0.70,
            resetAt: "2027-01-02T00:00:00.000Z",
            readAt: NOW.toISOString(),
          },
        ],
      },
      {
        id: "google",
        label: "Google",
        state: "known",
        source: "reported",
        windows: [
          {
            id: "google:gemini-pro:5h",
            window: "5h",
            model: "gemini-pro",
            state: "known",
            shareLeft: 0.90,
            fiveHourMax: 0.25,
            weeklyEquivalentLeft: 0.225,
            resetAt: "2026-12-31T22:00:00.000Z",
            readAt: NOW.toISOString(),
          },
          {
            id: "google:gemini-pro:week",
            window: "week",
            model: "gemini-pro",
            state: "known",
            shareLeft: 0.50,
            resetAt: "2027-01-05T00:00:00.000Z",
            readAt: NOW.toISOString(),
          },
        ],
      },
    ],
  }
}

test("SRQ-QTP-036 / WF-QTP-06: refuses preferred provider when 5h quota is tight and recommends fitting alternatives in weekly-pressure order", () => {
  const limits = sampleLimits()
  // Task needs 0.05 * 1.05 = 0.0525 weekly share -> claude 5h only has 0.026 -> refuse_fit
  const answer = evaluateTaskFit(limits, {
    provider: "claude",
    query: { roomEstimate: 0.05 },
    now: NOW,
  })
  assert.equal(answer.verdict, "refuse_fit")
  assert.equal(answer.canFinish, false)
  assert.equal(answer.preferred?.tightWindow, "5h")
  assert.equal(answer.preferred?.nextResetAt, "2026-12-31T20:00:00.000Z")
  assert.match(answer.reason, /insufficient 5h quota/)

  // Both minimax and google fit; minimax has higher weekly expiration pressure (0.70 / 30h vs 0.50 / 102h)
  assert.deepEqual(
    answer.recommendedAlternatives.map((c) => c.subscription),
    ["minimax", "google"],
  )
  assert.equal(answer.recommendedAlternatives[0]?.canFinish, true)
  assert.equal(answer.recommendedAlternatives[0]?.rank, 1)
})

test("SRQ-QTP-036: deducts active provider leases and reserved shares and fails closed as unknown when calibration is absent for explicit tokens", () => {
  const limits = sampleLimits()

  // Active lease on minimax held by another service excludes minimax from fitting
  const leased = evaluateTaskFit(limits, {
    provider: "minimax",
    query: { roomEstimate: 0.05 },
    activeLeases: [
      {
        subscription: "minimax",
        holder: "board-supervisor",
        acquiredAt: "2026-12-31T17:50:00.000Z",
        renewedAt: "2026-12-31T17:50:00.000Z",
        expiresAt: "2026-12-31T18:20:00.000Z",
      },
    ],
    now: NOW,
  })
  assert.equal(leased.verdict, "refuse_fit")
  assert.equal(leased.preferred?.tightWindow, "lease")
  assert.deepEqual(
    leased.recommendedAlternatives.map((c) => c.subscription),
    ["google"],
  )

  // Caller holding its own lease passes ignoreLeaseForHolder
  const selfLeased = evaluateTaskFit(limits, {
    provider: "minimax",
    query: { roomEstimate: 0.05 },
    activeLeases: [
      {
        subscription: "minimax",
        holder: "board-supervisor",
        acquiredAt: "2026-12-31T17:50:00.000Z",
        renewedAt: "2026-12-31T17:50:00.000Z",
        expiresAt: "2026-12-31T18:20:00.000Z",
      },
    ],
    ignoreLeaseForHolder: "board-supervisor",
    now: NOW,
  })
  assert.equal(selfLeased.verdict, "allow")
  assert.equal(selfLeased.canFinish, true)

  // Reserved shares subtract from available 5h headroom
  const reserved = evaluateTaskFit(limits, {
    provider: "minimax",
    query: { roomEstimate: 0.10 },
    reservedShares: { minimax: 0.08 },
    now: NOW,
  })
  assert.equal(reserved.verdict, "refuse_fit")
  assert.equal(reserved.preferred?.tightWindow, "5h")

  // Explicit tokens with no calibration returns unknown
  const unknownCal = evaluateTaskFit(limits, {
    provider: "minimax",
    query: { estimatedTokens: 400_000 },
    now: NOW,
  })
  assert.equal(unknownCal.verdict, "unknown")
  assert.equal(unknownCal.canFinish, false)
})

test("SRQ-QTP-036 / WF-QTP-06: serves POST /v1/fit behind bearer auth and runs quotapus fit --json end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quotapus-fit-e2e-"))
  const stateDir = join(dir, "state")
  const configPath = join(dir, "config.json")
  const apiToken = "quotapus-fit-token-1234567890"

  recordQuotaSnapshot(
    stateDir,
    {
      subscription: "claude",
      label: "Claude",
      source: "claude-statusline",
      readAt: NOW.toISOString(),
      windows: [
        { window: "5h", model: "general", shareLeft: 0.10, resetAt: "2026-12-31T20:00:00.000Z" },
        { window: "week", model: "general", shareLeft: 0.50, resetAt: "2027-01-03T00:00:00.000Z" },
      ],
    },
    { now: NOW },
  )
  recordQuotaSnapshot(
    stateDir,
    {
      subscription: "google",
      label: "Google",
      source: "agy",
      readAt: NOW.toISOString(),
      windows: [
        { window: "5h", model: "gemini-pro", shareLeft: 0.80, resetAt: "2026-12-31T22:00:00.000Z" },
        { window: "week", model: "gemini-pro", shareLeft: 0.70, resetAt: "2027-01-04T00:00:00.000Z" },
      ],
    },
    { now: NOW },
  )

  const leasedRes = acquireProviderLease(
    stateDir,
    { subscription: "openai", holder: "other-runner", ttlSeconds: 600 },
    { now: NOW },
  )
  assert.equal(leasedRes.ok, true)

  const config: QuotapusConfig = {
    port: 0,
    upstream: { baseUrl: "http://127.0.0.1:9", provider: "minimax", timeoutSeconds: 5 },
    allowedModels: ["minimax-m3.1-flash"],
    subscriptionKeys: { minimax: "env://TEST_MINIMAX_KEY" },
    batchRooms: {},
    fiveHourMax: { claude: 0.13, google: 0.25 },
    taskEstimation: { tokensPerWeeklyPercent: { claude: 100_000, google: 100_000 } },
    stateDir,
  }

  const server = new QuotapusServer({
    config: () => config,
    providerKey: () => "secret-fit-key-never-leak",
    stateDir: () => stateDir,
    apiToken,
    now: () => NOW,
  })
  const port = await server.listen(0, "127.0.0.1")

  writeFileSync(configPath, JSON.stringify({ ...config, port }, null, 2))

  try {
    // Unauthenticated POST /v1/fit refused with 401
    const unauth = await fetch(`http://127.0.0.1:${port}/v1/fit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ size: "M" }),
    })
    assert.equal(unauth.status, 401)

    // Invalid body refused with 400
    const bad = await fetch(`http://127.0.0.1:${port}/v1/fit`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ provider: "claude" }),
    })
    assert.equal(bad.status, 400)

    // CLI quotapus fit --provider claude --size M --json refuses claude (5h has 1.3% vs 4.2% needed) and recommends google
    const cli = await runCli(
      ["fit", "--provider", "claude", "--size", "M", "--json"],
      {
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: apiToken,
      },
    )
    assert.equal(cli.code, 0, cli.stderr)
    assert.equal(cli.stdout.includes("secret-fit-key-never-leak"), false)
    const fitAnswer = JSON.parse(cli.stdout) as FitAnswer
    assert.equal(fitAnswer.verdict, "refuse_fit")
    assert.equal(fitAnswer.canFinish, false)
    assert.equal(fitAnswer.recommendedAlternatives[0]?.subscription, "google")
    assert.equal(fitAnswer.recommendedAlternatives[0]?.canFinish, true)

    // CLI refuses missing cost argument with exit 2
    const badCli = await runCli(["fit", "--provider", "claude"], {
      QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
      QUOTAPUS_API_TOKEN: apiToken,
    })
    assert.equal(badCli.code, 2)
  } finally {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
