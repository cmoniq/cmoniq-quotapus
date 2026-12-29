/**
 * Shared Claude stdin ingestion runners and snapshot upload helpers for `quotapus sync-quota`
 * (SRQ-QTP-023, SRQ-QTP-032).
 */

import type { AdviceAnswer } from "./advise.js"
import { streamClaudeStreamJson } from "./claude-stream-parser.js"
import { printResult, reportRefusal } from "./output.js"
import { formatClaudeStatusLine, parseClaudeStatusLineInput } from "./quota-collectors.js"
import type { QuotaSnapshotInput } from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"

/** Timeout for statusLine push requests so Claude Code's TUI is never delayed. */
const STATUSLINE_PUSH_TIMEOUT_MS = 2_500

/** Maximum bytes accepted on stdin for `--from-claude-statusline` (256 KiB). */
export const MAX_STATUSLINE_STDIN_BYTES = 262_144

/** Maximum bytes accepted on stdin for `--from-claude-stream-json` (4 MiB). */
export const MAX_STREAM_JSON_STDIN_BYTES = 4 * 1024 * 1024

/** Run `quotapus sync-quota --from-claude-statusline` (SRQ-QTP-023). */
export async function runClaudeStatusLineSync(options: {
  readonly machineId: string
  readonly explicitConfigPath?: string
  readonly printStatus: boolean
  readonly dryRun: boolean
  readonly wantJson: boolean
}): Promise<number> {
  const stdinResult = await readStdinBounded(MAX_STATUSLINE_STDIN_BYTES)
  if (!stdinResult.ok) {
    if (options.printStatus) return 0
    reportRefusal(`ERROR: ${stdinResult.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  const readAt = new Date().toISOString()
  const parsed = parseClaudeStatusLineInput(stdinResult.value, readAt, options.machineId)
  if (!parsed.ok) {
    if (options.printStatus) return 0
    reportRefusal(`REFUSED: ${parsed.reason}`, "quotapus.command.refused")
    return 1
  }
  if (parsed.empty) {
    if (options.wantJson) {
      printResult(JSON.stringify({ ok: true, skipped: true, reason: parsed.reason }, null, 2))
    }
    return 0
  }

  const snapshot = parsed.snapshot
  const statusText = formatClaudeStatusLine(snapshot.windows)

  if (options.dryRun) {
    if (options.wantJson) {
      printResult(JSON.stringify({ dryRun: true, snapshot }, null, 2))
    } else {
      printResult(options.printStatus ? statusText : `dry-run: ${statusText}`)
    }
    return 0
  }

  const target = resolveRemoteTarget({
    ...(options.explicitConfigPath ? { explicitConfigPath: options.explicitConfigPath } : {}),
  })
  if (!target.ok) {
    if (options.printStatus) {
      printResult(statusText)
      return 0
    }
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }

  const push = await pushSnapshot(target.baseUrl, target.apiToken, snapshot, STATUSLINE_PUSH_TIMEOUT_MS)
  if (!push.ok) {
    if (options.printStatus) {
      // Fail open for Claude Code's status bar so an unreachable server never breaks the TUI.
      printResult(statusText)
      return 0
    }
    reportRefusal(`ERROR: failed to sync claude quota: ${push.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  await syncAdviceToLocalRizzstructions(target.baseUrl, target.apiToken, STATUSLINE_PUSH_TIMEOUT_MS)

  if (options.wantJson) {
    printResult(
      JSON.stringify({ ok: true, recordedHistory: push.recordedHistory, snapshot }, null, 2),
    )
  } else {
    printResult(options.printStatus ? statusText : `claude: synced (${statusText})`)
  }
  return 0
}

/** Run `quotapus sync-quota --from-claude-stream-json` (SRQ-QTP-032). */
export async function runClaudeStreamJsonSync(options: {
  readonly machineId: string
  readonly explicitConfigPath?: string
  readonly dryRun: boolean
  readonly wantJson: boolean
}): Promise<number> {
  const readAt = new Date().toISOString()
  const parsed = await streamClaudeStreamJson(process.stdin, {
    maxBytes: MAX_STREAM_JSON_STDIN_BYTES,
    readAt,
    sourceMachine: options.machineId,
  })
  if (!parsed.ok) {
    const isSizeError = /maximum size/i.test(parsed.reason)
    reportRefusal(
      `${isSizeError ? "ERROR" : "REFUSED"}: ${parsed.reason}`,
      isSizeError ? "quotapus.quota.sync_failed" : "quotapus.command.refused",
    )
    return 1
  }

  const snapshot = parsed.value
  const statusText = formatClaudeStatusLine(snapshot.windows)

  if (options.dryRun) {
    printResult(
      options.wantJson
        ? JSON.stringify({ dryRun: true, snapshot }, null, 2)
        : `dry-run: ${statusText}`,
    )
    return 0
  }

  const target = resolveRemoteTarget({
    ...(options.explicitConfigPath ? { explicitConfigPath: options.explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }

  const push = await pushSnapshot(target.baseUrl, target.apiToken, snapshot)
  if (!push.ok) {
    reportRefusal(`ERROR: failed to sync claude quota: ${push.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  await syncAdviceToLocalRizzstructions(target.baseUrl, target.apiToken, 3_000)

  if (options.wantJson) {
    printResult(
      JSON.stringify({ ok: true, recordedHistory: push.recordedHistory, snapshot }, null, 2),
    )
  } else {
    printResult(`claude: synced (${statusText})`)
  }
  return 0
}

/** Fetch fresh advice from the quotapus target and best-effort push it to local rizzstructions. */
export async function syncAdviceToLocalRizzstructions(
  baseUrl: string,
  apiToken: string | undefined,
  timeoutMs: number,
): Promise<void> {
  try {
    const reply = await requestQuotapusJson({
      baseUrl,
      path: "/v1/advise",
      method: "GET",
      timeoutMs,
      ...(apiToken ? { apiToken } : {}),
    })
    if (reply.ok && reply.body && typeof reply.body === "object") {
      await publishQuotaAdviceToRizzstructions(reply.body as AdviceAnswer)
    }
  } catch {
    // Best-effort fail-open: never disturb quota sync or Claude statusLine output.
  }
}

/** Submit one normalized quota snapshot to `PUT /v1/limits/:subscription`. */
export async function pushSnapshot(
  baseUrl: string,
  apiToken: string | undefined,
  snapshot: QuotaSnapshotInput,
  timeoutMs?: number,
): Promise<
  | { readonly ok: true; readonly recordedHistory: boolean }
  | { readonly ok: false; readonly reason: string }
> {
  const payload = {
    label: snapshot.label,
    source: snapshot.source,
    ...(snapshot.sourceMachine ? { sourceMachine: snapshot.sourceMachine } : {}),
    readAt: snapshot.readAt,
    ...(snapshot.note ? { note: snapshot.note } : {}),
    windows: snapshot.windows,
  }
  const reply = await requestQuotapusJson({
    baseUrl,
    path: `/v1/limits/${encodeURIComponent(snapshot.subscription)}`,
    method: "PUT",
    body: payload,
    ...(apiToken ? { apiToken } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  if (!reply.ok) return { ok: false, reason: reply.reason }
  const recordedHistory =
    typeof reply.body === "object" &&
    reply.body !== null &&
    (reply.body as { recordedHistory?: unknown }).recordedHistory === true
  return { ok: true, recordedHistory }
}

/** Read stdin up to `maxBytes`, aborting with a diagnostic if the limit is exceeded. */
export async function readStdinBounded(
  maxBytes: number,
): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buf.length
    if (total > maxBytes) {
      return { ok: false, reason: `stdin payload exceeds maximum size of ${maxBytes} bytes` }
    }
    chunks.push(buf)
  }
  return { ok: true, value: Buffer.concat(chunks).toString("utf8") }
}
