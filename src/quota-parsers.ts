/**
 * Pure parsers for local provider quota formats (SRQ-QTP-023).
 *
 * Normalizes outputs from:
 * - Google Antigravity CLI (`agy usage --json`) -> subscription "google"
 * - OpenAI Codex CLI (`codex app-server` `account/rateLimits/read`) -> subscription "openai"
 * - Claude Code statusLine stdin JSON (`rate_limits.{five_hour,seven_day}`) -> subscription "claude"
 *
 * Strips workspace paths, account identifiers, upsell copy, and prompt fields so only
 * normalized quota shares and reset timestamps leave the workstation (PRQ-BRD-003).
 */

import type { QuotaSnapshotInput, ReportedQuotaWindow } from "./quota-store.js"
import type { ParseResult } from "./task-selector.js"

/** Epoch-zero placeholder emitted by some CLIs for an unstarted rolling window. */
const EPOCH_ZERO_MS = 0

/** Result of parsing a Claude Code statusLine stdin payload. */
export type ClaudeStatusLineParseResult =
  | { readonly ok: true; readonly empty: true; readonly reason: string }
  | { readonly ok: true; readonly empty: false; readonly snapshot: QuotaSnapshotInput }
  | { readonly ok: false; readonly reason: string }

/** Parse `agy usage --json` stdout into a normalized Google quota snapshot. */
export function parseAgyUsageOutput(
  rawText: string,
  readAt: string,
  sourceMachine?: string,
): ParseResult<QuotaSnapshotInput> {
  const parsed = parseJsonText(rawText, "agy usage --json")
  if (!parsed.ok) return parsed
  const root = parsed.value
  if (!isRecord(root)) {
    return { ok: false, reason: "agy usage --json output must be a JSON object" }
  }
  if (typeof root.status === "string" && root.status.toUpperCase() !== "SUCCESS") {
    return { ok: false, reason: `agy usage reported status "${root.status}"` }
  }

  const commandData = isRecord(root.command) && isRecord(root.command.data) ? root.command.data : root
  const groups = commandData.groups
  if (!Array.isArray(groups) || groups.length === 0) {
    return { ok: false, reason: "agy usage output contains no quota groups" }
  }

  const windows: ReportedQuotaWindow[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue
    const groupSlug = slugOf(typeof group.name === "string" ? group.name : "general")
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue
      const fraction = finiteNumber(bucket.remaining_fraction)
      if (fraction === undefined || fraction < 0 || fraction > 1) {
        return {
          ok: false,
          reason: `agy bucket has invalid remaining_fraction: ${JSON.stringify(bucket.remaining_fraction)}`,
        }
      }
      const windowName = normalizeWindowName(bucket.window)
      if (!windowName) {
        return {
          ok: false,
          reason: `agy bucket has invalid window: ${JSON.stringify(bucket.window)}`,
        }
      }
      const model = modelFromAgyBucket(bucket.id, groupSlug)
      const resetAt = parseOptionalResetTimestamp(bucket.reset_time)
      if (!resetAt.ok) return resetAt
      const shareLeft = roundShare(fraction)
      if (resetAt.value === undefined && shareLeft < 1) {
        return {
          ok: false,
          reason: `agy bucket "${model}:${windowName}" has shareLeft=${shareLeft} without reset_time`,
        }
      }
      const key = `${model}:${windowName}`
      if (seen.has(key)) continue
      seen.add(key)
      windows.push({
        model,
        window: windowName,
        shareLeft,
        ...(resetAt.value !== undefined ? { resetAt: resetAt.value } : {}),
      })
    }
  }

  if (windows.length === 0) {
    return { ok: false, reason: "agy usage output contained no quota buckets" }
  }
  return {
    ok: true,
    value: {
      subscription: "google",
      label: "Google",
      source: "agy-cli",
      ...(sourceMachine ? { sourceMachine } : {}),
      readAt,
      windows,
    },
  }
}

