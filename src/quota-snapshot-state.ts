/**
 * Internal snapshot-file persistence helpers for the per-window higher-value rule
 * (SRQ-QTP-022).
 *
 * `<stateDir>/quota-snapshots/<subscription>.json` stores the public `StoredQuotaSnapshot`
 * fields alongside internal `lastRaw` (for raw JSONL deduplication) and `windowStates`
 * (for the 3-in-30m early-refill rule). Public readers strip both internal fields, and
 * legacy snapshot files without them bootstrap cleanly from `snapshot.windows`.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import {
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  type ReportedQuotaWindow,
} from "./quota-parse.js"
import type { StoredQuotaSnapshot } from "./quota-store.js"
import {
  stepQuotaWindowRule,
  type QuotaWindowReading,
  type QuotaWindowRuleState,
} from "./quota-window-rule.js"

/** Internal reading stored inside `<stateDir>/quota-snapshots/<subscription>.json` rule state. */
export interface StoredWindowReading extends QuotaWindowReading {
  readonly window: ReportedQuotaWindow
}

/** Last raw input written to history, persisted alongside the filtered snapshot for raw deduplication. */
export interface StoredRawSnapshot {
  readonly source: string
  readonly note?: string
  readonly windows: readonly ReportedQuotaWindow[]
}

/** Full persisted snapshot file including internal window-rule state (stripped on public reads). */
export interface PersistedQuotaSnapshotFile extends StoredQuotaSnapshot {
  readonly lastRaw?: StoredRawSnapshot
  readonly windowStates?: Readonly<Record<string, QuotaWindowRuleState<StoredWindowReading>>>
}

/** Loaded snapshot paired with its raw-dedup baseline and per-window rule states. */
export interface LoadedQuotaSnapshotRecord {
  readonly snapshot: StoredQuotaSnapshot
  readonly lastRaw: StoredRawSnapshot
  readonly windowStates: Readonly<Record<string, QuotaWindowRuleState<StoredWindowReading>>>
}

/** Outcome of advancing per-window rule states with an incoming raw snapshot. */
export interface SnapshotWindowStepResult {
  readonly effectiveWindows: readonly ReportedQuotaWindow[]
  readonly nextWindowStates: Readonly<Record<string, QuotaWindowRuleState<StoredWindowReading>>>
  readonly anyAccepted: boolean
  readonly anyPendingOrConfirmedRefill: boolean
}

/** Canonical map key for one `(model, window)` pair inside `windowStates`. */
export function windowStateKey(model: string, windowName: string): string {
  return `${model}:${windowName}`
}

/** Advance all per-window rule states with `windows` read at `readAt` (`inputReadAtMs`). */
export function stepSnapshotWindowStates(
  previousStates: Readonly<Record<string, QuotaWindowRuleState<StoredWindowReading>>> | undefined,
  readAt: string,
  inputReadAtMs: number,
  windows: readonly ReportedQuotaWindow[],
  options: { readonly preserveUnexpiredSiblings?: boolean } = {},
): SnapshotWindowStepResult {
  const nextWindowStates: Record<string, QuotaWindowRuleState<StoredWindowReading>> = {}
  if (previousStates) {
    for (const [key, prevState] of Object.entries(previousStates)) {
      if (prevState.windowResetAtMs === undefined || prevState.windowResetAtMs > inputReadAtMs) {
        nextWindowStates[key] = prevState
      }
    }
  }

  const effectiveWindows: ReportedQuotaWindow[] = []
  const incomingKeys = new Set<string>()
  let anyAccepted = false
  let anyPendingOrConfirmedRefill = false
  for (const win of windows) {
    const key = windowStateKey(win.model, win.window)
    incomingKeys.add(key)
    const prevState = previousStates?.[key]
    const resetAtMs = win.resetAt !== undefined ? Date.parse(win.resetAt) : undefined
    const reading: StoredWindowReading = {
      readAt,
      readAtMs: inputReadAtMs,
      shareLeft: Math.max(0, Math.min(1, win.shareLeft)),
      ...(win.resetAt !== undefined && resetAtMs !== undefined && !Number.isNaN(resetAtMs)
        ? { resetAt: win.resetAt, resetAtMs }
        : {}),
      window: win,
    }
    const step = stepQuotaWindowRule(prevState, reading)
    nextWindowStates[key] = step.state
    effectiveWindows.push(step.state.effectiveReading.window)
    if (step.accepted) anyAccepted = true
    const confirmedEarlyRefill =
      prevState !== undefined && prevState.pendingRefills.length > 0 && step.isResetBoundary
    if (step.state.pendingRefills.length > 0 || confirmedEarlyRefill) {
      anyPendingOrConfirmedRefill = true
    }
  }
  if (options.preserveUnexpiredSiblings) {
    for (const [key, state] of Object.entries(nextWindowStates)) {
      if (incomingKeys.has(key)) continue
      effectiveWindows.push(state.effectiveReading.window)
    }
  }
  return { effectiveWindows, nextWindowStates, anyAccepted, anyPendingOrConfirmedRefill }
}

