/**
 * Strict allowlist validation for multi-provider quota snapshot payloads
 * (SRQ-QTP-022, PRQ-BRD-003).
 *
 * Refuses any unrecognized top-level or per-window field so prompt text, workspace paths,
 * account identifiers, or secrets can never enter server state or history archives.
 */

import { isValidMachineId } from "./activity-store.js"
import type { ParseResult } from "./task-selector.js"

/** Future clock-skew tolerance for reported readAt timestamps (1 hour). */
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000

/** Allowed lowercase subscription identifier format (safe filename segment). */
const SUBSCRIPTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

/** Allowed lowercase model/window identifier format. */
const WINDOW_TOKEN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Allowed collector source identifier format (e.g. "agy-cli", "codex-app-server"). */
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** ISO-8601 timestamp with explicit timezone offset or trailing Z. */
const ISO_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

/** Exact keys permitted on an incoming PUT /v1/limits/:subscription payload. */
const ALLOWED_SNAPSHOT_KEYS = new Set(["label", "source", "sourceMachine", "readAt", "note", "windows"])

/** Exact keys permitted on each reported window entry. */
const ALLOWED_WINDOW_KEYS = new Set([
  "model",
  "window",
  "shareLeft",
  "resetAt",
  "used",
  "left",
  "total",
  "status",
])

/** Default display labels for well-known subscriptions. */
const KNOWN_SUBSCRIPTION_LABELS: Readonly<Record<string, string>> = {
  minimax: "MiniMax",
  claude: "Claude",
  google: "Google",
  openai: "OpenAI",
}

/** One normalized quota window reported by a collector or polled provider. */
export interface ReportedQuotaWindow {
  readonly model: string
  readonly window: string
  readonly shareLeft: number
  readonly resetAt?: string
  readonly used?: number
  readonly left?: number
  readonly total?: number
  readonly status?: number
}

/** Validated quota snapshot ready to persist for one subscription. */
export interface QuotaSnapshotInput {
  readonly subscription: string
  readonly label: string
  readonly source: string
  readonly sourceMachine?: string
  readonly readAt: string
  readonly note?: string
  readonly windows: readonly ReportedQuotaWindow[]
}

/** Validate a subscription identifier path segment. */
export function isValidSubscriptionId(subscription: string): boolean {
  return SUBSCRIPTION_ID_PATTERN.test(subscription)
}

/** Return the human display label for a subscription id. */
export function defaultSubscriptionLabel(subscription: string): string {
  return KNOWN_SUBSCRIPTION_LABELS[subscription] ?? subscription
}

/** Strictly parse and validate a PUT /v1/limits/:subscription payload. */
export function parseReportedQuotaSnapshot(
  subscription: string,
  raw: unknown,
  now: Date = new Date(),
): ParseResult<QuotaSnapshotInput> {
  if (!isValidSubscriptionId(subscription)) {
    return {
      ok: false,
      reason: `subscription must match ${SUBSCRIPTION_ID_PATTERN.source}, got ${JSON.stringify(subscription)}`,
    }
  }
  if (!isRecord(raw)) {
    return { ok: false, reason: "quota snapshot payload must be a JSON object" }
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SNAPSHOT_KEYS.has(key)) {
      return {
        ok: false,
        reason: `quota snapshot contains disallowed key "${key}"; allowed keys: ${[...ALLOWED_SNAPSHOT_KEYS].join(", ")}`,
      }
    }
  }

  const source = raw.source
  if (typeof source !== "string" || !SOURCE_PATTERN.test(source.trim())) {
    return {
      ok: false,
      reason: `source must match ${SOURCE_PATTERN.source}, got ${JSON.stringify(source)}`,
    }
  }

  let label = defaultSubscriptionLabel(subscription)
  if (raw.label !== undefined) {
    if (
      typeof raw.label !== "string" ||
      raw.label.trim().length === 0 ||
      raw.label.trim().length > 64 ||
      /[\r\n\t]/.test(raw.label)
    ) {
      return {
        ok: false,
        reason: `label must be a single-line string (1..64 chars), got ${JSON.stringify(raw.label)}`,
      }
    }
    label = raw.label.trim()
  }

  let sourceMachine: string | undefined
  if (raw.sourceMachine !== undefined) {
    if (typeof raw.sourceMachine !== "string" || !isValidMachineId(raw.sourceMachine.trim())) {
      return {
        ok: false,
        reason: `sourceMachine must be a valid machine id, got ${JSON.stringify(raw.sourceMachine)}`,
      }
    }
    sourceMachine = raw.sourceMachine.trim()
  }

  let readAt = now.toISOString()
  if (raw.readAt !== undefined) {
    const parsedTime = parseIsoWithTimezone(raw.readAt, "readAt")
    if (!parsedTime.ok) return parsedTime
    if (parsedTime.value.ms > now.getTime() + FUTURE_TOLERANCE_MS) {
      return { ok: false, reason: `readAt is in the future: ${JSON.stringify(raw.readAt)}` }
    }
    readAt = parsedTime.value.iso
  }

  let note: string | undefined
  if (raw.note !== undefined) {
    if (
      typeof raw.note !== "string" ||
      raw.note.trim().length === 0 ||
      raw.note.trim().length > 160 ||
      /[\r\n]/.test(raw.note)
    ) {
      return {
        ok: false,
        reason: `note must be a single-line string (1..160 chars), got ${JSON.stringify(raw.note)}`,
      }
    }
    note = raw.note.trim()
  }

  if (!Array.isArray(raw.windows) || raw.windows.length === 0) {
    return { ok: false, reason: "windows must be a non-empty array of quota windows" }
  }
  const windows: ReportedQuotaWindow[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < raw.windows.length; i += 1) {
    const parsedWindow = parseReportedWindow(raw.windows[i], i)
    if (!parsedWindow.ok) return parsedWindow
    const key = `${parsedWindow.value.model}:${parsedWindow.value.window}`
    if (seenIds.has(key)) {
      return { ok: false, reason: `windows[${i}] duplicates window "${key}"` }
    }
    seenIds.add(key)
    windows.push(parsedWindow.value)
  }

  return {
    ok: true,
    value: {
      subscription,
      label,
      source: source.trim(),
      ...(sourceMachine ? { sourceMachine } : {}),
      readAt,
      ...(note ? { note } : {}),
      windows,
    },
  }
}