/** Parse Codex `account/rateLimits/read` JSON-RPC `result` into a normalized OpenAI snapshot. */
export function parseCodexRateLimitsResult(
  result: unknown,
  readAt: string,
  sourceMachine?: string,
): ParseResult<QuotaSnapshotInput> {
  if (!isRecord(result)) {
    return { ok: false, reason: "codex account/rateLimits/read result must be a JSON object" }
  }

  const pools: Record<string, unknown>[] = []
  if (isRecord(result.rateLimitsByLimitId) && Object.keys(result.rateLimitsByLimitId).length > 0) {
    for (const key of Object.keys(result.rateLimitsByLimitId).sort()) {
      const entry = result.rateLimitsByLimitId[key]
      if (isRecord(entry)) pools.push({ limitId: key, ...entry })
    }
  } else if (isRecord(result.rateLimits)) {
    pools.push(result.rateLimits)
  }

  if (pools.length === 0) {
    return { ok: false, reason: "codex account/rateLimits/read result contained no rateLimits pools" }
  }

  const windows: ReportedQuotaWindow[] = []
  const seen = new Set<string>()
  let note: string | undefined
  for (const pool of pools) {
    const model = slugOf(typeof pool.limitId === "string" ? pool.limitId : "codex")
    if (!note && typeof pool.rateLimitReachedType === "string" && pool.rateLimitReachedType.trim().length > 0) {
      note = pool.rateLimitReachedType.trim()
    }
    for (const slot of ["primary", "secondary"] as const) {
      const rawWindow = pool[slot]
      if (rawWindow === null || rawWindow === undefined) continue
      if (!isRecord(rawWindow)) {
        return { ok: false, reason: `codex pool "${model}".${slot} must be an object` }
      }
      const usedPercent = finiteNumber(rawWindow.usedPercent)
      if (usedPercent === undefined || usedPercent < 0) {
        return {
          ok: false,
          reason: `codex pool "${model}".${slot} has invalid usedPercent: ${JSON.stringify(rawWindow.usedPercent)}`,
        }
      }
      const durationMins = finiteNumber(rawWindow.windowDurationMins)
      const windowName =
        durationMins !== undefined && durationMins > 0
          ? windowNameFromMinutes(durationMins)
          : slot === "primary"
            ? "5h"
            : "week"
      const resetAt = parseOptionalResetTimestamp(rawWindow.resetsAt)
      if (!resetAt.ok) return resetAt
      const shareLeft = roundShare(clampShare(1 - usedPercent / 100))
      if (resetAt.value === undefined && shareLeft < 1) {
        return {
          ok: false,
          reason: `codex window "${model}:${windowName}" has shareLeft=${shareLeft} without resetsAt`,
        }
      }
      const key = `${model}:${windowName}`
      if (seen.has(key)) continue
      seen.add(key)
      windows.push({
        model,
        window: windowName,
        shareLeft,
        ...(resetAt.value !== undefined ? { resetAt: resetAt.value } : {}),
      })
    }
  }

  if (windows.length === 0) {
    return { ok: false, reason: "codex account/rateLimits/read contained no primary or secondary windows" }
  }

  return {
    ok: true,
    value: {
      subscription: "openai",
      label: "OpenAI",
      source: "codex-app-server",
      ...(sourceMachine ? { sourceMachine } : {}),
      readAt,
      ...(note ? { note } : {}),
      windows,
    },
  }
}

/**
 * Parse Claude Code `statusLine` stdin JSON (`rate_limits.{five_hour,seven_day}`).
 *
 * Strictly extracts only numeric percentages and reset timestamps (dropping cwd, workspace,
 * transcript_path, and any other metadata). Returns `{ ok: true, empty: true }` when
 * `rate_limits` is absent (normal before a session's first API turn or with raw API keys).
 */
