/**
 * Multi-provider quota snapshot store and append-only JSONL history (SRQ-QTP-022).
 *
 * Latest snapshots live atomically under `<stateDir>/quota-snapshots/<subscription>.json`
 * and historical entries append to `<stateDir>/quota-history/<YYYY-MM>.jsonl` (both mode 0600).
 * Identical consecutive readings refresh latest snapshot timestamps while deduplicating
 * history lines until values change or the 15-minute heartbeat elapses.
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig, writeJsonConfigAtomic } from "@cmoniq/cmoniq-config"
import { reportNote } from "./output.js"
import {
  defaultSubscriptionLabel,
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  type QuotaSnapshotInput,
  type ReportedQuotaWindow,
} from "./quota-parse.js"
import type { PlanWindow } from "./token-plan.js"

export {
  defaultSubscriptionLabel,
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
} from "./quota-parse.js"
export type { QuotaSnapshotInput, ReportedQuotaWindow } from "./quota-parse.js"

/** Subdirectory under stateDir storing the latest snapshot per subscription. */
export const QUOTA_SNAPSHOTS_SUBDIR = "quota-snapshots"

/** Subdirectory under stateDir storing monthly append-only JSONL quota history. */
export const QUOTA_HISTORY_SUBDIR = "quota-history"

/** Minimum interval between identical heartbeat history entries per subscription (15 minutes). */
export const QUOTA_HISTORY_HEARTBEAT_MS = 15 * 60 * 1000

/** Default maximum number of history records returned by GET /v1/limits/history. */
export const DEFAULT_QUOTA_HISTORY_LIMIT = 50

/** Hard upper bound on history records returned per query. */
export const MAX_QUOTA_HISTORY_LIMIT = 1000

/** Persisted latest quota snapshot for one subscription. */
export interface StoredQuotaSnapshot extends QuotaSnapshotInput {
  readonly recordedAt: string
  readonly historyRecordedAt?: string
}

/** One append-only JSONL quota history entry. */
export interface QuotaHistoryEntry extends QuotaSnapshotInput {
  readonly recordedAt: string
}

/** Filter parameters for reading quota history. */
export interface QuotaHistoryQuery {
  readonly subscription?: string
  readonly sinceMs?: number
  readonly untilMs?: number
  readonly limit?: number
}

/** Outcome of recording a quota snapshot into latest state and JSONL history. */
export interface RecordQuotaResult {
  readonly snapshot: StoredQuotaSnapshot
  readonly recordedHistory: boolean
}

/** Directory holding per-subscription latest snapshot files inside stateDir. */
export function quotaSnapshotsDir(stateDir: string): string {
  return join(stateDir, QUOTA_SNAPSHOTS_SUBDIR)
}

/** Directory holding monthly JSONL history files inside stateDir. */
export function quotaHistoryDir(stateDir: string): string {
  return join(stateDir, QUOTA_HISTORY_SUBDIR)
}

/** Persist the latest snapshot atomically and append to JSONL history when changed or heartbeat due. */
export function recordQuotaSnapshot(
  stateDir: string,
  input: QuotaSnapshotInput,
  options: { readonly now?: Date; readonly heartbeatMs?: number } = {},
): RecordQuotaResult {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const recordedAt = now.toISOString()
  const heartbeatMs = options.heartbeatMs ?? QUOTA_HISTORY_HEARTBEAT_MS

  const previous = readQuotaSnapshot(stateDir, input.subscription)
  const shouldRecordHistory = needsHistoryEntry(previous, input, nowMs, heartbeatMs)
  const historyRecordedAt = shouldRecordHistory ? recordedAt : previous?.historyRecordedAt

  const stored: StoredQuotaSnapshot = {
    ...input,
    recordedAt,
    ...(historyRecordedAt ? { historyRecordedAt } : {}),
  }

  const snapDir = quotaSnapshotsDir(stateDir)
  mkdirSync(snapDir, { recursive: true })
  const snapPath = join(snapDir, `${input.subscription}.json`)
  writeJsonConfigAtomic(snapPath, stored)
  chmodSync(snapPath, 0o600)

  if (shouldRecordHistory) {
    const histDir = quotaHistoryDir(stateDir)
    mkdirSync(histDir, { recursive: true })
    const monthKey = input.readAt.slice(0, 7)
    const histPath = join(histDir, `${monthKey}.jsonl`)
    const entry: QuotaHistoryEntry = {
      subscription: input.subscription,
      label: input.label,
      source: input.source,
      ...(input.sourceMachine ? { sourceMachine: input.sourceMachine } : {}),
      readAt: input.readAt,
      recordedAt,
      ...(input.note ? { note: input.note } : {}),
      windows: input.windows,
    }
    appendFileSync(histPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 })
    chmodSync(histPath, 0o600)
  }

  return { snapshot: stored, recordedHistory: shouldRecordHistory }
}

