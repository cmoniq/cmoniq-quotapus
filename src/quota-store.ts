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
import { writeJsonConfigAtomic } from "@cmoniq/cmoniq-config"
import { reportNote } from "./output.js"
import {
  defaultSubscriptionLabel,
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  type QuotaSnapshotInput,
  type ReportedQuotaWindow,
} from "./quota-parse.js"
import {
  readQuotaSnapshotRecord,
  stepSnapshotWindowStates,
  type PersistedQuotaSnapshotFile,
  type StoredRawSnapshot,
} from "./quota-snapshot-state.js"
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

/**
 * Upper bound on history rows read for 14-day analytics across all subscriptions.
 * Covers >14,000 readings/day (nearly 10x the observed ~1,500/day rate) while still bounding memory.
 */
export const QUOTA_ANALYTICS_MAX_ENTRIES = 200_000

/** One calendar day in milliseconds, used as safety padding when pruning monthly JSONL files. */
const MONTH_FILTER_PAD_MS = 86_400_000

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

/** Persist the effective latest snapshot atomically and append raw readings to JSONL history. */
export function recordQuotaSnapshot(
  stateDir: string,
  input: QuotaSnapshotInput,
  options: { readonly now?: Date; readonly heartbeatMs?: number } = {},
): RecordQuotaResult {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const recordedAt = now.toISOString()
  const heartbeatMs = options.heartbeatMs ?? QUOTA_HISTORY_HEARTBEAT_MS

  const snapDir = quotaSnapshotsDir(stateDir)
  const previousRecord = readQuotaSnapshotRecord(snapDir, input.subscription)
  const parsedInputReadMs = Date.parse(input.readAt)
  const inputReadAtMs = Number.isNaN(parsedInputReadMs) ? nowMs : parsedInputReadMs
  const { effectiveWindows, nextWindowStates, anyAccepted, anyPendingOrConfirmedRefill } =
    stepSnapshotWindowStates(previousRecord?.windowStates, input.readAt, inputReadAtMs, input.windows, {
      preserveUnexpiredSiblings: input.subscription === "claude",
    })

  const shouldRecordHistory =
    anyPendingOrConfirmedRefill ||
    needsHistoryEntry(previousRecord?.snapshot, previousRecord?.lastRaw, input, nowMs, heartbeatMs)
  const historyRecordedAt = shouldRecordHistory ? recordedAt : previousRecord?.snapshot.historyRecordedAt

  const useIncomingMeta = anyAccepted || previousRecord === undefined
  const effectiveSource = useIncomingMeta ? input.source : previousRecord.snapshot.source
  const effectiveSourceMachine = useIncomingMeta
    ? input.sourceMachine
    : previousRecord.snapshot.sourceMachine
  const effectiveReadAt = useIncomingMeta ? input.readAt : previousRecord.snapshot.readAt
  const effectiveNote = useIncomingMeta ? input.note : previousRecord.snapshot.note

  const stored: StoredQuotaSnapshot = {
    subscription: input.subscription,
    label: input.label,
    source: effectiveSource,
    ...(effectiveSourceMachine ? { sourceMachine: effectiveSourceMachine } : {}),
    readAt: effectiveReadAt,
    ...(effectiveNote ? { note: effectiveNote } : {}),
    windows: effectiveWindows,
    recordedAt,
    ...(historyRecordedAt ? { historyRecordedAt } : {}),
  }

  const persisted: PersistedQuotaSnapshotFile = {
    ...stored,
    lastRaw: {
      source: input.source,
      ...(input.note ? { note: input.note } : {}),
      windows: input.windows,
    },
    windowStates: nextWindowStates,
  }

  mkdirSync(snapDir, { recursive: true })
  const snapPath = join(snapDir, `${input.subscription}.json`)
  writeJsonConfigAtomic(snapPath, persisted)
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
): StoredQuotaSnapshot | undefined {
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
  if (reported.length === 0) return undefined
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
    return result.snapshot
  } catch {
    // History persistence failure must not break live GET /limits answers.
    return undefined
  }
}

/** Read the latest persisted snapshot for one subscription, or undefined when absent/corrupt. */
export function readQuotaSnapshot(
  stateDir: string,
  subscription: string,
): StoredQuotaSnapshot | undefined {
  return readQuotaSnapshotRecord(quotaSnapshotsDir(stateDir), subscription)?.snapshot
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

/** Read broader quota history entries for burn-rate and projected-waste analytics across the full 14-day lookback. */
export function readQuotaHistoryForAnalytics(
  stateDir: string,
  query: QuotaHistoryQuery & { readonly maxLimit?: number } = {},
): readonly QuotaHistoryEntry[] {
  const cap = Math.max(
    1,
    Math.min(QUOTA_ANALYTICS_MAX_ENTRIES, query.maxLimit ?? QUOTA_ANALYTICS_MAX_ENTRIES),
  )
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
  const sinceMonth =
    query.sinceMs !== undefined
      ? new Date(query.sinceMs - MONTH_FILTER_PAD_MS).toISOString().slice(0, 7)
      : undefined
  const untilMonth =
    query.untilMs !== undefined
      ? new Date(query.untilMs + MONTH_FILTER_PAD_MS).toISOString().slice(0, 7)
      : undefined
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile() || !/^\d{4}-\d{2}\.jsonl$/.test(entry.name)) return false
      const month = entry.name.slice(0, 7)
      if (sinceMonth !== undefined && month < sinceMonth) return false
      if (untilMonth !== undefined && month > untilMonth) return false
      return true
    })
    .map((entry) => entry.name)
    .sort()

  const matched: Array<{ readonly entry: QuotaHistoryEntry; readonly readMs: number }> = []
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
      matched.push({ entry, readMs })
    }
  }
  matched.sort((left, right) => left.readMs - right.readMs)
  const sliced = matched.length > limit ? matched.slice(matched.length - limit) : matched
  return sliced.map((item) => item.entry)
}

function needsHistoryEntry(
  previousSnapshot: StoredQuotaSnapshot | undefined,
  previousRaw: StoredRawSnapshot | undefined,
  next: QuotaSnapshotInput,
  nowMs: number,
  heartbeatMs: number,
): boolean {
  if (!previousSnapshot || !previousRaw) return true
  if (previousRaw.source !== next.source || previousRaw.note !== next.note) return true
  if (previousRaw.windows.length !== next.windows.length) return true
  for (let i = 0; i < next.windows.length; i += 1) {
    const a = previousRaw.windows[i]!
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
  const lastRecordedMs = Date.parse(previousSnapshot.historyRecordedAt ?? previousSnapshot.recordedAt)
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
