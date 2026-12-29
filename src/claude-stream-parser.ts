/**
 * Streaming and pure NDJSON parser for headless Claude Code `--output-format stream-json`
 * output (`quotapus sync-quota --from-claude-stream-json`, SRQ-QTP-032).
 *
 * Streams stdin line-by-line within a bounded multi-megabyte byte budget, discarding every
 * non-`rate_limit_event` line immediately without buffering transcripts. Merges the latest
 * reported share-left and reset timestamp per quota window (`five_hour` -> `5h`,
 * `seven_day` -> `week`) with zero prompt, response, tool-call, or file-path retention.
 */

import { StringDecoder } from "node:string_decoder"
import type { QuotaSnapshotInput, ReportedQuotaWindow } from "./quota-store.js"
import type { ParseResult } from "./task-selector.js"

/** Epoch-zero placeholder emitted by CLIs for an unstarted rolling window. */
const EPOCH_ZERO_MS = 0

/** Mapping from Claude stream-json `rateLimitType` values to normalized quotapus window names. */
const CLAUDE_RATE_LIMIT_WINDOWS: Readonly<Record<string, "5h" | "week">> = {
  five_hour: "5h",
  seven_day: "week",
}

interface MergedWindowState {
  readonly window: ReportedQuotaWindow
  readonly rejected: boolean
}

/** Incremental accumulator processing one NDJSON line at a time without retaining transcripts. */
export interface ClaudeStreamJsonAccumulator {
  readonly feedLine: (rawLine: string) => void
  readonly finish: () => ParseResult<QuotaSnapshotInput>
}

/** Create a line-by-line accumulator for Claude stream-json `rate_limit_event` lines. */
export function createClaudeStreamJsonAccumulator(
  readAt: string,
  sourceMachine?: string,
): ClaudeStreamJsonAccumulator {
  const latestByWindow = new Map<"5h" | "week", MergedWindowState>()
  let sawAnyNonEmptyLine = false
  let sawRateLimitEvent = false
  let lastEventError: string | undefined

  return {
    feedLine(rawLine: string): void {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0) return
      sawAnyNonEmptyLine = true
      if (!trimmed.startsWith("{")) return
      // Fast pre-filter: immediately discard non-rate_limit_event transcript lines without parsing them.
      if (!trimmed.includes("rate_limit_event")) return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed) as unknown
      } catch {
        return
      }
      if (!isRecord(parsed) || parsed.type !== "rate_limit_event") return
      sawRateLimitEvent = true

      const extracted = extractRateLimitWindow(parsed)
      if (!extracted.ok) {
        lastEventError = extracted.reason
        return
      }
      if (extracted.value === undefined) return
      latestByWindow.set(extracted.value.windowName, {
        window: extracted.value.window,
        rejected: extracted.value.rejected,
      })
    },

    finish(): ParseResult<QuotaSnapshotInput> {
      if (!sawAnyNonEmptyLine) {
        return { ok: false, reason: "Claude stream-json input is empty; no rate_limit_event lines found" }
      }
      if (latestByWindow.size === 0) {
        if (sawRateLimitEvent && lastEventError !== undefined) {
          return {
            ok: false,
            reason: `Claude stream-json contained no valid five_hour or seven_day rate_limit_event (${lastEventError})`,
          }
        }
        return {
          ok: false,
          reason: "Claude stream-json input contained no valid five_hour or seven_day rate_limit_event lines",
        }
      }

      const orderedNames: readonly ("5h" | "week")[] = ["5h", "week"]
      const windows: ReportedQuotaWindow[] = []
      let anyRejected = false
      for (const name of orderedNames) {
        const entry = latestByWindow.get(name)
        if (!entry) continue
        windows.push(entry.window)
        if (entry.rejected) anyRejected = true
      }

      return {
        ok: true,
        value: {
          subscription: "claude",
          label: "Claude",
          source: "claude-stream-json",
          ...(sourceMachine ? { sourceMachine } : {}),
          readAt,
          ...(anyRejected ? { note: "rate_limit_reached" } : {}),
          windows,
        },
      }
    },
  }
}

/**
 * Stream NDJSON from an async iterable (such as `process.stdin`) line-by-line within
 * `maxBytes`, discarding non-`rate_limit_event` lines immediately without buffering transcripts.
 */