function parseReportedWindow(raw: unknown, index: number): ParseResult<ReportedQuotaWindow> {
  if (!isRecord(raw)) {
    return { ok: false, reason: `windows[${index}] must be a JSON object` }
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WINDOW_KEYS.has(key)) {
      return {
        ok: false,
        reason: `windows[${index}] contains disallowed key "${key}"; allowed keys: ${[...ALLOWED_WINDOW_KEYS].join(", ")}`,
      }
    }
  }

  const model = raw.model
  if (typeof model !== "string" || !WINDOW_TOKEN_PATTERN.test(model.trim())) {
    return {
      ok: false,
      reason: `windows[${index}].model must match ${WINDOW_TOKEN_PATTERN.source}, got ${JSON.stringify(model)}`,
    }
  }
  const windowName = raw.window
  if (typeof windowName !== "string" || !WINDOW_TOKEN_PATTERN.test(windowName.trim())) {
    return {
      ok: false,
      reason: `windows[${index}].window must match ${WINDOW_TOKEN_PATTERN.source}, got ${JSON.stringify(windowName)}`,
    }
  }
  const shareLeft = raw.shareLeft
  if (typeof shareLeft !== "number" || !Number.isFinite(shareLeft) || shareLeft < 0 || shareLeft > 1) {
    return {
      ok: false,
      reason: `windows[${index}].shareLeft must be a finite number in [0, 1], got ${JSON.stringify(shareLeft)}`,
    }
  }

  let resetAt: string | undefined
  if (raw.resetAt !== undefined) {
    const parsedReset = parseIsoWithTimezone(raw.resetAt, `windows[${index}].resetAt`)
    if (!parsedReset.ok) return parsedReset
    resetAt = parsedReset.value.iso
  } else if (shareLeft < 1) {
    return { ok: false, reason: `windows[${index}].resetAt is required whenever shareLeft < 1` }
  }

  const used = optionalNonNegativeNumber(raw.used, `windows[${index}].used`)
  if (!used.ok) return used
  const left = optionalNonNegativeNumber(raw.left, `windows[${index}].left`)
  if (!left.ok) return left
  const total = optionalNonNegativeNumber(raw.total, `windows[${index}].total`)
  if (!total.ok) return total
  const status = optionalFiniteNumber(raw.status, `windows[${index}].status`)
  if (!status.ok) return status

  return {
    ok: true,
    value: {
      model: model.trim(),
      window: windowName.trim(),
      shareLeft,
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(used.value !== undefined ? { used: used.value } : {}),
      ...(left.value !== undefined ? { left: left.value } : {}),
      ...(total.value !== undefined ? { total: total.value } : {}),
      ...(status.value !== undefined ? { status: status.value } : {}),
    },
  }
}

function parseIsoWithTimezone(
  value: unknown,
  field: string,
): ParseResult<{ readonly iso: string; readonly ms: number }> {
  if (typeof value !== "string" || !ISO_WITH_TZ_PATTERN.test(value.trim())) {
    return {
      ok: false,
      reason: `${field} must be an ISO-8601 timestamp with timezone, got ${JSON.stringify(value)}`,
    }
  }
  const ms = Date.parse(value.trim())
  if (Number.isNaN(ms)) {
    return { ok: false, reason: `${field} is not a valid date: ${JSON.stringify(value)}` }
  }
  return { ok: true, value: { iso: new Date(ms).toISOString(), ms } }
}

function optionalNonNegativeNumber(value: unknown, field: string): ParseResult<number | undefined> {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return {
      ok: false,
      reason: `${field} must be a non-negative finite number, got ${JSON.stringify(value)}`,
    }
  }
  return { ok: true, value }
}

function optionalFiniteNumber(value: unknown, field: string): ParseResult<number | undefined> {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, reason: `${field} must be a finite number, got ${JSON.stringify(value)}` }
  }
  return { ok: true, value }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
