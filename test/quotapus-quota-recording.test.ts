/**
 * Tests for multi-provider quota snapshot ingestion, staleness/reset evaluation,
 * append-only JSONL history, cmon-logging recording, and HTTP history queries
 * (SRQ-QTP-008, SRQ-QTP-018, SRQ-QTP-022, WF-QTP-03).
 */

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  QuotapusServer,
  createScheduleRouteHandler,
  evaluateQuotaSnapshot,
  parseReportedQuotaSnapshot,
  quotaHistoryDir,
  quotaSnapshotsDir,
  readLimits,
  readQuotaHistory,
  readQuotaSnapshot,
  recordQuotaSnapshot,
} from "../src/index.js"
import { buildConfigFor, KEY, readArchiveLines, useScratchLogger } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const TEST_TOKEN = "invented-quota-recording-token-0123456789"
const WRONG_TOKEN = "wrong-token-0000000000000000"

describe("SRQ-QTP-022: multi-provider quota snapshot store, staleness, and JSONL history", () => {
  it("enforces strict payload allowlist and window validation (PRQ-BRD-003)", () => {
    const now = new Date("2026-12-25T14:00:00Z")

    const extraTopKey = parseReportedQuotaSnapshot(
      "claude",
      {
        source: "claude-statusline",
        promptText: "forbidden company text",
        windows: [{ model: "general", window: "5h", shareLeft: 0.8, resetAt: "2026-12-25T19:00:00Z" }],
      },
      now,
    )
    assert.equal(extraTopKey.ok, false)
    assert.match(extraTopKey.ok ? "" : extraTopKey.reason, /disallowed key "promptText"/)

    const extraWindowKey = parseReportedQuotaSnapshot(
      "openai",
      {
        source: "codex-app-server",
        windows: [
          {
            model: "codex",
            window: "5h",
            shareLeft: 0.9,
            resetAt: "2026-12-25T19:00:00Z",
            accountId: "secret-acct",
          },
        ],
      },
      now,
    )
    assert.equal(extraWindowKey.ok, false)
    assert.match(extraWindowKey.ok ? "" : extraWindowKey.reason, /disallowed key "accountId"/)

    const missingReset = parseReportedQuotaSnapshot(
      "google",
      {
        source: "agy-cli",
        windows: [{ model: "gemini", window: "5h", shareLeft: 0.7 }],
      },
      now,
    )
    assert.equal(missingReset.ok, false)
    assert.match(missingReset.ok ? "" : missingReset.reason, /resetAt is required/)

    const idleRolling = parseReportedQuotaSnapshot(
      "google",
      {
        source: "agy-cli",
        windows: [{ model: "3p", window: "5h", shareLeft: 1 }],
      },
      now,
    )
    assert.equal(idleRolling.ok, true)
    if (idleRolling.ok) {
      assert.equal(idleRolling.value.label, "Google")
      assert.equal(idleRolling.value.windows[0]?.resetAt, undefined)
    }
  })

  it("deduplicates identical history writes within heartbeat window and records changes/heartbeats", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-hist-dedup-"))
    try {
      const t0 = new Date("2026-12-25T14:00:00Z")
      const t1 = new Date("2026-12-25T14:05:00Z")
      const t2 = new Date("2026-12-25T14:06:00Z")
      const t3 = new Date("2026-12-25T14:22:00Z")

      const base = {
        subscription: "claude",
        label: "Claude",
        source: "claude-statusline",
        sourceMachine: "workstation-1",
        windows: [
          { model: "general", window: "5h", shareLeft: 0.75, resetAt: "2026-12-25T19:00:00Z" },
          { model: "general", window: "week", shareLeft: 0.6, resetAt: "2026-12-31T00:00:00Z" },
        ],
      }

      const first = recordQuotaSnapshot(stateDir, { ...base, readAt: t0.toISOString() }, { now: t0 })
      assert.equal(first.recordedHistory, true)

      // Same values 5 min later -> updates latest readAt, does NOT duplicate JSONL history
      const dup = recordQuotaSnapshot(stateDir, { ...base, readAt: t1.toISOString() }, { now: t1 })
      assert.equal(dup.recordedHistory, false)
      assert.equal(dup.snapshot.readAt, t1.toISOString())

      // Value change 1 min later -> appends history immediately
      const changed = recordQuotaSnapshot(
        stateDir,
        {
          ...base,
          readAt: t2.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.7, resetAt: "2026-12-25T19:00:00Z" },
            { model: "general", window: "week", shareLeft: 0.59, resetAt: "2026-12-31T00:00:00Z" },
          ],
        },
        { now: t2 },
      )
      assert.equal(changed.recordedHistory, true)

      // Same values 16 min later -> heartbeat elapsed, appends history
      const heartbeat = recordQuotaSnapshot(
        stateDir,
        {
          ...base,
          readAt: t3.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.7, resetAt: "2026-12-25T19:00:00Z" },
            { model: "general", window: "week", shareLeft: 0.59, resetAt: "2026-12-31T00:00:00Z" },
          ],
        },
        { now: t3 },
      )
      assert.equal(heartbeat.recordedHistory, true)

      const history = readQuotaHistory(stateDir, { subscription: "claude" })
      assert.equal(history.length, 3)
      assert.equal(history[0]?.readAt, t0.toISOString())
      assert.equal(history[1]?.readAt, t2.toISOString())
      assert.equal(history[2]?.readAt, t3.toISOString())

      // Check mode 0600 on snapshot and monthly JSONL file
      const snapStat = statSync(join(quotaSnapshotsDir(stateDir), "claude.json"))
      assert.equal(snapStat.mode & 0o777, 0o600)
      const histFile = join(quotaHistoryDir(stateDir), "2026-12.jsonl")
      const histStat = statSync(histFile)
      assert.equal(histStat.mode & 0o777, 0o600)
      assert.equal(readFileSync(histFile, "utf8").trim().split("\n").length, 3)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("marks expired windows unknown after reset without hiding valid sibling windows, and marks old snapshots unknown", () => {
    const snapshot = {
      subscription: "claude",
      label: "Claude",
      source: "claude-statusline",
      readAt: "2026-12-25T14:00:00.000Z",
      recordedAt: "2026-12-25T14:00:00.000Z",
      windows: [
        { model: "general", window: "5h", shareLeft: 0.4, resetAt: "2026-12-25T18:00:00.000Z" },
        { model: "general", window: "week", shareLeft: 0.65, resetAt: "2026-12-31T00:00:00.000Z" },
      ],
    }

    // After 5h reset (19:00Z) but before weekly reset and within 24h max age:
    const partial = evaluateQuotaSnapshot(snapshot, Date.parse("2026-12-25T19:00:00.000Z"))
    assert.equal(partial.state, "known")
    const w5h = partial.windows.find((w) => w.window === "5h")
    const wWeek = partial.windows.find((w) => w.window === "week")
    assert.equal(w5h?.state, "unknown")
    assert.equal(w5h?.shareLeft, undefined)
    assert.match(w5h?.reason ?? "", /preceded its reset/)
    assert.equal(wWeek?.state, "known")
    assert.equal(wWeek?.shareLeft, 0.65)

    // After 25 hours -> whole snapshot is stale/unknown
    const stale = evaluateQuotaSnapshot(snapshot, Date.parse("2026-12-26T15:00:00.000Z"))
    assert.equal(stale.state, "unknown")
    assert.equal(stale.windows.length, 0)
    assert.match(stale.reason ?? "", /older than/)
  })

  it("serves authenticated PUT/GET /v1/limits/*, merges all providers in GET /limits, and logs quotapus.quota.recorded", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-routes-state-"))
    const logDir = useScratchLogger()
    const provider = new StandInProvider()
    let scheduleChanges = 0
    const fixedNow = new Date("2026-12-25T14:00:00.000Z")
    try {
      const providerUrl = await provider.start()
      const config = {
        ...buildConfigFor(providerUrl),
        batchRooms: {
          minimax: { fiveHourMax: 0.2, room: "general", windowOrder: "latest-first" as const },
          google: { fiveHourMax: 0.25, room: "gemini", windowOrder: "latest-first" as const },
        },
      }
      const server = new QuotapusServer({
        config: () => config,
        providerKey: () => KEY,
        subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
        apiToken: TEST_TOKEN,
        stateDir: () => stateDir,
        now: () => fixedNow,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          now: () => fixedNow,
          onScheduleChange: () => {
            scheduleChanges += 1
          },
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseUrl = `http://127.0.0.1:${port}`
      try {
        // Bearer auth enforced on new routes
        for (const path of ["/v1/limits/history", "/v1/limits/google"]) {
          const noAuth = await fetch(`${baseUrl}${path}`)
          assert.equal(noAuth.status, 401)
          const badAuth = await fetch(`${baseUrl}${path}`, {
            headers: { authorization: `Bearer ${WRONG_TOKEN}` },
          })
          assert.equal(badAuth.status, 401)
        }

        // Push Google snapshot
        const putGoogle = await fetch(`${baseUrl}/v1/limits/google`, {
          method: "PUT",
          headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({
            label: "Google",
            source: "agy-cli",
            sourceMachine: "dev-workstation",
            readAt: "2026-12-25T13:55:00Z",
            windows: [
              { model: "gemini", window: "5h", shareLeft: 0.96, resetAt: "2026-12-25T18:12:54Z" },
              { model: "gemini", window: "week", shareLeft: 0.98, resetAt: "2026-12-28T16:40:02Z" },
              { model: "3p", window: "5h", shareLeft: 1 },
            ],
          }),
        })
        assert.equal(putGoogle.status, 200)
        const putGoogleBody = (await putGoogle.json()) as { recordedHistory: boolean }
        assert.equal(putGoogleBody.recordedHistory, true)
        assert.equal(scheduleChanges, 1)

        // Push OpenAI Codex snapshot (not in default TRACKED -> auto-discovered!)
        const putOpenAi = await fetch(`${baseUrl}/v1/limits/openai`, {
          method: "PUT",
          headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({
            label: "OpenAI",
            source: "codex-app-server",
            sourceMachine: "dev-workstation",
            readAt: "2026-12-25T13:56:00Z",
            note: "rate_limit_reached",
            windows: [
              { model: "codex", window: "5h", shareLeft: 1, resetAt: "2026-12-25T18:30:00Z" },
              { model: "codex", window: "week", shareLeft: 0, resetAt: "2026-12-27T01:00:00Z" },
            ],
          }),
        })
        assert.equal(putOpenAi.status, 200)

        // GET /limits returns live minimax + google (enriched with batchRooms) + openai + unknown claude
        const limitsRes = await fetch(`${baseUrl}/limits`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(limitsRes.status, 200)
        const limits = (await limitsRes.json()) as {
          subscriptions: Array<{
            id: string
            state: string
            source?: string
            note?: string
            windows: Array<{ id: string; shareLeft?: number; weeklyEquivalentLeft?: number }>
          }>
        }

        const minimax = limits.subscriptions.find((s) => s.id === "minimax")
        assert.equal(minimax?.state, "known")
        assert.equal(minimax?.source, "minimax-api")

        const google = limits.subscriptions.find((s) => s.id === "google")
        assert.equal(google?.state, "known")
        assert.equal(google?.source, "agy-cli")
        const gem5h = google?.windows.find((w) => w.id === "gemini:5h")
        assert.ok(Math.abs((gem5h?.weeklyEquivalentLeft ?? 0) - 0.96 * 0.25) < 1e-6)

        const openai = limits.subscriptions.find((s) => s.id === "openai")
        assert.equal(openai?.state, "known")
        assert.equal(openai?.note, "rate_limit_reached")

        const claude = limits.subscriptions.find((s) => s.id === "claude")
        assert.equal(claude?.state, "unknown")

        // GET /v1/limits/history returns all 3 recorded providers (google, openai, minimax)
        const allHistory = await fetch(`${baseUrl}/v1/limits/history`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(allHistory.status, 200)
        const allHistoryBody = (await allHistory.json()) as { entries: Array<{ subscription: string }> }
        assert.deepEqual(
          allHistoryBody.entries.map((e) => e.subscription),
          ["google", "openai", "minimax"],
        )

        // Filter by subscription + reject unknown query params
        const onlyGoogle = await fetch(`${baseUrl}/v1/limits/history?subscription=google&limit=5`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(onlyGoogle.status, 200)
        const onlyGoogleBody = (await onlyGoogle.json()) as { entries: Array<{ subscription: string }> }
        assert.equal(onlyGoogleBody.entries.length, 1)
        assert.equal(onlyGoogleBody.entries[0]?.subscription, "google")

        const badParam = await fetch(`${baseUrl}/v1/limits/history?bogus=1`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(badParam.status, 400)

        // Verify structured cmon-logging event emitted
        const lines = readArchiveLines(logDir)
        const recordedEvents = lines.filter((line) => line.includes("quotapus.quota.recorded"))
        assert.ok(recordedEvents.length >= 3, `expected >= 3 quotapus.quota.recorded events, got ${recordedEvents.length}`)
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("keeps current reading at 13% when readings alternate between 13% and 20% while preserving raw history", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-stale-alt-"))
    try {
      const resetAt = "2026-12-31T08:00:00.000Z"
      const resetJitter = "2026-12-31T08:05:00.000Z"
      const baseMs = Date.parse("2026-12-26T18:38:57.000Z")
      const sequence: Array<{ readonly offsetSec: number; readonly shareLeft: number; readonly resetAt: string }> = [
        { offsetSec: 0, shareLeft: 0.13, resetAt },
        { offsetSec: 12, shareLeft: 0.2, resetAt },
        { offsetSec: 24, shareLeft: 0.13, resetAt: resetJitter },
        { offsetSec: 27, shareLeft: 0.2, resetAt },
        { offsetSec: 28, shareLeft: 0.13, resetAt },
        { offsetSec: 35, shareLeft: 0.2, resetAt },
      ]

      for (const sample of sequence) {
        const at = new Date(baseMs + sample.offsetSec * 1000)
        const result = recordQuotaSnapshot(
          stateDir,
          {
            subscription: "claude",
            label: "Claude",
            source: "claude-statusline",
            sourceMachine: "dev-workstation",
            readAt: at.toISOString(),
            windows: [{ model: "general", window: "week", shareLeft: sample.shareLeft, resetAt: sample.resetAt }],
          },
          { now: at },
        )
        assert.equal(result.recordedHistory, true)
        assert.equal(result.snapshot.windows[0]?.shareLeft, 0.13)
      }

      const current = readQuotaSnapshot(stateDir, "claude")
      assert.ok(current)
      assert.equal(current.windows[0]?.shareLeft, 0.13)
      assert.equal(current.readAt, new Date(baseMs + 28 * 1000).toISOString())
      assert.equal("windowStates" in current, false)
      assert.equal("lastRaw" in current, false)

      const evaluated = evaluateQuotaSnapshot(current, baseMs + 60 * 1000)
      assert.equal(evaluated.state, "known")
      assert.equal(evaluated.windows[0]?.shareLeft, 0.13)

      const rawHistory = readQuotaHistory(stateDir, { subscription: "claude" })
      assert.deepEqual(
        rawHistory.map((entry) => entry.windows[0]?.shareLeft),
        [0.13, 0.2, 0.13, 0.2, 0.13, 0.2],
      )
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("adopts an early refill in current reading only after three readings within 30 minutes stay more than 2 points higher", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-early-refill-snap-"))
    const provider = new StandInProvider()
    try {
      const resetAt = "2026-12-26T23:00:00.000Z"
      const nextResetAt = "2026-12-27T04:00:00.000Z"
      const baseMs = Date.parse("2026-12-26T18:00:00.000Z")
      const pushAt = (offsetMin: number, shareLeft: number, winResetAt = resetAt) => {
        const at = new Date(baseMs + offsetMin * 60_000)
        return recordQuotaSnapshot(
          stateDir,
          {
            subscription: "claude",
            label: "Claude",
            source: "claude-statusline",
            readAt: at.toISOString(),
            windows: [{ model: "general", window: "5h", shareLeft, resetAt: winResetAt }],
          },
          { now: at },
        )
      }

      assert.equal(pushAt(0, 1.0).snapshot.windows[0]?.shareLeft, 1.0)
      assert.equal(pushAt(10, 0.9).snapshot.windows[0]?.shareLeft, 0.9)

      // Exact +2 points (0.92) is NOT more than 2 points higher and stays ignored even across 3 readings.
      assert.equal(pushAt(12, 0.92).snapshot.windows[0]?.shareLeft, 0.9)
      assert.equal(pushAt(14, 0.92).snapshot.windows[0]?.shareLeft, 0.9)
      assert.equal(pushAt(16, 0.92).snapshot.windows[0]?.shareLeft, 0.9)

      // Two readings +10 points higher within 30m are not enough; a 3rd after >30m from the 1st slides the window.
      assert.equal(pushAt(20, 1.0).snapshot.windows[0]?.shareLeft, 0.9)
      assert.equal(pushAt(40, 1.0).snapshot.windows[0]?.shareLeft, 0.9)
      assert.equal(pushAt(55, 1.0).snapshot.windows[0]?.shareLeft, 0.9)

      // Fourth higher reading at +65m makes three consecutive readings within 30m ([40, 55, 65]) -> confirmed!
      const confirmed = pushAt(65, 1.0)
      assert.equal(confirmed.recordedHistory, true)
      assert.equal(confirmed.snapshot.windows[0]?.shareLeft, 1.0)
      assert.equal(readQuotaSnapshot(stateDir, "claude")?.windows[0]?.shareLeft, 1.0)

      // After confirmation, a real drop updates immediately, and a new resetAt (>15m shift) adopts on the 1st reading.
      assert.equal(pushAt(80, 0.85).snapshot.windows[0]?.shareLeft, 0.85)
      assert.equal(pushAt(310, 1.0, nextResetAt).snapshot.windows[0]?.shareLeft, 1.0)

      // Live-polled MiniMax via readLimits applies the exact same rule when stateDir is configured.
      const providerUrl = await provider.start()
      const pollStateDir = mkdtempSync(join(tmpdir(), "quotapus-minimax-rule-"))
      try {
        const pollResetMs = Date.parse("2026-12-26T23:00:00.000Z")
        const config = buildConfigFor(providerUrl)
        const setRemains = (remainingPct: number) => {
          provider.tokenPlan = {
            base_resp: { status_code: 0, status_msg: "success" },
            model_remains: [
              {
                model_name: "general",
                start_time: pollResetMs - 5 * 3_600_000,
                end_time: pollResetMs,
                remains_time: 5 * 3_600_000,
                current_interval_total_count: 0,
                current_interval_usage_count: 0,
                current_interval_status: 1,
                current_interval_remaining_percent: remainingPct,
                weekly_start_time: pollResetMs - 7 * 86_400_000,
                weekly_end_time: pollResetMs + 6 * 86_400_000,
                weekly_remains_time: 6 * 86_400_000,
                current_weekly_total_count: 0,
                current_weekly_usage_count: 0,
                current_weekly_status: 1,
                current_weekly_remaining_percent: 80,
              },
            ],
          }
        }
        setRemains(80)
        const firstPoll = await readLimits({
          config: () => config,
          subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
          stateDir: () => pollStateDir,
          now: () => new Date(baseMs),
        })
        assert.equal(firstPoll.subscriptions.find((s) => s.id === "minimax")?.windows[0]?.shareLeft, 0.8)

        // Single spurious higher reading within the same window stays at 0.80.
        setRemains(95)
        const secondPoll = await readLimits({
          config: () => config,
          subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
          stateDir: () => pollStateDir,
          now: () => new Date(baseMs + 5 * 60_000),
        })
        assert.equal(secondPoll.subscriptions.find((s) => s.id === "minimax")?.windows[0]?.shareLeft, 0.8)

        // Two more confirming polls within 30 minutes adopt 0.95.
        await readLimits({
          config: () => config,
          subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
          stateDir: () => pollStateDir,
          now: () => new Date(baseMs + 10 * 60_000),
        })
        const fourthPoll = await readLimits({
          config: () => config,
          subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
          stateDir: () => pollStateDir,
          now: () => new Date(baseMs + 15 * 60_000),
        })
        assert.equal(fourthPoll.subscriptions.find((s) => s.id === "minimax")?.windows[0]?.shareLeft, 0.95)
      } finally {
        rmSync(pollStateDir, { recursive: true, force: true })
      }
    } finally {
      await provider.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
