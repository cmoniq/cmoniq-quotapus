/**
 * Tests for headless Claude Code NDJSON stream-json quota ingestion
 * (`quotapus sync-quota --from-claude-stream-json`) (SRQ-QTP-032).
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { parseClaudeStreamJsonInput, streamClaudeStreamJson } from "../src/claude-stream-parser.js"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { MAX_STREAM_JSON_STDIN_BYTES } from "../src/sync-quota-claude.js"
import { archiveFolderOfTestRun, buildConfigFor, KEY } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const CLI = join(import.meta.dirname, "..", "src", "cli.js")
const TEST_TOKEN = ["claude", "stream", "token", "0123456789"].join("-")

function runCliWithStdin(
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string | Buffer } = {},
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
    child.stdin.on("error", () => {
      // Ignore EPIPE if child closes early.
    })
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin)
    }
    child.stdin.end()
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
  })
}

describe("SRQ-QTP-032: parseClaudeStreamJsonInput", () => {
  it("merges separate five_hour and seven_day rate_limit_event lines keeping latest per window without transcript leakage", () => {
    const readAt = "2026-12-28T20:00:00.000Z"
    const reset5h1 = 1798500000
    const reset5h2 = 1798500600
    const reset7d = 1799000000
    const stream = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        cwd: "/srv/secret-workspace/project-alpha",
        session_id: "sess-private-123",
      }),
      JSON.stringify({
        type: "user",
        message: { content: "SUPER_SECRET_USER_PROMPT_TOKEN_XYZ" },
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          utilization: 0.15,
          resetsAt: reset5h1,
        },
        uuid: "evt-1",
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "CONFIDENTIAL_MODEL_RESPONSE_ABC" },
            { type: "tool_use", name: "Read", input: { file_path: "/tmp/example-user/.ssh/config" } },
          ],
        },
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "seven_day",
          utilization: 0.42,
          resetsAt: reset7d,
        },
        uuid: "evt-2",
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          rateLimitType: "five_hour",
          utilization: 0.28,
          resetsAt: reset5h2,
        },
        uuid: "evt-3",
      }),
      JSON.stringify({
        type: "result",
        result: "CONFIDENTIAL_FINAL_SUMMARY_DEF",
      }),
    ].join("\n")

    const parsed = parseClaudeStreamJsonInput(stream, readAt, "worker-board")
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return

    assert.equal(parsed.value.subscription, "claude")
    assert.equal(parsed.value.label, "Claude")
    assert.equal(parsed.value.source, "claude-stream-json")
    assert.equal(parsed.value.sourceMachine, "worker-board")
    assert.equal(parsed.value.windows.length, 2)

    const w5h = parsed.value.windows.find((w) => w.window === "5h")
    const w7d = parsed.value.windows.find((w) => w.window === "week")
    assert.ok(w5h)
    assert.ok(w7d)
    assert.equal(w5h.shareLeft, 0.72)
    assert.equal(w5h.resetAt, new Date(reset5h2 * 1000).toISOString())
    assert.equal(w7d.shareLeft, 0.58)
    assert.equal(w7d.resetAt, new Date(reset7d * 1000).toISOString())

    const serialized = JSON.stringify(parsed.value)
    for (const forbidden of [
      "secret-workspace",
      "sess-private-123",
      "SUPER_SECRET_USER_PROMPT_TOKEN_XYZ",
      "CONFIDENTIAL_MODEL_RESPONSE_ABC",
      "CONFIDENTIAL_FINAL_SUMMARY_DEF",
      ".ssh/config",
      "evt-1",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `must not retain ${forbidden}`)
    }
  })

  it("handles rejected events, untouched 100% windows without resetsAt, and ignores unrelated side limits", () => {
    const readAt = "2026-12-28T20:00:00.000Z"
    const stream = [
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "overage", utilization: 0.9 },
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1798500000 },
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0 },
      }),
    ].join("\n")
    const parsed = parseClaudeStreamJsonInput(stream, readAt)
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    assert.equal(parsed.value.note, "rate_limit_reached")
    assert.equal(parsed.value.windows.length, 2)
    assert.equal(parsed.value.windows.find((w) => w.window === "5h")?.shareLeft, 0)
    assert.equal(parsed.value.windows.find((w) => w.window === "week")?.shareLeft, 1)
    assert.equal(parsed.value.windows.find((w) => w.window === "week")?.resetAt, undefined)
  })

  it("streams NDJSON incrementally across chunk boundaries while enforcing maxBytes", async () => {
    const readAt = "2026-12-28T20:00:00.000Z"
    const full = [
      JSON.stringify({ type: "assistant", message: { content: "x".repeat(400) } }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.3, resetsAt: 1798500000 },
      }),
      JSON.stringify({ type: "result", result: "done" }),
    ].join("\n")
    async function* tinyChunks(text: string): AsyncGenerator<Buffer> {
      const buf = Buffer.from(text, "utf8")
      for (let i = 0; i < buf.length; i += 37) {
        yield buf.subarray(i, i + 37)
      }
    }
    const streamed = await streamClaudeStreamJson(tinyChunks(full), {
      maxBytes: 4096,
      readAt,
      sourceMachine: "worker-board",
    })
    assert.equal(streamed.ok, true)
    if (streamed.ok) {
      assert.equal(streamed.value.windows.length, 1)
      assert.equal(streamed.value.windows[0]?.window, "5h")
      assert.equal(streamed.value.windows[0]?.shareLeft, 0.7)
    }
    const overLimit = await streamClaudeStreamJson(tinyChunks(full), { maxBytes: 128, readAt })
    assert.equal(overLimit.ok, false)
  })

  it("rejects empty streams and streams without valid rate_limit_event lines without echoing prompt text", () => {
    const readAt = "2026-12-28T20:00:00.000Z"
    assert.equal(parseClaudeStreamJsonInput("", readAt).ok, false)

    const noEvents = [
      JSON.stringify({ type: "system", cwd: "/private/path" }),
      JSON.stringify({ type: "assistant", message: { content: "DO_NOT_LEAK_PROMPT" } }),
      "non-json-noise DO_NOT_LEAK_NOISE",
    ].join("\n")
    const parsed = parseClaudeStreamJsonInput(noEvents, readAt)
    assert.equal(parsed.ok, false)
    if (!parsed.ok) {
      assert.match(parsed.reason, /rate_limit_event/)
      assert.equal(parsed.reason.includes("DO_NOT_LEAK"), false)
    }
  })
})

describe("SRQ-QTP-032: end-to-end quotapus sync-quota --from-claude-stream-json", () => {
  it("submits merged Claude quota snapshot, leaves snapshot unchanged on missing events or oversize stdin, and keeps logs clean", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-stream-json-"))
    const stateDir = join(tempDir, "state")
    const logTempDir = join(tempDir, "tmp")
    const provider = new StandInProvider()

    const future5hSec = Math.floor((Date.now() + 3 * 3_600_000) / 1000)
    const future7dSec = Math.floor((Date.now() + 3 * 86_400_000) / 1000)

    const validStream = [
      JSON.stringify({ type: "user", message: { content: "TOP_SECRET_PROMPT_CANARY_99" } }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.25, resetsAt: future5hSec },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash", input: { command: "cat /etc/secret-canary" } }] },
      }),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0.35, resetsAt: future7dSec },
      }),
    ].join("\n")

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
      const env = {
        QUOTAPUS_REMOTE_URL: baseUrl,
        QUOTAPUS_API_TOKEN: TEST_TOKEN,
        TMPDIR: logTempDir,
      }

      try {
        // 1. Valid stream-json syncs both 5h and week windows to PUT /v1/limits/claude.
        const okRun = await runCliWithStdin(
          ["sync-quota", "--from-claude-stream-json", "--machine", "worker-board", "--json"],
          { env, stdin: validStream },
        )
        assert.equal(okRun.status, 0, okRun.stderr)
        const okJson = JSON.parse(okRun.stdout) as {
          ok: boolean
          snapshot: { subscription: string; source: string; windows: Array<{ window: string; shareLeft: number }> }
        }
        assert.equal(okJson.ok, true)
        assert.equal(okJson.snapshot.subscription, "claude")
        assert.equal(okJson.snapshot.source, "claude-stream-json")
        assert.equal(okJson.snapshot.windows.find((w) => w.window === "5h")?.shareLeft, 0.75)
        assert.equal(okJson.snapshot.windows.find((w) => w.window === "week")?.shareLeft, 0.65)

        const storedBefore = await fetch(`${baseUrl}/v1/limits/claude`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(storedBefore.status, 200)
        const snapshotTextBefore = await storedBefore.text()
        assert.equal(snapshotTextBefore.includes("TOP_SECRET_PROMPT_CANARY_99"), false)
        assert.equal(snapshotTextBefore.includes("secret-canary"), false)

        // 1b. Partial-window update (five_hour only) preserves the still-unexpired seven_day sibling window.
        const partial5hOnly = `${JSON.stringify({
          type: "rate_limit_event",
          rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.3, resetsAt: future5hSec },
        })}\n`
        const partialRun = await runCliWithStdin(
          ["sync-quota", "--from-claude-stream-json", "--machine", "worker-board", "--json"],
          { env, stdin: partial5hOnly },
        )
        assert.equal(partialRun.status, 0, partialRun.stderr)
        const storedAfterPartial = (await (
          await fetch(`${baseUrl}/v1/limits/claude`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          })
        ).json()) as { snapshot: { windows: Array<{ window: string; shareLeft: number }> } }
        assert.equal(storedAfterPartial.snapshot.windows.find((w) => w.window === "5h")?.shareLeft, 0.7)
        assert.equal(storedAfterPartial.snapshot.windows.find((w) => w.window === "week")?.shareLeft, 0.65)
        const snapshotTextAfterPartial = await (
          await fetch(`${baseUrl}/v1/limits/claude`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          })
        ).text()

        // 2. Stream without rate_limit_event exits non-zero and leaves stored Claude snapshot unchanged.
        const missingEventsRun = await runCliWithStdin(
          ["sync-quota", "--from-claude-stream-json"],
          {
            env,
            stdin: `${JSON.stringify({ type: "assistant", message: { content: "NO_EVENT_CANARY_88" } })}\n`,
          },
        )
        assert.notEqual(missingEventsRun.status, 0)
        assert.match(missingEventsRun.stderr, /rate_limit_event/)
        assert.equal(missingEventsRun.stderr.includes("NO_EVENT_CANARY_88"), false)

        const storedAfterMissing = await (
          await fetch(`${baseUrl}/v1/limits/claude`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          })
        ).text()
        assert.equal(storedAfterMissing, snapshotTextAfterPartial)

        // 3. Oversized stdin exits non-zero with size diagnostic and leaves stored Claude snapshot unchanged.
        const oversizeBuffer = Buffer.alloc(MAX_STREAM_JSON_STDIN_BYTES + 2048, 0x61)
        const oversizeRun = await runCliWithStdin(["sync-quota", "--from-claude-stream-json"], {
          env,
          stdin: oversizeBuffer,
        })
        assert.notEqual(oversizeRun.status, 0)
        assert.match(oversizeRun.stderr, /maximum size|exceeds/i)

        const storedAfterOversize = await (
          await fetch(`${baseUrl}/v1/limits/claude`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
          })
        ).text()
        assert.equal(storedAfterOversize, snapshotTextAfterPartial)

        // 4. Conflicting flag combinations fail with exit code 2.
        const conflictRun = await runCliWithStdin(
          ["sync-quota", "--from-claude-stream-json", "--from-claude-statusline"],
          { env },
        )
        assert.equal(conflictRun.status, 2)

        const conflictProvider = await runCliWithStdin(
          ["sync-quota", "--from-claude-stream-json", "--provider", "google"],
          { env },
        )
        assert.equal(conflictProvider.status, 2)

        // 5. Verify cmon-logging archive files contain zero leaked prompt/transcript text.
        const archiveDir = archiveFolderOfTestRun(logTempDir)
        let logContent = ""
        try {
          for (const file of readdirSync(archiveDir)) {
            if (file.endsWith(".log")) {
              logContent += readFileSync(join(archiveDir, file), "utf8")
            }
          }
        } catch {
          // If no archive written under TMPDIR, nothing leaked there either.
        }
        assert.equal(logContent.includes("TOP_SECRET_PROMPT_CANARY_99"), false)
        assert.equal(logContent.includes("secret-canary"), false)
        assert.equal(logContent.includes("NO_EVENT_CANARY_88"), false)
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
