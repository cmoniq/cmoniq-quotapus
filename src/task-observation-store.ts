/**
 * Persistent anonymized session token totals and completed task observations (SRQ-QTP-034).
 *
 * Joins optional `sessionId` token totals reported by `squirrelevant` onto task completion
 * observations and persists atomic mode `0600` files under `stateDir` with bounded retention.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs"
import { join } from "node:path"
import { writeJsonConfigAtomic } from "@cmoniq/cmoniq-config"
import { isValidSubscriptionId } from "./quota-parse.js"
import type {
  SessionUsageRecord,
  StoredTaskObservation,
  TaskObservationInput,
} from "./task-observation-parse.js"

export {
  parseSessionUsageInput,
  parseTaskObservationInput,
} from "./task-observation-parse.js"
export type {
  SessionUsageRecord,
  StoredTaskObservation,
  TaskObservationInput,
  TokenCountSample,
} from "./task-observation-parse.js"

/** Subdirectory under `stateDir` storing monthly JSONL task cost observations. */
export const TASK_OBSERVATIONS_SUBDIR = "task-observations"

/** File under `stateDir` holding bounded latest per-session token totals from gateways. */
export const SESSION_USAGE_FILENAME = "session-usage.json"

/** Default rolling retention window in days for monthly task observation archives. */
export const DEFAULT_OBSERVATION_RETENTION_DAYS = 90

/** Maximum distinct session usage records retained in `session-usage.json`. */
export const MAX_SESSION_USAGE_ENTRIES = 512

/** Maximum JSON request body size accepted by observation/usage routes (32 KiB). */
export const MAX_OBSERVATION_BODY_BYTES = 32_768

const MONTH_FILE_RE = /^([0-9]{4})-([0-9]{2})\.jsonl$/

interface PersistedSessionUsageFile {
  readonly schemaVersion: 1
  readonly sessions: Record<string, SessionUsageRecord>
}

/** Directory holding monthly JSONL task observation files. */
export function taskObservationsDir(stateDir: string): string {
  return join(stateDir, TASK_OBSERVATIONS_SUBDIR)
}

/** File path holding latest bounded session token usage records. */
export function sessionUsageFilePath(stateDir: string): string {
  return join(stateDir, SESSION_USAGE_FILENAME)
}

/** Persist latest anonymized session token usage atomically with mode `0600` and bounded entries. */
export function recordSessionUsage(
  stateDir: string,
  record: SessionUsageRecord,
): SessionUsageRecord {
  mkdirSync(stateDir, { recursive: true })
  const filePath = sessionUsageFilePath(stateDir)
  const existing = readSessionUsageMap(stateDir)
  existing[record.sessionId] = record

  const entries = Object.values(existing).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const bounded: Record<string, SessionUsageRecord> = {}
  for (const item of entries.slice(0, MAX_SESSION_USAGE_ENTRIES)) {
    bounded[item.sessionId] = item
  }

  const filePayload: PersistedSessionUsageFile = { schemaVersion: 1, sessions: bounded }
  writeJsonConfigAtomic(filePath, filePayload)
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Best-effort permission hardening on platforms without POSIX chmod.
  }
  return record
}

/** Read latest recorded session token totals for one `sessionId`, if present. */
export function readSessionUsage(stateDir: string, sessionId: string): SessionUsageRecord | undefined {
  return readSessionUsageMap(stateDir)[sessionId]
}