/** Read the persisted snapshot file along with its internal rule state, bootstrapping legacy files cleanly. */
export function readQuotaSnapshotRecord(
  snapshotsDir: string,
  subscription: string,
): LoadedQuotaSnapshotRecord | undefined {
  if (!isValidSubscriptionId(subscription)) return undefined
  const path = join(snapshotsDir, `${subscription}.json`)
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
    const snapshot: StoredQuotaSnapshot = {
      ...parsed.value,
      recordedAt,
      ...(historyRecordedAt ? { historyRecordedAt } : {}),
    }
    const lastRaw = parseStoredRawSnapshot(subscription, raw.lastRaw, recordedAt) ?? {
      source: snapshot.source,
      ...(snapshot.note ? { note: snapshot.note } : {}),
      windows: snapshot.windows,
    }
    const windowStates =
      parseStoredWindowStates(subscription, raw.windowStates, recordedAt) ??
      bootstrapWindowStates(snapshot)
    return { snapshot, lastRaw, windowStates }
  } catch {
    return undefined
  }
}

function bootstrapWindowStates(
  snapshot: StoredQuotaSnapshot,
): Record<string, QuotaWindowRuleState<StoredWindowReading>> {
  const states: Record<string, QuotaWindowRuleState<StoredWindowReading>> = {}
  const readAtMs = Date.parse(snapshot.readAt)
  const effectiveReadAtMs = Number.isNaN(readAtMs) ? Date.parse(snapshot.recordedAt) : readAtMs
  for (const win of snapshot.windows) {
    const resetAtMs = win.resetAt !== undefined ? Date.parse(win.resetAt) : undefined
    const reading: StoredWindowReading = {
      readAt: snapshot.readAt,
      readAtMs: Number.isNaN(effectiveReadAtMs) ? 0 : effectiveReadAtMs,
      shareLeft: Math.max(0, Math.min(1, win.shareLeft)),
      ...(win.resetAt !== undefined && resetAtMs !== undefined && !Number.isNaN(resetAtMs)
        ? { resetAt: win.resetAt, resetAtMs }
        : {}),
      window: win,
    }
    states[windowStateKey(win.model, win.window)] = stepQuotaWindowRule(undefined, reading).state
  }
  return states
}

function parseStoredRawSnapshot(
  subscription: string,
  raw: unknown,
  recordedAt: string,
): StoredRawSnapshot | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const parsed = parseReportedQuotaSnapshot(
    subscription,
    {
      source: obj.source,
      ...(obj.note !== undefined ? { note: obj.note } : {}),
      windows: obj.windows,
    },
    new Date(recordedAt),
  )
  if (!parsed.ok) return undefined
  return {
    source: parsed.value.source,
    ...(parsed.value.note ? { note: parsed.value.note } : {}),
    windows: parsed.value.windows,
  }
}

function parseStoredWindowStates(
  subscription: string,
  raw: unknown,
  recordedAt: string,
): Record<string, QuotaWindowRuleState<StoredWindowReading>> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const states: Record<string, QuotaWindowRuleState<StoredWindowReading>> = {}
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined
    const obj = entry as Record<string, unknown>
    if (typeof obj.floorShareLeft !== "number" || !Number.isFinite(obj.floorShareLeft)) return undefined
    const effectiveReading = parseStoredWindowReading(subscription, obj.effectiveReading, recordedAt)
    if (!effectiveReading) return undefined
    if (!Array.isArray(obj.pendingRefills)) return undefined
    const pendingRefills: StoredWindowReading[] = []
    for (const item of obj.pendingRefills) {
      const parsedItem = parseStoredWindowReading(subscription, item, recordedAt)
      if (!parsedItem) return undefined
      pendingRefills.push(parsedItem)
    }
    const windowResetAtMs =
      typeof obj.windowResetAtMs === "number" && Number.isFinite(obj.windowResetAtMs)
        ? obj.windowResetAtMs
        : undefined
    states[key] = {
      floorShareLeft: Math.max(0, Math.min(1, obj.floorShareLeft)),
      ...(windowResetAtMs !== undefined ? { windowResetAtMs } : {}),
      effectiveReading,
      pendingRefills,
    }
  }
  return states
}

function parseStoredWindowReading(
  subscription: string,
  raw: unknown,
  recordedAt: string,
): StoredWindowReading | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.readAt !== "string") return undefined
  const parsed = parseReportedQuotaSnapshot(
    subscription,
    {
      source: "stored-state",
      readAt: obj.readAt,
      windows: [obj.window],
    },
    new Date(recordedAt),
  )
  if (!parsed.ok || parsed.value.windows.length !== 1) return undefined
  const win = parsed.value.windows[0]!
  const readAtMs = Date.parse(parsed.value.readAt)
  if (Number.isNaN(readAtMs)) return undefined
  const resetAtMs = win.resetAt !== undefined ? Date.parse(win.resetAt) : undefined
  return {
    readAt: parsed.value.readAt,
    readAtMs,
    shareLeft: Math.max(0, Math.min(1, win.shareLeft)),
    ...(win.resetAt !== undefined && resetAtMs !== undefined && !Number.isNaN(resetAtMs)
      ? { resetAt: win.resetAt, resetAtMs }
      : {}),
    window: win,
  }
}
