/**
 * Tests for local provider CLI collectors (`agy usage --json`, `codex app-server`),
 * Claude Code statusLine stdin ingestion, `quotapus sync-quota`, and `quotapus limits --history`
 * (SRQ-QTP-022, SRQ-QTP-023).
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  QuotapusServer,
  createScheduleRouteHandler,
  formatClaudeStatusLine,
  parseAgyUsageOutput,
  parseClaudeStatusLineInput,
  parseCodexRateLimitsResult,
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

/** Official Claude Code 2.1.80+ statusLine stdin JSON fixture with private local fields. */
const CLAUDE_STATUSLINE_FIXTURE = {
  model: { display_name: "Claude Opus" },
  context_window: { used_percentage: 22.4 },
  cwd: "/tmp/private-project",
  workspace: { current_dir: "/tmp/private-project" },
  transcript_path: "/tmp/example-claude/projects/secret.jsonl",
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: 1798223961 },
    seven_day: { used_percentage: 41.2, resets_at: 1798324592 },
  },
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

describe("SRQ-QTP-023: provider CLI parsers and Claude statusLine parsing", () => {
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

  it("parses Claude Code statusLine JSON while stripping local paths and handling absent rate_limits", () => {
    const readAt = "2026-12-25T13:40:00.000Z"
    const parsed = parseClaudeStatusLineInput(JSON.stringify(CLAUDE_STATUSLINE_FIXTURE), readAt, "laptop")
    assert.equal(parsed.ok, true)
    if (!parsed.ok || parsed.empty) assert.fail("expected populated Claude snapshot")

    assert.equal(parsed.snapshot.subscription, "claude")
    assert.equal(parsed.snapshot.source, "claude-statusline")
    const serialized = JSON.stringify(parsed.snapshot)
    assert.equal(serialized.includes("private-project"), false, "cwd/workspace must never be retained")
    assert.equal(serialized.includes("secret.jsonl"), false, "transcript_path must never be retained")
    assert.equal(formatClaudeStatusLine(parsed.snapshot.windows), "Claude 5h: 77% left | week: 59% left")

    const preFirstTurn = parseClaudeStatusLineInput(JSON.stringify({ cwd: "/tmp" }), readAt)
    assert.equal(preFirstTurn.ok, true)
    if (preFirstTurn.ok) assert.equal(preFirstTurn.empty, true)
  })
})

