/**
 * Strict allowlist parsers and types for session token usage and completed task observations
 * (SRQ-QTP-034).
 */

import { isValidSubscriptionId } from "./quota-parse.js"
import type { ParseResult } from "./task-selector.js"

const IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/

const ALLOWED_SESSION_USAGE_KEYS = new Set([
  "sessionId",
  "provider",
  "model",
  "calls",
  "tokensIn",
  "tokensOut",
  "cacheReadTokens",
  "cacheWriteTokens",
  "firstCallAt",
  "lastCallAt",
  "updatedAt",
])

const ALLOWED_OBSERVATION_KEYS = new Set([
  "taskClass",
  "project",
  "sessionId",
  "subscription",
  "pool",
  "model",
  "tokens",
  "measuredWeeklyShare",
  "startedAt",
  "finishedAt",
])

const ALLOWED_TOKEN_KEYS = new Set([
  "tokensIn",
  "tokensOut",
  "cacheReadTokens",
  "cacheWriteTokens",
])

/** Numeric token breakdown for one session or completed task. */
export interface TokenCountSample {
  readonly tokensIn: number
  readonly tokensOut: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Anonymized lifetime session token usage reported via `POST /v1/usage/sessions`. */
export interface SessionUsageRecord extends TokenCountSample {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly calls: number
  readonly firstCallAt: string
  readonly lastCallAt: string
  readonly updatedAt: string
}

/** Strictly allowlisted input for `POST /v1/estimates/observations`. */
export interface TaskObservationInput {
  readonly taskClass: string
  readonly project?: string
  readonly sessionId?: string
  readonly subscription?: string
  readonly pool?: string
  readonly model?: string
  readonly tokens?: TokenCountSample
  readonly measuredWeeklyShare?: number
  readonly startedAt?: string
  readonly finishedAt?: string
}

/** Persisted task observation stored in `<stateDir>/task-observations/<YYYY-MM>.jsonl`. */
export interface StoredTaskObservation extends TaskObservationInput {
  readonly recordedAt: string
  readonly joinedFromSession?: boolean
}

/** Validate and normalize a `POST /v1/usage/sessions` payload with strict allowlisting. */
export function parseSessionUsageInput(raw: unknown, nowIso: string): ParseResult<SessionUsageRecord> {
  if (!isRecord(raw)) return { ok: false, reason: "session usage body must be a JSON object" }
  const unknownKey = findUnknownKey(raw, ALLOWED_SESSION_USAGE_KEYS)
  if (unknownKey) {
    return {
      ok: false,
      reason: `unrecognized field "${unknownKey}" in session usage payload (strict allowlist)`,
    }
  }
  const sessionId = parseIdentifier(raw["sessionId"], "sessionId")
  if (!sessionId.ok) return sessionId
  const provider = parseIdentifier(raw["provider"], "provider")
  if (!provider.ok) return provider
  const model = parseIdentifier(raw["model"], "model")
  if (!model.ok) return model
  const calls = parseNonNegativeInt(raw["calls"], "calls")
  if (!calls.ok) return calls
  const tokensIn = parseNonNegativeNumber(raw["tokensIn"], "tokensIn")
  if (!tokensIn.ok) return tokensIn
  const tokensOut = parseNonNegativeNumber(raw["tokensOut"], "tokensOut")
  if (!tokensOut.ok) return tokensOut
  const cacheReadTokens = parseNonNegativeNumber(raw["cacheReadTokens"] ?? 0, "cacheReadTokens")
  if (!cacheReadTokens.ok) return cacheReadTokens
  const cacheWriteTokens = parseNonNegativeNumber(raw["cacheWriteTokens"] ?? 0, "cacheWriteTokens")
  if (!cacheWriteTokens.ok) return cacheWriteTokens
  const firstCallAt = parseIsoTimestamp(raw["firstCallAt"] ?? nowIso, "firstCallAt")
  if (!firstCallAt.ok) return firstCallAt
  const lastCallAt = parseIsoTimestamp(raw["lastCallAt"] ?? nowIso, "lastCallAt")
  if (!lastCallAt.ok) return lastCallAt
  const updatedAt = parseIsoTimestamp(raw["updatedAt"] ?? nowIso, "updatedAt")
  if (!updatedAt.ok) return updatedAt

  return {
    ok: true,
    value: {
      sessionId: sessionId.value,
      provider: provider.value.toLowerCase(),
      model: model.value,
      calls: calls.value,
      tokensIn: tokensIn.value,
      tokensOut: tokensOut.value,
      cacheReadTokens: cacheReadTokens.value,
      cacheWriteTokens: cacheWriteTokens.value,
      firstCallAt: firstCallAt.value,
      lastCallAt: lastCallAt.value,
      updatedAt: updatedAt.value,
    },
  }
}

/** Validate and normalize a `POST /v1/estimates/observations` payload with strict allowlisting. */
export function parseTaskObservationInput(raw: unknown): ParseResult<TaskObservationInput> {
  if (!isRecord(raw)) return { ok: false, reason: "task observation body must be a JSON object" }
  const unknownKey = findUnknownKey(raw, ALLOWED_OBSERVATION_KEYS)
  if (unknownKey) {
    return {
      ok: false,
      reason: `unrecognized field "${unknownKey}" in task observation payload (strict allowlist)`,
    }
  }
  const taskClass = parseIdentifier(raw["taskClass"], "taskClass")
  if (!taskClass.ok) return taskClass

  let project: string | undefined
  if (raw["project"] !== undefined) {
    const parsed = parseIdentifier(raw["project"], "project")
    if (!parsed.ok) return parsed
    project = parsed.value
  }
  let sessionId: string | undefined
  if (raw["sessionId"] !== undefined) {
    const parsed = parseIdentifier(raw["sessionId"], "sessionId")
    if (!parsed.ok) return parsed
    sessionId = parsed.value
  }
  let subscription: string | undefined
  if (raw["subscription"] !== undefined) {
    if (typeof raw["subscription"] !== "string" || !isValidSubscriptionId(raw["subscription"])) {
      return {
        ok: false,
        reason: `subscription must be a valid lowercase identifier, got ${JSON.stringify(raw["subscription"])}`,
      }
    }
    subscription = raw["subscription"]
  }
  let pool: string | undefined
  if (raw["pool"] !== undefined) {
    const parsed = parseIdentifier(raw["pool"], "pool")
    if (!parsed.ok) return parsed
    pool = parsed.value.toLowerCase()
  }
  let model: string | undefined
  if (raw["model"] !== undefined) {
    const parsed = parseIdentifier(raw["model"], "model")
    if (!parsed.ok) return parsed
    model = parsed.value
  }
  let tokens: TokenCountSample | undefined
  if (raw["tokens"] !== undefined) {
    const parsed = parseTokenSample(raw["tokens"])
    if (!parsed.ok) return parsed
    tokens = parsed.value
  }
  let measuredWeeklyShare: number | undefined
  if (raw["measuredWeeklyShare"] !== undefined) {
    const share = raw["measuredWeeklyShare"]
    if (typeof share !== "number" || !Number.isFinite(share) || share <= 0 || share > 1) {
      return {
        ok: false,
        reason: `measuredWeeklyShare must be a finite number in (0, 1], got ${JSON.stringify(share)}`,
      }
    }
    measuredWeeklyShare = share
  }
  let startedAt: string | undefined
  if (raw["startedAt"] !== undefined) {
    const parsed = parseIsoTimestamp(raw["startedAt"], "startedAt")
    if (!parsed.ok) return parsed
    startedAt = parsed.value
  }
  let finishedAt: string | undefined
  if (raw["finishedAt"] !== undefined) {
    const parsed = parseIsoTimestamp(raw["finishedAt"], "finishedAt")
    if (!parsed.ok) return parsed
    finishedAt = parsed.value
  }
  if (tokens === undefined && measuredWeeklyShare === undefined && sessionId === undefined) {
    return {
      ok: false,
      reason: "task observation must supply at least one of tokens, measuredWeeklyShare, or sessionId",
    }
  }

  return {
    ok: true,
    value: {
      taskClass: taskClass.value.toLowerCase(),
      ...(project ? { project } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(subscription ? { subscription } : {}),
      ...(pool ? { pool } : {}),
      ...(model ? { model } : {}),
      ...(tokens ? { tokens } : {}),
      ...(measuredWeeklyShare !== undefined ? { measuredWeeklyShare } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(finishedAt ? { finishedAt } : {}),
    },
  }
}

function parseTokenSample(raw: unknown): ParseResult<TokenCountSample> {
  if (!isRecord(raw)) return { ok: false, reason: "tokens must be a JSON object" }
  const unknownKey = findUnknownKey(raw, ALLOWED_TOKEN_KEYS)
  if (unknownKey) {
    return { ok: false, reason: `unrecognized field "tokens.${unknownKey}" (strict allowlist)` }
  }
  const tokensIn = parseNonNegativeNumber(raw["tokensIn"], "tokens.tokensIn")
  if (!tokensIn.ok) return tokensIn
  const tokensOut = parseNonNegativeNumber(raw["tokensOut"], "tokens.tokensOut")
  if (!tokensOut.ok) return tokensOut
  const cacheReadTokens = parseNonNegativeNumber(raw["cacheReadTokens"] ?? 0, "tokens.cacheReadTokens")
  if (!cacheReadTokens.ok) return cacheReadTokens
  const cacheWriteTokens = parseNonNegativeNumber(raw["cacheWriteTokens"] ?? 0, "tokens.cacheWriteTokens")
  if (!cacheWriteTokens.ok) return cacheWriteTokens
  return {
    ok: true,
    value: {
      tokensIn: tokensIn.value,
      tokensOut: tokensOut.value,
      cacheReadTokens: cacheReadTokens.value,
      cacheWriteTokens: cacheWriteTokens.value,
    },
  }
}

function parseIdentifier(raw: unknown, field: string): ParseResult<string> {
  if (typeof raw !== "string" || !IDENTIFIER_RE.test(raw.trim())) {
    return {
      ok: false,
      reason: `${field} must be a non-empty identifier (max 128 chars, no whitespace), got ${JSON.stringify(raw)}`,
    }
  }
  return { ok: true, value: raw.trim() }
}

function parseNonNegativeNumber(raw: unknown, field: string): ParseResult<number> {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return { ok: false, reason: `${field} must be a finite number >= 0, got ${JSON.stringify(raw)}` }
  }
  return { ok: true, value: raw }
}

function parseNonNegativeInt(raw: unknown, field: string): ParseResult<number> {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, reason: `${field} must be a non-negative integer, got ${JSON.stringify(raw)}` }
  }
  return { ok: true, value: raw }
}

function parseIsoTimestamp(raw: unknown, field: string): ParseResult<string> {
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    return { ok: false, reason: `${field} must be a valid ISO-8601 timestamp, got ${JSON.stringify(raw)}` }
  }
  return { ok: true, value: new Date(raw).toISOString() }
}

function findUnknownKey(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return key
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