/** Record known server-polled token-plan windows into the unified snapshot and JSONL history store. */
export function recordPolledTokenPlan(
  stateDir: string,
  subscription: { readonly id: string; readonly label: string },
  source: string,
  planWindows: readonly PlanWindow[],
  note: string | undefined,
  nowDate: Date,
  readAt: string,
): void {
  const reported: ReportedQuotaWindow[] = []
  for (const window of planWindows) {
    if (window.reason || window.shareLeft === undefined) continue
    reported.push({
      model: window.model,
      window: window.window,
      shareLeft: Math.max(0, Math.min(1, window.shareLeft)),
      ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}),
      ...(window.used !== undefined ? { used: window.used } : {}),
      ...(window.left !== undefined ? { left: window.left } : {}),
      ...(window.total !== undefined ? { total: window.total } : {}),
      ...(window.status !== undefined ? { status: window.status } : {}),
    })
  }
  if (reported.length === 0) return
  try {
    const result = recordQuotaSnapshot(
      stateDir,
      {
        subscription: subscription.id,
        label: subscription.label,
        source,
        readAt,
        ...(note ? { note } : {}),
        windows: reported,
      },
      { now: nowDate },
    )
    if (result.recordedHistory) {
      reportNote("quotapus recorded provider quota snapshot", "quotapus.quota.recorded", {
        subscription: result.snapshot.subscription,
        source: result.snapshot.source,
        windows: result.snapshot.windows.length,
        read_at: result.snapshot.readAt,
      })
    }
  } catch {
    // History persistence failure must not break live GET /limits answers.
  }
}

/** Read the latest persisted snapshot for one subscription, or undefined when absent/corrupt. */
export function readQuotaSnapshot(
  stateDir: string,
  subscription: string,
): StoredQuotaSnapshot | undefined {
  if (!isValidSubscriptionId(subscription)) return undefined
  const path = join(quotaSnapshotsDir(stateDir), `${subscription}.json`)
  if (!existsSync(path)) return undefined
  try {
    const raw = readJsonConfig(path)
    const parsed = parseReportedQuotaSnapshot(
      subscription,
      {
        label: raw.label,
        source: raw.source,
        ...(raw.sourceMachine !== undefined ? { sourceMachine: raw.sourceMachine } : {}),
        readAt: raw.readAt,
        ...(raw.note !== undefined ? { note: raw.note } : {}),
        windows: raw.windows,
      },
      new Date(typeof raw.recordedAt === "string" ? raw.recordedAt : Date.now()),
    )
    if (!parsed.ok) return undefined
    const recordedAt = typeof raw.recordedAt === "string" ? raw.recordedAt : parsed.value.readAt
    const historyRecordedAt =
      typeof raw.historyRecordedAt === "string" ? raw.historyRecordedAt : undefined
    return {
      ...parsed.value,
      recordedAt,
      ...(historyRecordedAt ? { historyRecordedAt } : {}),
    }
  } catch {
    return undefined
  }
}

/** Read every valid persisted subscription snapshot under stateDir. */
export function readAllQuotaSnapshots(stateDir: string): readonly StoredQuotaSnapshot[] {
  const dir = quotaSnapshotsDir(stateDir)
  if (!existsSync(dir)) return []
  const snapshots: StoredQuotaSnapshot[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const subscription = entry.name.slice(0, -".json".length)
    const snapshot = readQuotaSnapshot(stateDir, subscription)
    if (snapshot) snapshots.push(snapshot)
  }
  return snapshots.sort((left, right) => left.subscription.localeCompare(right.subscription))
}