describe("SRQ-QTP-022 & SRQ-QTP-023: end-to-end quotapus sync-quota and limits --history", () => {
  it("collects agy + codex + claude statusLine, exposes all providers in limits, and queries history", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-sync-quota-"))
    const stateDir = join(tempDir, "state")
    const fakeAgy = join(tempDir, "fake-agy.mjs")
    const fakeCodex = join(tempDir, "fake-codex.mjs")

    // Adjust fixture reset timestamps into the future relative to test runtime so GET /limits marks them known.
    const future5hSec = Math.floor((Date.now() + 4 * 3_600_000) / 1000)
    const futureWeekSec = Math.floor((Date.now() + 4 * 86_400_000) / 1000)
    const future5hIso = new Date(future5hSec * 1000).toISOString()
    const futureWeekIso = new Date(futureWeekSec * 1000).toISOString()

    const liveAgyFixture = structuredClone(AGY_USAGE_FIXTURE)
    liveAgyFixture.command.data.groups[0]!.buckets[0]!.reset_time = futureWeekIso
    liveAgyFixture.command.data.groups[0]!.buckets[1]!.reset_time = future5hIso
    liveAgyFixture.command.data.groups[1]!.buckets[0]!.reset_time = futureWeekIso

    const liveCodexFixture = structuredClone(CODEX_RATE_LIMITS_FIXTURE)
    liveCodexFixture.rateLimits.primary.resetsAt = future5hSec
    liveCodexFixture.rateLimits.secondary.resetsAt = futureWeekSec
    liveCodexFixture.rateLimitsByLimitId.codex.primary.resetsAt = future5hSec
    liveCodexFixture.rateLimitsByLimitId.codex.secondary.resetsAt = futureWeekSec

    const liveClaudeFixture = structuredClone(CLAUDE_STATUSLINE_FIXTURE)
    liveClaudeFixture.rate_limits.five_hour.resets_at = future5hSec
    liveClaudeFixture.rate_limits.seven_day.resets_at = futureWeekSec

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

        // 2. Passive Claude Code statusLine sync with --print-status
        const claudeRun = await runCliWithStdin(
          ["sync-quota", "--from-claude-statusline", "--print-status", "--machine", "dev-workstation"],
          { env: remoteEnv, stdin: JSON.stringify(liveClaudeFixture) },
        )
        assert.equal(claudeRun.status, 0, claudeRun.stderr)
        assert.equal(claudeRun.stdout.trim(), "Claude 5h: 77% left | week: 59% left")

        // 3. `quotapus limits --json` now reports minimax, google, claude, AND openai as known
        const limitsRun = await runCliWithStdin(["limits", "--json"], { env: remoteEnv })
        assert.equal(limitsRun.status, 0, limitsRun.stderr)
        const limitsBody = JSON.parse(limitsRun.stdout) as {
          subscriptions: Array<{ id: string; state: string; source?: string }>
        }
        for (const id of ["minimax", "claude", "google", "openai"]) {
          const sub = limitsBody.subscriptions.find((entry) => entry.id === id)
          assert.equal(sub?.state, "known", `expected subscription "${id}" to be known`)
        }

        // 4. `quotapus limits --history` returns recorded entries (both JSON and text)
        const histJsonRun = await runCliWithStdin(
          ["limits", "--history", "--subscription", "claude", "--json"],
          { env: remoteEnv },
        )
        assert.equal(histJsonRun.status, 0, histJsonRun.stderr)
        const histJson = JSON.parse(histJsonRun.stdout) as { entries: Array<{ subscription: string }> }
        assert.equal(histJson.entries.length, 1)
        assert.equal(histJson.entries[0]?.subscription, "claude")

        const histTextRun = await runCliWithStdin(["limits", "--history"], { env: remoteEnv })
        assert.equal(histTextRun.status, 0, histTextRun.stderr)
        assert.match(histTextRun.stdout, /Recorded quota history:/)
        assert.match(histTextRun.stdout, /google \(agy-cli@dev-workstation\)/)
        assert.match(histTextRun.stdout, /openai \(codex-app-server@dev-workstation\)/)
        assert.match(histTextRun.stdout, /claude \(claude-statusline@dev-workstation\)/)
        assert.match(histTextRun.stdout, /minimax \(minimax-api\)/)

        // 5. Validation refusals fail loudly (exit 2)
        const badProvider = await runCliWithStdin(["sync-quota", "--provider", "claude"], { env: remoteEnv })
        assert.equal(badProvider.status, 2)
        assert.match(badProvider.stderr, /--from-claude-statusline/)

        const badHistoryFlag = await runCliWithStdin(["limits", "--limit", "10"], { env: remoteEnv })
        assert.equal(badHistoryFlag.status, 2)
        assert.match(badHistoryFlag.stderr, /require --history/)

        // 6. Claude statusLine --print-status fails open (exit 0 + prints status) when server is unreachable
        const offlineClaude = await runCliWithStdin(
          ["sync-quota", "--from-claude-statusline", "--print-status"],
          {
            env: { QUOTAPUS_REMOTE_URL: "http://127.0.0.1:1", QUOTAPUS_API_TOKEN: TEST_TOKEN },
            stdin: JSON.stringify(liveClaudeFixture),
          },
        )
        assert.equal(offlineClaude.status, 0, offlineClaude.stderr)
        assert.equal(offlineClaude.stdout.trim(), "Claude 5h: 77% left | week: 59% left")
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
