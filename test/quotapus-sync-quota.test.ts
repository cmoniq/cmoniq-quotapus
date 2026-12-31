/**
 * Tests for local provider CLI collectors (`agy usage --json`, `codex app-server`),
 * generic passive stdin ingestion (`quotapus sync-quota --from-stdin`), removed-flag
 * migration refusals, and `quotapus limits --history` (SRQ-QTP-022, SRQ-QTP-023, WF-QTP-03).
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  MAX_STDIN_SNAPSHOT_BYTES,
  QuotapusServer,
  createScheduleRouteHandler,
  parseAgyUsageOutput,
  parseCodexRateLimitsResult,
  parseStdinQuotaSnapshot,
} from "../src/index.js"
import { buildConfigFor, KEY } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const CLI = join(import.meta.dirname, "..", "src", "cli.js")
const TEST_TOKEN = "invented-sync-quota-token-0123456789"

/** Sanitized fixture matching the live `agy usage --json` structure observed on 2026-12-25. */
const AGY_USAGE_FIXTURE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-28T16:40:02Z\n",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.977518618106842,
              reset_time: "2026-12-28T16:40:02Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9711005091667175,
              reset_time: "2026-12-25T18:12:54Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-31T02:04:06Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
}

/** Sanitized fixture matching live `codex app-server` `account/rateLimits/read` observed on 2026-12-25. */
const CODEX_RATE_LIMITS_FIXTURE = {
  ordinaryUsageAllowed: false,
  accountId: "00000000-0000-0000-0000-000000000000",
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1798223961 },
    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1798324592 },
    planType: "plus",
    rateLimitReachedType: "rate_limit_reached",
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1798223961 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1798324592 },
      planType: "plus",
      rateLimitReachedType: "rate_limit_reached",
    },
  },
  rateLimitUpsell: {
    title: "You're out of Codex messages",
    request_url: "https://example.invalid/upgrade",
  },
}

/** Normalized generic quota snapshot fixture piped into `quotapus sync-quota --from-stdin`. */
const NORMALIZED_CLAUDE_SNAPSHOT = {
  subscription: "claude",
  label: "Claude",
  source: "claude-statusline",
  readAt: "2026-12-25T13:40:00.000Z",
  windows: [
    { model: "general", window: "5h", shareLeft: 0.765, resetAt: "2026-12-25T18:19:21.000Z" },
    { model: "general", window: "week", shareLeft: 0.588, resetAt: "2026-12-26T22:16:32.000Z" },
  ],
}

function runCliWithStdin(
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--no-warnings", CLI, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        QUOTAPUS_EXTENSION: "",
        ...options.env,
      },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin)
    }
    child.stdin.end()
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
  })
}

