/**
 * Process runners for local CLI quota collectors (SRQ-QTP-023).
 *
 * - `collectAgyQuota`: runs `agy usage --json` (overridable via `QUOTAPUS_AGY_BIN`).
 * - `collectCodexQuota`: runs `codex -s read-only -a never app-server` and queries
 *   JSON-RPC `account/rateLimits/read` (overridable via `QUOTAPUS_CODEX_BIN`).
 */

import { spawn, type ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { prepareCommandInvocation } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"
import { parseAgyUsageOutput, parseCodexRateLimitsResult } from "./quota-parsers.js"
import type { QuotaSnapshotInput } from "./quota-store.js"
import type { ParseResult } from "./task-selector.js"
import { VERSION } from "./version.js"

export {
  formatClaudeStatusLine,
  parseAgyUsageOutput,
  parseClaudeStatusLineInput,
  parseCodexRateLimitsResult,
} from "./quota-parsers.js"
export type { ClaudeStatusLineParseResult } from "./quota-parsers.js"

/** Default CLI collector timeout in milliseconds. */
export const DEFAULT_COLLECTOR_TIMEOUT_MS = 15_000

/** Maximum buffered stdout size from a CLI collector (1 MiB). */
const MAX_COLLECTOR_OUTPUT_BYTES = 1024 * 1024

function terminateWindowsBatchTree(pid: number | undefined): void {
  if (process.platform !== "win32" || pid === undefined) return
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    })
    killer.on("error", () => undefined)
    killer.unref()
  } catch {
    // Best-effort process-tree cleanup on Windows.
  }
}

/** Run `agy usage --json` locally and parse Google Antigravity quota windows. */
export async function collectAgyQuota(
  options: {
    readonly agyBin?: string
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly sourceMachine?: string
    readonly now?: () => Date
  } = {},
): Promise<ParseResult<QuotaSnapshotInput>> {
  const env = options.env ?? process.env
  const bin = options.agyBin ?? (env.QUOTAPUS_AGY_BIN?.trim() || "agy")
  const timeoutMs = options.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS
  const readAt = (options.now ?? (() => new Date()))().toISOString()

  return await new Promise<ParseResult<QuotaSnapshotInput>>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: ParseResult<QuotaSnapshotInput>): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }

    let prepared
    let child: ChildProcessByStdio<null, Readable, Readable>
    try {
      prepared = prepareCommandInvocation(bin, ["usage", "--json"], { env })
      connectTo("agents", "cli")
      child = spawn(prepared.command, prepared.args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        windowsHide: prepared.windowsHide,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      finish({ ok: false, reason: `failed to run ${bin} usage --json: ${message}` })
      return
    }
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length <= MAX_COLLECTOR_OUTPUT_BYTES) stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length + chunk.length <= 8192) stderr += chunk
    })

    timer = setTimeout(() => {
      child.kill("SIGTERM")
      if (prepared.windowsVerbatimArguments) terminateWindowsBatchTree(child.pid)
      finish({ ok: false, reason: `${bin} usage --json timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    child.on("error", (err) => {
      finish({ ok: false, reason: `failed to run ${bin} usage --json: ${err.message}` })
    })
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = stderr.trim().split("\n").pop() || `exit code ${code}`
        finish({ ok: false, reason: `${bin} usage --json failed (${detail})` })
        return
      }
      finish(parseAgyUsageOutput(stdout, readAt, options.sourceMachine))
    })
  })
}

/** Run `codex -s read-only -a never app-server` and query `account/rateLimits/read`. */
export async function collectCodexQuota(
  options: {
    readonly codexBin?: string
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly sourceMachine?: string
    readonly now?: () => Date
  } = {},
): Promise<ParseResult<QuotaSnapshotInput>> {
  const env = options.env ?? process.env
  const bin = options.codexBin ?? (env.QUOTAPUS_CODEX_BIN?.trim() || "codex")
  const timeoutMs = options.timeoutMs ?? DEFAULT_COLLECTOR_TIMEOUT_MS
  const readAt = (options.now ?? (() => new Date()))().toISOString()

  return await new Promise<ParseResult<QuotaSnapshotInput>>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let prepared
    let child: ChildProcessByStdio<Writable, Readable, Readable>
    try {
      prepared = prepareCommandInvocation(bin, ["-s", "read-only", "-a", "never", "app-server"], { env })
      connectTo("agents", "cli")
      child = spawn(prepared.command, prepared.args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        windowsHide: prepared.windowsHide,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      resolve({ ok: false, reason: `failed to run ${bin} app-server: ${message}` })
      return
    }
    const finish = (result: ParseResult<QuotaSnapshotInput>): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        child.stdin.end()
      } catch {
        // Ignore already-closed stdin.
      }
      child.stdout.destroy()
      child.stderr.destroy()
      child.kill("SIGTERM")
      if (prepared.windowsVerbatimArguments) terminateWindowsBatchTree(child.pid)
      resolve(result)
    }

    let buffer = ""
    let stderr = ""
    let requestedRateLimits = false
    child.stdin.on("error", () => undefined)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length + chunk.length <= 8192) stderr += chunk
    })

    timer = setTimeout(() => {
      finish({ ok: false, reason: `${bin} app-server timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    child.on("error", (err) => {
      finish({ ok: false, reason: `failed to run ${bin} app-server: ${err.message}` })
    })
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk
      if (buffer.length > MAX_COLLECTOR_OUTPUT_BYTES) {
        finish({ ok: false, reason: `${bin} app-server output exceeded ${MAX_COLLECTOR_OUTPUT_BYTES} bytes` })
        return
      }
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        let msg: unknown
        try {
          msg = JSON.parse(trimmed) as unknown
        } catch {
          continue
        }
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) continue
        const obj = msg as Record<string, unknown>
        if (obj.id === 1 && !requestedRateLimits) {
          if (obj.error !== undefined) {
            finish({ ok: false, reason: `codex app-server initialize error: ${JSON.stringify(obj.error)}` })
            return
          }
          requestedRateLimits = true
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`)
          child.stdin.write(`${JSON.stringify({ id: 2, method: "account/rateLimits/read" })}\n`)
        } else if (obj.id === 2) {
          if (obj.error !== undefined) {
            finish({
              ok: false,
              reason: `codex account/rateLimits/read error: ${JSON.stringify(obj.error)}`,
            })
            return
          }
          finish(parseCodexRateLimitsResult(obj.result, readAt, options.sourceMachine))
          return
        }
      }
    })
    child.on("close", (code) => {
      const detail = stderr.trim().split("\n").pop() || `exit code ${code}`
      finish({ ok: false, reason: `${bin} app-server closed before answering rateLimits (${detail})` })
    })

    child.stdin.write(
      `${JSON.stringify({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "quotapus", version: VERSION } },
      })}\n`,
    )
  })
}
