/**
 * Anonymized session token ingestion, completed task observation storage, sessionId joining,
 * retention pruning, and calibration summary route — tests for SRQ-QTP-034 and WF-QTP-06.
 */

import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { QuotapusConfig } from "../src/config.js"
import { QuotapusServer } from "../src/server.js"
import {
  parseSessionUsageInput,
  parseTaskObservationInput,
  readSessionUsage,
  readTaskObservations,
  recordSessionUsage,
  recordTaskObservation,
  sessionUsageFilePath,
  taskObservationsDir,
} from "../src/task-observation-store.js"
import type { CalibrationSummary } from "../src/task-estimator.js"

function sampleConfig(): QuotapusConfig {
  return {
    port: 0,
    upstream: { baseUrl: "http://127.0.0.1:9", provider: "minimax", timeoutSeconds: 5 },
    allowedModels: ["minimax-m3.1-flash"],
    subscriptionKeys: { minimax: "env://TEST_KEY" },
    batchRooms: {},
  }
}

test("SRQ-QTP-034: strict allowlist validation refuses prompt text, unknown keys, and invalid numbers", () => {
  const nowIso = "2026-12-31T18:00:00.000Z"

  const badSession = parseSessionUsageInput(
    {
      sessionId: "sess-1",
      provider: "claude",
      model: "claude-sonnet-4-5",
      calls: 1,
      tokensIn: 100,
      tokensOut: 50,
      prompt: "secret user text",
    },
    nowIso,
  )
  assert.equal(badSession.ok, false)
  assert.match(badSession.reason, /unrecognized field "prompt"/)

  const badTokens = parseTaskObservationInput({
    taskClass: "bugfix",
    tokens: { tokensIn: -1, tokensOut: 10 },
  })
  assert.equal(badTokens.ok, false)
  assert.match(badTokens.reason, /tokens\.tokensIn/)

  const badShare = parseTaskObservationInput({
    taskClass: "bugfix",
    measuredWeeklyShare: 1.5,
  })
  assert.equal(badShare.ok, false)
  assert.match(badShare.reason, /measuredWeeklyShare/)

  const emptyObs = parseTaskObservationInput({ taskClass: "bugfix" })
  assert.equal(emptyObs.ok, false)
  assert.match(emptyObs.reason, /at least one/)
})

test("SRQ-QTP-034 / WF-QTP-06: joins sessionId token totals, writes mode 0600 JSONL, prunes expired months, and serves calibration HTTP routes", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "quotapus-task-obs-"))
  const now = new Date("2026-12-31T18:00:00.000Z")
  const apiToken = "quotapus-obs-test-token-123456"

  // Seed an expired observation file (> 90 days old) to prove retention pruning
  const obsDir = taskObservationsDir(stateDir)
  recordTaskObservation(
    stateDir,
    { taskClass: "audit", subscription: "claude", measuredWeeklyShare: 0.03 },
    { now: new Date("2026-06-15T10:00:00.000Z"), retentionDays: 365 },
  )
  assert.equal(readdirSync(obsDir).includes("2026-06.jsonl"), true)

  const server = new QuotapusServer({
    config: () => sampleConfig(),
    providerKey: () => "super-secret-provider-key-never-leak",
    stateDir: () => stateDir,
    apiToken,
    now: () => now,
  })
  const port = await server.listen(0, "127.0.0.1")
  const authHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${apiToken}`,
  }

  try {
    // 1. Unauthenticated request refused
    const unauth = await fetch(`http://127.0.0.1:${port}/v1/estimates/calibration`)
    assert.equal(unauth.status, 401)

    // 2. Gateway posts session usage
    const sessRes = await fetch(`http://127.0.0.1:${port}/v1/usage/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: "sess-join-1",
        provider: "claude",
        model: "claude-sonnet-4-5",
        calls: 4,
        tokensIn: 50_000,
        tokensOut: 12_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 10_000,
        firstCallAt: "2026-12-31T17:00:00.000Z",
        lastCallAt: "2026-12-31T17:50:00.000Z",
      }),
    })
    assert.equal(sessRes.status, 200)
    assert.equal(readSessionUsage(stateDir, "sess-join-1")?.tokensOut, 12_000)

    // 3. Task close posts observation citing only sessionId + measuredWeeklyShare -> joins tokens automatically
    const obsRes = await fetch(`http://127.0.0.1:${port}/v1/estimates/observations`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        taskClass: "bugfix",
        project: "quotapus",
        sessionId: "sess-join-1",
        measuredWeeklyShare: 0.04,
      }),
    })
    assert.equal(obsRes.status, 200)
    const obsBody = (await obsRes.json()) as {
      ok: boolean
      observation: { joinedFromSession?: boolean; tokens?: { tokensIn: number }; subscription?: string }
    }
    assert.equal(obsBody.ok, true)
    assert.equal(obsBody.observation.joinedFromSession, true)
    assert.equal(obsBody.observation.tokens?.tokensIn, 50_000)
    assert.equal(obsBody.observation.subscription, "claude")

    // Verify mode 0600 and expired month pruned
    if (process.platform !== "win32") {
      assert.equal(statSync(sessionUsageFilePath(stateDir)).mode & 0o777, 0o600)
      assert.equal(statSync(join(obsDir, "2026-12.jsonl")).mode & 0o777, 0o600)
    }
    assert.equal(readdirSync(obsDir).includes("2026-06.jsonl"), false)
    assert.equal(readTaskObservations(stateDir, { now }).length, 1)

    // 4. Calibration summary reflects observed class and calibrated provider rate without leaking keys
    const calRes = await fetch(`http://127.0.0.1:${port}/v1/estimates/calibration`, {
      headers: { authorization: `Bearer ${apiToken}` },
    })
    assert.equal(calRes.status, 200)
    const calText = await calRes.text()
    assert.equal(calText.includes("super-secret-provider-key-never-leak"), false)
    const cal = JSON.parse(calText) as CalibrationSummary
    assert.equal(cal.observationCount, 1)
    assert.equal(cal.classes[0]?.taskClass, "bugfix")
    assert.equal(cal.classes[0]?.project, "quotapus")
    assert.equal(cal.providers[0]?.key, "claude")
    assert.equal(cal.providers[0]?.status, "calibrated")
    // Weighted tokens = 50_000*1 + 12_000*4 + 200_000*0.1 + 10_000*1.25 = 130_500; / 4% = 32_625
    assert.equal(cal.providers[0]?.tokensPerWeeklyPercent, 32_625)

    // 5. Reject unrecognized key with 400
    const badRes = await fetch(`http://127.0.0.1:${port}/v1/estimates/observations`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ taskClass: "bugfix", measuredWeeklyShare: 0.02, secretPath: "/etc/passwd" }),
    })
    assert.equal(badRes.status, 400)

    // Sanity check direct store write keeps valid JSON
    recordSessionUsage(stateDir, {
      sessionId: "sess-direct",
      provider: "openai",
      model: "gpt-5",
      calls: 1,
      tokensIn: 10,
      tokensOut: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      firstCallAt: now.toISOString(),
      lastCallAt: now.toISOString(),
      updatedAt: now.toISOString(),
    })
    assert.equal(readSessionUsage(stateDir, "sess-direct")?.provider, "openai")
    writeFileSync(join(obsDir, "2026-12.jsonl"), "not-json\n", { flag: "a" })
    assert.equal(readTaskObservations(stateDir, { now }).length, 1)
  } finally {
    await server.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})
