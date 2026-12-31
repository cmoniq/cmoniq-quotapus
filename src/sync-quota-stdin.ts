/**
 * Generic passive stdin quota snapshot ingestion and snapshot upload helpers for
 * `quotapus sync-quota --from-stdin` (SRQ-QTP-022, SRQ-QTP-023).
 *
 * Keeps `quotapus` strictly agentic-IDE agnostic: callers (such as `ide-adapter quota ingest`
 * or custom workstation collectors) pipe a normalized, allowlisted quota snapshot JSON object
 * on stdin, which is validated via `parseReportedQuotaSnapshot` and pushed to
 * `PUT /v1/limits/:subscription`.
 */

import type { AdviceAnswer } from "./advise.js"
import { printResult, reportRefusal } from "./output.js"
import {
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  type QuotaSnapshotInput,
} from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"
import type { ParseResult } from "./task-selector.js"

/** Maximum bytes accepted on stdin for `quotapus sync-quota --from-stdin` (256 KiB). */
export const MAX_STDIN_SNAPSHOT_BYTES = 262_144

/** Options for parsing a normalized quota snapshot from stdin JSON. */
export interface ParseStdinSnapshotOptions {
  readonly explicitSubscription?: string
  readonly machineId?: string
  readonly now?: Date
}

/**
 * Parse and strictly allowlist a normalized quota snapshot JSON string from stdin.
 *
 * Accepts the same schema as `PUT /v1/limits/:subscription` plus an optional `subscription`
 * field (required unless `--subscription <id>` is supplied). Rejects unrecognized fields so
 * raw IDE payloads, paths, or transcripts can never enter quotapus state.
 */
export function parseStdinQuotaSnapshot(
  rawText: string,
  options: ParseStdinSnapshotOptions = {},
): ParseResult<QuotaSnapshotInput> {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: "stdin quota snapshot payload is empty" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `stdin quota snapshot is not valid JSON: ${detail}` }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "stdin quota snapshot payload must be a JSON object" }
  }

  const obj = parsed as Record<string, unknown>
  const explicitSub = options.explicitSubscription?.trim().toLowerCase()
  const bodySubRaw = obj.subscription
  let bodySub: string | undefined
  if (bodySubRaw !== undefined) {
    if (typeof bodySubRaw !== "string" || !isValidSubscriptionId(bodySubRaw.trim().toLowerCase())) {
      return {
        ok: false,
        reason: `subscription must be a valid subscription id, got ${JSON.stringify(bodySubRaw)}`,
      }
    }
    bodySub = bodySubRaw.trim().toLowerCase()
  }

  if (explicitSub !== undefined && !isValidSubscriptionId(explicitSub)) {
    return {
      ok: false,
      reason: `invalid --subscription ${JSON.stringify(options.explicitSubscription)}`,
    }
  }
  if (explicitSub !== undefined && bodySub !== undefined && explicitSub !== bodySub) {
    return {
      ok: false,
      reason: `conflicting subscription: --subscription ${JSON.stringify(explicitSub)} does not match payload subscription ${JSON.stringify(bodySub)}`,
    }
  }

  const subscription = explicitSub ?? bodySub
  if (!subscription) {
    return {
      ok: false,
      reason: 'missing subscription: include "subscription" in the stdin JSON or pass --subscription <id>',
    }
  }

  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key === "subscription") continue
    rest[key] = value
  }
  if (rest.sourceMachine === undefined && options.machineId) {
    rest.sourceMachine = options.machineId
  }

  return parseReportedQuotaSnapshot(subscription, rest, options.now ?? new Date())
}

/** Run `quotapus sync-quota --from-stdin` (generic passive snapshot ingestion). */
export async function runStdinQuotaSync(options: {
  readonly machineId: string
  readonly explicitSubscription?: string
  readonly explicitConfigPath?: string
  readonly dryRun: boolean
  readonly wantJson: boolean
}): Promise<number> {
  const stdinResult = await readStdinBounded(MAX_STDIN_SNAPSHOT_BYTES)
  if (!stdinResult.ok) {
    reportRefusal(`ERROR: ${stdinResult.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  const parsed = parseStdinQuotaSnapshot(stdinResult.value, {
    ...(options.explicitSubscription !== undefined
      ? { explicitSubscription: options.explicitSubscription }
      : {}),
    machineId: options.machineId,
  })
  if (!parsed.ok) {
    reportRefusal(`REFUSED: ${parsed.reason}`, "quotapus.command.refused")
    return 1
  }

  const snapshot = parsed.value
  const windowsSummary = snapshot.windows
    .map((w) => `${w.model}:${w.window}=${Math.round(w.shareLeft * 100)}%`)
    .join(", ")

  if (options.dryRun) {
    printResult(
      options.wantJson
        ? JSON.stringify({ dryRun: true, snapshot }, null, 2)
        : `${snapshot.subscription}: dry-run (${windowsSummary})`,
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
    reportRefusal(
      `ERROR: failed to sync ${snapshot.subscription} quota: ${push.reason}`,
      "quotapus.quota.sync_failed",
    )
    return 1
  }

  await syncAdviceToLocalRizzstructions(target.baseUrl, target.apiToken, 3_000)

  if (options.wantJson) {
    printResult(
      JSON.stringify({ ok: true, recordedHistory: push.recordedHistory, snapshot }, null, 2),
    )
  } else {
    printResult(`${snapshot.subscription}: synced (${windowsSummary})`)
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
    // Best-effort fail-open: never disturb quota sync output.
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