export async function streamClaudeStreamJson(
  stream: AsyncIterable<Buffer | string>,
  options: { readonly maxBytes: number; readonly readAt: string; readonly sourceMachine?: string },
): Promise<ParseResult<QuotaSnapshotInput>> {
  const accumulator = createClaudeStreamJsonAccumulator(options.readAt, options.sourceMachine)
  const decoder = new StringDecoder("utf8")
  let totalBytes = 0
  let pending = ""

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")
    totalBytes += buf.length
    if (totalBytes > options.maxBytes) {
      return {
        ok: false,
        reason: `stdin stream exceeds maximum size of ${options.maxBytes} bytes`,
      }
    }
    pending += decoder.write(buf)
    let newlineIndex = pending.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = pending.slice(0, newlineIndex)
      pending = pending.slice(newlineIndex + 1)
      accumulator.feedLine(line)
      newlineIndex = pending.indexOf("\n")
    }
  }
  pending += decoder.end()
  if (pending.length > 0) {
    accumulator.feedLine(pending)
  }
  return accumulator.finish()
}

/**
 * Parse NDJSON text from `claude -p --output-format stream-json` into a normalized Claude
 * quota snapshot (SRQ-QTP-032).
 */
export function parseClaudeStreamJsonInput(
  rawText: string,
  readAt: string,
  sourceMachine?: string,
): ParseResult<QuotaSnapshotInput> {
  const accumulator = createClaudeStreamJsonAccumulator(readAt, sourceMachine)
  for (const rawLine of rawText.split(/\r?\n/)) {
    accumulator.feedLine(rawLine)
  }
  return accumulator.finish()
}

function extractRateLimitWindow(
  event: Record<string, unknown>,
): ParseResult<
  | {
      readonly windowName: "5h" | "week"
      readonly window: ReportedQuotaWindow
      readonly rejected: boolean
    }
  | undefined
> {
  const info = isRecord(event.rate_limit_info)
    ? event.rate_limit_info
    : isRecord(event.rateLimitInfo)
      ? event.rateLimitInfo
      : undefined
  if (!info) {
    return { ok: false, reason: "rate_limit_event is missing rate_limit_info object" }
  }

  const rawType =
    typeof info.rateLimitType === "string"
      ? info.rateLimitType.trim().toLowerCase()
      : typeof info.rate_limit_type === "string"
        ? info.rate_limit_type.trim().toLowerCase()
        : undefined
  if (!rawType) {
    return { ok: false, reason: "rate_limit_event is missing rateLimitType" }
  }
  const windowName = CLAUDE_RATE_LIMIT_WINDOWS[rawType]
  if (!windowName) {
    return { ok: true, value: undefined }
  }

  const status = typeof info.status === "string" ? info.status.trim().toLowerCase() : undefined
  const rejected = status === "rejected"

  const shareLeft = extractShareLeft(info, rejected)
  if (shareLeft === undefined) {
    return {
      ok: false,
      reason: `rate_limit_event for ${rawType} is missing valid utilization or shareLeft`,
    }
  }

  const resetRaw = info.resetsAt !== undefined ? info.resetsAt : info.resets_at
  const resetAt = parseOptionalResetTimestamp(resetRaw)
  if (!resetAt.ok) return resetAt
  if (resetAt.value === undefined && shareLeft < 1) {
    return {
      ok: false,
      reason: `rate_limit_event for ${rawType} has shareLeft=${shareLeft} without resetsAt`,
    }
  }

  return {
    ok: true,
    value: {
      windowName,
      rejected,
      window: {
        model: "general",
        window: windowName,
        shareLeft,
        ...(resetAt.value !== undefined ? { resetAt: resetAt.value } : {}),
      },
    },
  }
}

function extractShareLeft(info: Record<string, unknown>, rejected: boolean): number | undefined {
  const utilization = finiteNumber(info.utilization)
  if (utilization !== undefined) {
    if (utilization < 0) return undefined
    return roundShare(clampShare(1 - utilization))
  }
  const usedPct = finiteNumber(info.used_percentage) ?? finiteNumber(info.usedPercentage)
  if (usedPct !== undefined) {
    if (usedPct < 0) return undefined
    return roundShare(clampShare(1 - usedPct / 100))
  }
  const directShare = finiteNumber(info.shareLeft) ?? finiteNumber(info.remaining_fraction)
  if (directShare !== undefined) {
    if (directShare < 0 || directShare > 1) return undefined
    return roundShare(directShare)
  }
  if (rejected) return 0
  return undefined
}

function parseOptionalResetTimestamp(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= EPOCH_ZERO_MS) return { ok: true, value: undefined }
    const ms = raw < 1e12 ? raw * 1000 : raw
    const date = new Date(ms)
    if (Number.isNaN(date.getTime())) {
      return { ok: false, reason: "invalid reset epoch timestamp" }
    }
    return { ok: true, value: date.toISOString() }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return { ok: true, value: undefined }
    const ms = Date.parse(trimmed)
    if (Number.isNaN(ms)) {
      return { ok: false, reason: "invalid ISO reset timestamp" }
    }
    if (ms <= EPOCH_ZERO_MS) return { ok: true, value: undefined }
    return { ok: true, value: new Date(ms).toISOString() }
  }
  return { ok: false, reason: "unsupported reset timestamp type" }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function clampShare(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function roundShare(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