/** Read all bounded session token usage records from `stateDir`. */
export function readSessionUsageMap(stateDir: string): Record<string, SessionUsageRecord> {
  const filePath = sessionUsageFilePath(stateDir)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedSessionUsageFile>
    if (!parsed || typeof parsed.sessions !== "object" || parsed.sessions === null) return {}
    const out: Record<string, SessionUsageRecord> = {}
    for (const [id, value] of Object.entries(parsed.sessions)) {
      if (value && typeof value === "object" && typeof value.sessionId === "string") {
        out[id] = value
      }
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Append a completed task observation to `<stateDir>/task-observations/<YYYY-MM>.jsonl` (mode `0600`),
 * joining matching `sessionId` token totals when omitted, and prune expired monthly files.
 */
export function recordTaskObservation(
  stateDir: string,
  input: TaskObservationInput,
  options: { readonly now?: Date; readonly retentionDays?: number } = {},
): StoredTaskObservation {
  const now = options.now ?? new Date()
  const retentionDays = options.retentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS
  const dir = taskObservationsDir(stateDir)
  mkdirSync(dir, { recursive: true })

  let tokens = input.tokens
  let subscription = input.subscription
  let model = input.model
  let startedAt = input.startedAt
  let finishedAt = input.finishedAt
  let joinedFromSession = false

  if (input.sessionId) {
    const sessionRecord = readSessionUsage(stateDir, input.sessionId)
    if (sessionRecord) {
      if (!tokens) {
        tokens = {
          tokensIn: sessionRecord.tokensIn,
          tokensOut: sessionRecord.tokensOut,
          cacheReadTokens: sessionRecord.cacheReadTokens,
          cacheWriteTokens: sessionRecord.cacheWriteTokens,
        }
        joinedFromSession = true
      }
      if (!subscription && isValidSubscriptionId(sessionRecord.provider)) {
        subscription = sessionRecord.provider
      }
      if (!model && sessionRecord.model !== "unknown") {
        model = sessionRecord.model
      }
      if (!startedAt) startedAt = sessionRecord.firstCallAt
      if (!finishedAt) finishedAt = sessionRecord.lastCallAt
    }
  }

  const stored: StoredTaskObservation = {
    recordedAt: now.toISOString(),
    taskClass: input.taskClass,
    ...(input.project ? { project: input.project } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(subscription ? { subscription } : {}),
    ...(input.pool ? { pool: input.pool } : {}),
    ...(model ? { model } : {}),
    ...(tokens ? { tokens } : {}),
    ...(input.measuredWeeklyShare !== undefined ? { measuredWeeklyShare: input.measuredWeeklyShare } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(joinedFromSession ? { joinedFromSession: true } : {}),
  }

  const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`
  const filePath = join(dir, `${monthKey}.jsonl`)
  appendFileSync(filePath, `${JSON.stringify(stored)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Best-effort permission hardening.
  }

  pruneExpiredObservationFiles(dir, now, retentionDays)
  return stored
}

/** Read task observations within the rolling retention window in chronological order. */
export function readTaskObservations(
  stateDir: string,
  options: { readonly now?: Date; readonly retentionDays?: number } = {},
): StoredTaskObservation[] {
  const dir = taskObservationsDir(stateDir)
  if (!existsSync(dir)) return []
  const nowMs = (options.now ?? new Date()).getTime()
  const retentionDays = options.retentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS
  const cutoffMs = nowMs - retentionDays * 86_400_000

  const files = readdirSync(dir)
    .filter((name) => MONTH_FILE_RE.test(name))
    .sort()

  const records: StoredTaskObservation[] = []
  for (const name of files) {
    if (monthEndMs(name) < cutoffMs) continue
    const rawText = readFileSync(join(dir, name), "utf8")
    for (const line of rawText.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as StoredTaskObservation
        if (!parsed || typeof parsed.taskClass !== "string" || typeof parsed.recordedAt !== "string") {
          continue
        }
        const recordedMs = Date.parse(parsed.recordedAt)
        if (!Number.isNaN(recordedMs) && recordedMs >= cutoffMs) {
          records.push(parsed)
        }
      } catch {
        // Skip malformed trailing line cleanly.
      }
    }
  }
  return records
}

function pruneExpiredObservationFiles(dir: string, now: Date, retentionDays: number): void {
  const cutoffMs = now.getTime() - retentionDays * 86_400_000
  for (const name of readdirSync(dir)) {
    if (!MONTH_FILE_RE.test(name)) continue
    if (monthEndMs(name) < cutoffMs) {
      try {
        unlinkSync(join(dir, name))
      } catch {
        // Ignore concurrent cleanup errors.
      }
    }
  }
}

function monthEndMs(fileName: string): number {
  const match = MONTH_FILE_RE.exec(fileName)
  if (!match) return 0
  return Date.UTC(Number(match[1]), Number(match[2]), 1, 0, 0, 0, 0)
}