describe("SRQ-QTP-023: provider CLI parsers and generic --from-stdin parsing", () => {
  it("parses real agy usage --json output including untouched 100% rolling windows", () => {
    const readAt = "2026-12-25T13:38:00.000Z"
    const parsed = parseAgyUsageOutput(JSON.stringify(AGY_USAGE_FIXTURE), readAt, "workstation")
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return

    assert.equal(parsed.value.subscription, "google")
    assert.equal(parsed.value.source, "agy-cli")
    assert.equal(parsed.value.sourceMachine, "workstation")
    assert.equal(parsed.value.windows.length, 4)

    const gemWeek = parsed.value.windows.find((w) => w.model === "gemini" && w.window === "week")
    assert.ok(gemWeek)
    assert.ok(Math.abs(gemWeek.shareLeft - 0.977519) < 1e-5)
    assert.equal(gemWeek.resetAt, "2026-12-28T16:40:02.000Z")

    const tp5h = parsed.value.windows.find((w) => w.model === "3p" && w.window === "5h")
    assert.ok(tp5h)
    assert.equal(tp5h.shareLeft, 1)
    assert.equal(tp5h.resetAt, undefined)
  })

  it("parses real codex app-server rateLimits output and strips accountId and upsell metadata", () => {
    const readAt = "2026-12-25T13:39:00.000Z"
    const parsed = parseCodexRateLimitsResult(CODEX_RATE_LIMITS_FIXTURE, readAt, "workstation")
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return

    assert.equal(parsed.value.subscription, "openai")
    assert.equal(parsed.value.source, "codex-app-server")
    assert.equal(parsed.value.note, "rate_limit_reached")
    const serialized = JSON.stringify(parsed.value)
    assert.equal(serialized.includes("00000000-0000"), false, "accountId must never leave parser")
    assert.equal(serialized.includes("example.invalid"), false, "upsell URLs must never leave parser")

    const w5h = parsed.value.windows.find((w) => w.model === "codex" && w.window === "5h")
    const wWeek = parsed.value.windows.find((w) => w.model === "codex" && w.window === "week")
    assert.equal(w5h?.shareLeft, 1)
    assert.equal(w5h?.resetAt, new Date(1798223961 * 1000).toISOString())
    assert.equal(wWeek?.shareLeft, 0)
    assert.equal(wWeek?.resetAt, new Date(1798324592 * 1000).toISOString())
  })

  it("parses normalized --from-stdin quota snapshots and rejects unrecognized IDE fields", () => {
    const now = new Date("2026-12-25T13:45:00.000Z")
    const parsed = parseStdinQuotaSnapshot(JSON.stringify(NORMALIZED_CLAUDE_SNAPSHOT), {
      machineId: "laptop",
      now,
    })
    assert.equal(parsed.ok, true)
    if (!parsed.ok) assert.fail("expected valid normalized snapshot")
    assert.equal(parsed.value.subscription, "claude")
    assert.equal(parsed.value.source, "claude-statusline")
    assert.equal(parsed.value.sourceMachine, "laptop")
    assert.equal(parsed.value.windows.length, 2)

    const { subscription: _sub, ...withoutSub } = NORMALIZED_CLAUDE_SNAPSHOT
    const viaFlag = parseStdinQuotaSnapshot(JSON.stringify(withoutSub), {
      explicitSubscription: "claude",
      now,
    })
    assert.equal(viaFlag.ok, true)
    if (viaFlag.ok) assert.equal(viaFlag.value.subscription, "claude")

    const missingSub = parseStdinQuotaSnapshot(JSON.stringify(withoutSub), { now })
    assert.equal(missingSub.ok, false)

    const conflictingSub = parseStdinQuotaSnapshot(JSON.stringify(NORMALIZED_CLAUDE_SNAPSHOT), {
      explicitSubscription: "openai",
      now,
    })
    assert.equal(conflictingSub.ok, false)

    const leakedIdeFields = parseStdinQuotaSnapshot(
      JSON.stringify({
        ...NORMALIZED_CLAUDE_SNAPSHOT,
        cwd: "/tmp/private-project",
        transcript_path: "/tmp/secret.jsonl",
      }),
      { now },
    )
    assert.equal(leakedIdeFields.ok, false)
    if (!leakedIdeFields.ok) assert.match(leakedIdeFields.reason, /disallowed key/)
  })
})