export function parseClaudeStatusLineInput(
  rawText: string,
  readAt: string,
  sourceMachine?: string,
): ClaudeStatusLineParseResult {
  const parsed = parseJsonText(rawText, "Claude statusLine stdin")
  if (!parsed.ok) return parsed
  if (!isRecord(parsed.value)) {
    return { ok: false, reason: "Claude statusLine stdin payload must be a JSON object" }
  }

  const rateLimits = parsed.value.rate_limits
  if (rateLimits === undefined || rateLimits === null) {
    return { ok: true, empty: true, reason: "no rate_limits present in Claude statusLine payload" }
  }
  if (!isRecord(rateLimits)) {
    return { ok: false, reason: "Claude statusLine rate_limits must be an object" }
  }

  const windows: ReportedQuotaWindow[] = []
  const pairs: readonly [string, string][] = [
    ["five_hour", "5h"],
    ["seven_day", "week"],
  ]
  for (const [field, windowName] of pairs) {
    const bucket = rateLimits[field]
    if (bucket === undefined || bucket === null) continue
    if (!isRecord(bucket)) {
      return { ok: false, reason: `Claude statusLine rate_limits.${field} must be an object` }
    }
    const usedPct = finiteNumber(bucket.used_percentage)
    if (usedPct === undefined || usedPct < 0) {
      return {
        ok: false,
        reason: `Claude statusLine rate_limits.${field}.used_percentage is invalid: ${JSON.stringify(bucket.used_percentage)}`,
      }
    }
    const resetAt = parseOptionalResetTimestamp(bucket.resets_at)
    if (!resetAt.ok) return resetAt
    const shareLeft = roundShare(clampShare(1 - usedPct / 100))
    if (resetAt.value === undefined && shareLeft < 1) {
      return {
        ok: false,
        reason: `Claude statusLine rate_limits.${field} has shareLeft=${shareLeft} without resets_at`,
      }
    }
    windows.push({
      model: "general",
      window: windowName,
      shareLeft,
      ...(resetAt.value !== undefined ? { resetAt: resetAt.value } : {}),
    })
  }

  if (windows.length === 0) {
    return { ok: true, empty: true, reason: "Claude statusLine rate_limits contained no populated windows" }
  }

  return {
    ok: true,
    empty: false,
    snapshot: {
      subscription: "claude",
      label: "Claude",
      source: "claude-statusline",
      ...(sourceMachine ? { sourceMachine } : {}),
      readAt,
      windows,
    },
  }
}

/** Format a concise single-line status string for Claude Code's TUI status bar. */
export function formatClaudeStatusLine(windows: readonly ReportedQuotaWindow[]): string {
  if (windows.length === 0) return ""
  const parts = windows.map((window) => `${window.window}: ${Math.round(window.shareLeft * 100)}% left`)
  return `Claude ${parts.join(" | ")}`
}

function modelFromAgyBucket(rawId: unknown, fallbackGroup: string): string {
  if (typeof rawId === "string" && rawId.trim().length > 0) {
    const stripped = rawId
      .trim()
      .toLowerCase()
      .replace(/-(weekly|week|5h)$/, "")
    if (stripped.length > 0) return slugOf(stripped)
  }
  return fallbackGroup
}

function normalizeWindowName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === "weekly" || lower === "7d" || lower === "week") return "week"
  if (lower === "5h" || lower === "five_hour") return "5h"
  return slugOf(lower)
}

function windowNameFromMinutes(minutes: number): string {
  if (minutes === 300) return "5h"
  if (minutes === 10080) return "week"
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${Math.round(minutes)}m`
}

function parseOptionalResetTimestamp(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= EPOCH_ZERO_MS) return { ok: true, value: undefined }
    const ms = raw < 1e12 ? raw * 1000 : raw
    const date = new Date(ms)
    if (Number.isNaN(date.getTime())) {
      return { ok: false, reason: `invalid reset epoch timestamp: ${raw}` }
    }
    return { ok: true, value: date.toISOString() }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return { ok: true, value: undefined }
    const ms = Date.parse(trimmed)
    if (Number.isNaN(ms)) {
      return { ok: false, reason: `invalid reset timestamp: ${JSON.stringify(raw)}` }
    }
    if (ms <= EPOCH_ZERO_MS) return { ok: true, value: undefined }
    return { ok: true, value: new Date(ms).toISOString() }
  }
  return { ok: false, reason: `unsupported reset timestamp type: ${JSON.stringify(raw)}` }
}

function parseJsonText(text: string, label: string): ParseResult<unknown> {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { ok: false, reason: `${label} produced empty output` }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `${label} is not valid JSON: ${detail}` }
  }
}

function slugOf(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "general"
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