/** Read chronological quota history entries matching optional filters. */
export function readQuotaHistory(
  stateDir: string,
  query: QuotaHistoryQuery = {},
): readonly QuotaHistoryEntry[] {
  const limit = Math.max(
    1,
    Math.min(MAX_QUOTA_HISTORY_LIMIT, query.limit ?? DEFAULT_QUOTA_HISTORY_LIMIT),
  )
  return scanQuotaHistory(stateDir, query, limit)
}

/** Read broader quota history entries for burn-rate and projected-waste analytics (up to 10,000 rows). */
export function readQuotaHistoryForAnalytics(
  stateDir: string,
  query: QuotaHistoryQuery & { readonly maxLimit?: number } = {},
): readonly QuotaHistoryEntry[] {
  const cap = Math.max(1, Math.min(10_000, query.maxLimit ?? 10_000))
  const limit = Math.max(1, Math.min(cap, query.limit ?? cap))
  return scanQuotaHistory(stateDir, query, limit)
}

function scanQuotaHistory(
  stateDir: string,
  query: QuotaHistoryQuery,
  limit: number,
): readonly QuotaHistoryEntry[] {
  const dir = quotaHistoryDir(stateDir)
  if (!existsSync(dir)) return []
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d{4}-\d{2}\.jsonl$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()

  const matched: QuotaHistoryEntry[] = []
  for (const file of files) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n")
    for (const line of lines) {
      if (line.trim().length === 0) continue
      const entry = parseHistoryLine(line)
      if (!entry) continue
      if (query.subscription && entry.subscription !== query.subscription) continue
      const readMs = Date.parse(entry.readAt)
      if (query.sinceMs !== undefined && readMs < query.sinceMs) continue
      if (query.untilMs !== undefined && readMs > query.untilMs) continue
      matched.push(entry)
    }
  }
  matched.sort((left, right) => Date.parse(left.readAt) - Date.parse(right.readAt))
  return matched.length > limit ? matched.slice(matched.length - limit) : matched
}

function needsHistoryEntry(
  previous: StoredQuotaSnapshot | undefined,
  next: QuotaSnapshotInput,
  nowMs: number,
  heartbeatMs: number,
): boolean {
  if (!previous) return true
  if (previous.source !== next.source || previous.note !== next.note) return true
  if (previous.windows.length !== next.windows.length) return true
  for (let i = 0; i < next.windows.length; i += 1) {
    const a = previous.windows[i]!
    const b = next.windows[i]!
    if (
      a.model !== b.model ||
      a.window !== b.window ||
      Math.abs(a.shareLeft - b.shareLeft) > 1e-6 ||
      !sameTimestamp(a.resetAt, b.resetAt) ||
      a.used !== b.used ||
      a.left !== b.left ||
      a.total !== b.total ||
      a.status !== b.status
    ) {
      return true
    }
  }
  const lastRecordedMs = Date.parse(previous.historyRecordedAt ?? previous.recordedAt)
  if (Number.isNaN(lastRecordedMs)) return true
  return nowMs - lastRecordedMs >= heartbeatMs
}

function sameTimestamp(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const msA = Date.parse(a)
  const msB = Date.parse(b)
  return !Number.isNaN(msA) && !Number.isNaN(msB) && msA === msB
}

function parseHistoryLine(line: string): QuotaHistoryEntry | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return undefined
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    typeof (raw as Record<string, unknown>).subscription !== "string" ||
    typeof (raw as Record<string, unknown>).recordedAt !== "string"
  ) {
    return undefined
  }
  const obj = raw as Record<string, unknown>
  const parsed = parseReportedQuotaSnapshot(
    obj.subscription as string,
    {
      label: obj.label,
      source: obj.source,
      ...(obj.sourceMachine !== undefined ? { sourceMachine: obj.sourceMachine } : {}),
      readAt: obj.readAt,
      ...(obj.note !== undefined ? { note: obj.note } : {}),
      windows: obj.windows,
    },
    new Date(obj.recordedAt as string),
  )
  if (!parsed.ok) return undefined
  return { ...parsed.value, recordedAt: obj.recordedAt as string }
}