describe("SRQ-QTP-022 & SRQ-QTP-023: end-to-end quotapus sync-quota and limits --history", () => {
  it("collects agy + codex + generic --from-stdin, exposes all providers in limits, and refuses retired IDE flags", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-sync-quota-"))
    const stateDir = join(tempDir, "state")
    const fakeAgy = join(tempDir, "fake-agy.mjs")
    const fakeCodex = join(tempDir, "fake-codex.mjs")

    // Adjust fixture reset timestamps into the future relative to test runtime so GET /limits marks them known.
    const future5hSec = Math.floor((Date.now() + 4 * 3_600_000) / 1000)
    const futureWeekSec = Math.floor((Date.now() + 4 * 86_400_000) / 1000)
    const future5hIso = new Date(future5hSec * 1000).toISOString()
    const futureWeekIso = new Date(futureWeekSec * 1000).toISOString()
    const nowIso = new Date().toISOString()

    const liveAgyFixture = structuredClone(AGY_USAGE_FIXTURE)
    liveAgyFixture.command.data.groups[0]!.buckets[0]!.reset_time = futureWeekIso
    liveAgyFixture.command.data.groups[0]!.buckets[1]!.reset_time = future5hIso
    liveAgyFixture.command.data.groups[1]!.buckets[0]!.reset_time = futureWeekIso

    const liveCodexFixture = structuredClone(CODEX_RATE_LIMITS_FIXTURE)
    liveCodexFixture.rateLimits.primary.resetsAt = future5hSec
    liveCodexFixture.rateLimits.secondary.resetsAt = futureWeekSec
    liveCodexFixture.rateLimitsByLimitId.codex.primary.resetsAt = future5hSec
    liveCodexFixture.rateLimitsByLimitId.codex.secondary.resetsAt = futureWeekSec

    const liveStdinSnapshot = {
      subscription: "claude",
      label: "Claude",
      source: "claude-statusline",
      readAt: nowIso,
      windows: [
        { model: "general", window: "5h", shareLeft: 0.765, resetAt: future5hIso },
        { model: "general", window: "week", shareLeft: 0.588, resetAt: futureWeekIso },
      ],
    }

    writeFileSync(
      fakeAgy,
      `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(liveAgyFixture))});\n`,
    )
    chmodSync(fakeAgy, 0o755)

    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    console.log(JSON.stringify({ id: 1, result: { userAgent: "fake-codex" } }));
  } else if (msg.id === 2 && msg.method === "account/rateLimits/read") {
    console.log(JSON.stringify({ id: 2, result: ${JSON.stringify(liveCodexFixture)} }));
    process.exit(0);
  }
});
`,
    )
    chmodSync(fakeCodex, 0o755)

    const provider = new StandInProvider()
    try {
      const providerUrl = await provider.start()
      const server = new QuotapusServer({
        config: () => buildConfigFor(providerUrl),
        providerKey: () => KEY,
        subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
        apiToken: TEST_TOKEN,
        stateDir: () => stateDir,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          onScheduleChange: () => {},
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseUrl = `http://127.0.0.1:${port}`
      const remoteEnv = {
        QUOTAPUS_REMOTE_URL: baseUrl,
        QUOTAPUS_API_TOKEN: TEST_TOKEN,
        QUOTAPUS_AGY_BIN: fakeAgy,
        QUOTAPUS_CODEX_BIN: fakeCodex,
      }

      try {
        // 1. Active CLI sync for google + openai
        const syncRun = await runCliWithStdin(["sync-quota", "--machine", "dev-workstation", "--json"], {
          env: remoteEnv,
        })
        assert.equal(syncRun.status, 0, syncRun.stderr)
        const syncJson = JSON.parse(syncRun.stdout) as {
          results: Array<{ provider: string; ok: boolean; recordedHistory: boolean }>
        }
        assert.equal(syncJson.results.length, 2)
        assert.equal(syncJson.results.every((r) => r.ok && r.recordedHistory), true)

        // 2. Generic passive stdin snapshot sync (--from-stdin)
        const stdinRun = await runCliWithStdin(
          ["sync-quota", "--from-stdin", "--machine", "dev-workstation", "--json"],
          { env: remoteEnv, stdin: JSON.stringify(liveStdinSnapshot) },
        )
        assert.equal(stdinRun.status, 0, stdinRun.stderr)
        const stdinBody = JSON.parse(stdinRun.stdout) as {
          ok: boolean
          recordedHistory: boolean
          snapshot: { subscription: string; source: string; sourceMachine: string }
        }
        assert.equal(stdinBody.ok, true)
        assert.equal(stdinBody.recordedHistory, true)
        assert.equal(stdinBody.snapshot.subscription, "claude")
        assert.equal(stdinBody.snapshot.sourceMachine, "dev-workstation")

        // 2b. Partial window update on claude preserves unexpired sibling weekly window
        const partial5h = {
          label: "Claude",
          source: "claude-stream-json",
          readAt: new Date(Date.now() + 1_000).toISOString(),
          windows: [{ model: "general", window: "5h", shareLeft: 0.72, resetAt: future5hIso }],
        }
        const partialRun = await runCliWithStdin(
          ["sync-quota", "--from-stdin", "--subscription", "claude", "--machine", "dev-workstation", "--json"],
          { env: remoteEnv, stdin: JSON.stringify(partial5h) },
        )
        assert.equal(partialRun.status, 0, partialRun.stderr)

        // 3. `quotapus limits --json` now reports minimax, google, claude (with both 5h and week), AND openai as known
        const limitsRun = await runCliWithStdin(["limits", "--json"], { env: remoteEnv })
        assert.equal(limitsRun.status, 0, limitsRun.stderr)
        const limitsBody = JSON.parse(limitsRun.stdout) as {
          subscriptions: Array<{ id: string; state: string; source?: string; windows: Array<{ window: string }> }>
        }
        for (const id of ["minimax", "claude", "google", "openai"]) {
          const sub = limitsBody.subscriptions.find((entry) => entry.id === id)
          assert.equal(sub?.state, "known", `expected subscription "${id}" to be known`)
        }
        const claudeSub = limitsBody.subscriptions.find((entry) => entry.id === "claude")
        assert.deepEqual(
          claudeSub?.windows.map((w) => w.window).sort(),
          ["5h", "week"],
        )

        // 4. `quotapus limits --history` returns recorded entries (both JSON and text)
        const histJsonRun = await runCliWithStdin(
          ["limits", "--history", "--subscription", "claude", "--json"],
          { env: remoteEnv },
        )
        assert.equal(histJsonRun.status, 0, histJsonRun.stderr)
        const histJson = JSON.parse(histJsonRun.stdout) as { entries: Array<{ subscription: string }> }
        assert.equal(histJson.entries.length, 2)
        assert.equal(histJson.entries[0]?.subscription, "claude")

        const histTextRun = await runCliWithStdin(["limits", "--history"], { env: remoteEnv })
        assert.equal(histTextRun.status, 0, histTextRun.stderr)
        assert.match(histTextRun.stdout, /Recorded quota history:/)
        assert.match(histTextRun.stdout, /google \(agy-cli@dev-workstation\)/)
        assert.match(histTextRun.stdout, /openai \(codex-app-server@dev-workstation\)/)
        assert.match(histTextRun.stdout, /claude \(claude-statusline@dev-workstation\)/)
        assert.match(histTextRun.stdout, /minimax \(minimax-api\)/)

        // 5. Validation & retired IDE-flag refusals fail loudly (exit 2) with migration hints
        const badProvider = await runCliWithStdin(["sync-quota", "--provider", "claude"], { env: remoteEnv })
        assert.equal(badProvider.status, 2)
        assert.match(badProvider.stderr, /--from-stdin/)
        assert.match(badProvider.stderr, /ide-adapter quota ingest/)

        const retiredStatusLine = await runCliWithStdin(["sync-quota", "--from-claude-statusline"], {
          env: remoteEnv,
        })
        assert.equal(retiredStatusLine.status, 2)
        assert.match(retiredStatusLine.stderr, /Migration:.*ide-adapter quota ingest/)

        const retiredStreamJson = await runCliWithStdin(["sync-quota", "--from-claude-stream-json"], {
          env: remoteEnv,
        })
        assert.equal(retiredStreamJson.status, 2)
        assert.match(retiredStreamJson.stderr, /Migration:.*ide-adapter quota ingest/)

        const retiredPrintStatus = await runCliWithStdin(["sync-quota", "--print-status"], {
          env: remoteEnv,
        })
        assert.equal(retiredPrintStatus.status, 2)
        assert.match(retiredPrintStatus.stderr, /Migration:.*ide-adapter quota ingest/)

        const combinedConflict = await runCliWithStdin(
          ["sync-quota", "--from-stdin", "--provider", "google"],
          { env: remoteEnv },
        )
        assert.equal(combinedConflict.status, 2)

        const subWithoutStdin = await runCliWithStdin(
          ["sync-quota", "--subscription", "claude"],
          { env: remoteEnv },
        )
        assert.equal(subWithoutStdin.status, 2)

        const badHistoryFlag = await runCliWithStdin(["limits", "--limit", "10"], { env: remoteEnv })
        assert.equal(badHistoryFlag.status, 2)
        assert.match(badHistoryFlag.stderr, /require --history/)

        // 6. Oversized stdin fails closed (exit 1) without altering stored snapshot
        const oversize = await runCliWithStdin(["sync-quota", "--from-stdin"], {
          env: remoteEnv,
          stdin: "x".repeat(MAX_STDIN_SNAPSHOT_BYTES + 128),
        })
        assert.equal(oversize.status, 1)
        assert.match(oversize.stderr, /maximum size/)
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
