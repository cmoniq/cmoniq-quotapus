/**
 * Multi-machine global developer-activity snapshot store (SRQ-QTP-020, PRQ-BRD-003).
 *
 * Subscriptions and API keys are shared globally across machines, so developer activity
 * must be combined across every machine using the same subscription rather than overwritten
 * by a single host. Each machine persists ONLY hour-truncated ISO-8601 timestamps from the
 * trailing 4 weeks under `<stateDir>/activity/<machineId>.json` — strictly rejecting any
 * extra fields, non-hour timestamps, prompt text, or file paths.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig, writeJsonConfigAtomic } from "@cmoniq/cmoniq-config"
import type { ParseResult } from "./task-selector.js"

/** Subdirectory under quotapus stateDir storing one JSON snapshot per reporting machine. */
export const ACTIVITY_SUBDIR = "activity"

/** Trailing lookback window for activity timestamps (4 weeks in milliseconds). */
export const ACTIVITY_LOOKBACK_MS = 28 * 24 * 60 * 60 * 1000

/** Clock skew tolerance allowing current-hour timestamps up to 1 hour ahead. */
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000

/** Allowed machine identifier format (safe filename segment, no path separators). */
const MACHINE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** Allowed lowercase subscription name format. */
const SUBSCRIPTION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Strictly hour-truncated ISO-8601 timestamp with explicit timezone. */
const HOUR_TRUNCATED_ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:00:00(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/

/** Exact keys permitted on an incoming `PUT /v1/activity/:machineId` payload (PRQ-BRD-003). */
const ALLOWED_ACTIVITY_KEYS = new Set(["subscriptions", "activeHours", "updatedAt"])

/** One machine's persisted hour-truncated activity snapshot. */
export interface MachineActivitySnapshot {
  readonly machineId: string
  readonly subscriptions: readonly string[]
  readonly activeHours: readonly string[]
  readonly updatedAt: string
}

/** Combined global developer-activity timestamps across all machines for one subscription. */
export interface GlobalSubscriptionActivity {
  readonly times: readonly number[]
  readonly machineIds: readonly string[]
  readonly latestUpdatedAt?: string
}

/** Truncate an epoch timestamp in milliseconds down to its UTC hour ISO string. */
export function toUtcHourIso(timeMs: number): string {
  const hourMs = Math.floor(timeMs / (60 * 60 * 1000)) * (60 * 60 * 1000)
  return new Date(hourMs).toISOString()
}

/** Validate a machine identifier path segment. */
export function isValidMachineId(machineId: string): boolean {
  return MACHINE_ID_PATTERN.test(machineId)
}

/** Strictly parse and validate a `PUT /v1/activity/:machineId` payload. */
export function parseMachineActivitySnapshot(
  machineId: string,
  raw: unknown,
  now: Date = new Date(),
): ParseResult<MachineActivitySnapshot> {
  if (!isValidMachineId(machineId)) {
    return {
      ok: false,
      reason: `machineId must match ${MACHINE_ID_PATTERN.source}, got ${JSON.stringify(machineId)}`,
    }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "activity snapshot payload must be a JSON object" }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ACTIVITY_KEYS.has(key)) {
      return {
        ok: false,
        reason: `activity snapshot contains disallowed key "${key}"; only subscriptions, activeHours, and updatedAt are permitted`,
      }
    }
  }

  if (!Array.isArray(obj.subscriptions) || obj.subscriptions.length === 0) {
    return { ok: false, reason: "subscriptions must be a non-empty list of lowercase subscription names" }
  }
  const subscriptions: string[] = []
  for (const entry of obj.subscriptions) {
    if (typeof entry !== "string" || !SUBSCRIPTION_NAME_PATTERN.test(entry.trim())) {
      return {
        ok: false,
        reason: `subscription name must be lowercase alphanumeric/hyphen, got ${JSON.stringify(entry)}`,
      }
    }
    const clean = entry.trim()
    if (!subscriptions.includes(clean)) subscriptions.push(clean)
  }

  if (!Array.isArray(obj.activeHours)) {
    return { ok: false, reason: "activeHours must be a list of hour-truncated ISO-8601 timestamps" }
  }

  const nowMs = now.getTime()
  const earliestMs = nowMs - ACTIVITY_LOOKBACK_MS
  const latestMs = nowMs + FUTURE_TOLERANCE_MS
  const uniqueHours = new Set<string>()
  for (let index = 0; index < obj.activeHours.length; index += 1) {
    const value = obj.activeHours[index]
    if (typeof value !== "string" || !HOUR_TRUNCATED_ISO_PATTERN.test(value.trim())) {
      return {
        ok: false,
        reason:
          `activeHours[${index}] must be an hour-truncated ISO-8601 timestamp with timezone ` +
          `(e.g. 2026-12-24T10:00:00Z), got ${JSON.stringify(value)}`,
      }
    }
    const ms = Date.parse(value.trim())
    if (Number.isNaN(ms)) {
      return { ok: false, reason: `activeHours[${index}] is not a valid date: ${JSON.stringify(value)}` }
    }
    if (ms > latestMs) {
      return { ok: false, reason: `activeHours[${index}] is in the future: ${JSON.stringify(value)}` }
    }
    if (ms < earliestMs) continue
    uniqueHours.add(toUtcHourIso(ms))
  }

  let updatedAt = now.toISOString()
  if (obj.updatedAt !== undefined) {
    if (typeof obj.updatedAt !== "string" || Number.isNaN(Date.parse(obj.updatedAt))) {
      return { ok: false, reason: `updatedAt must be a valid ISO-8601 timestamp, got ${JSON.stringify(obj.updatedAt)}` }
    }
    updatedAt = new Date(Date.parse(obj.updatedAt)).toISOString()
  }

  return {
    ok: true,
    value: {
      machineId,
      subscriptions,
      activeHours: [...uniqueHours].sort(),
      updatedAt,
    },
  }
}

/** Directory holding per-machine activity snapshot files inside `stateDir`. */
export function activitySnapshotsDir(stateDir: string): string {
  return join(stateDir, ACTIVITY_SUBDIR)
}

/** Write one machine's activity snapshot atomically without touching other machines. */
export function writeMachineActivitySnapshot(
  stateDir: string,
  snapshot: MachineActivitySnapshot,
): void {
  const dir = activitySnapshotsDir(stateDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${snapshot.machineId}.json`)
  writeJsonConfigAtomic(path, snapshot)
  chmodSync(path, 0o600)
}

/** Read a single machine's stored snapshot, or undefined when absent/invalid. */
export function readMachineActivitySnapshot(
  stateDir: string,
  machineId: string,
  now: Date = new Date(),
): MachineActivitySnapshot | undefined {
  if (!isValidMachineId(machineId)) return undefined
  const path = join(activitySnapshotsDir(stateDir), `${machineId}.json`)
  if (!existsSync(path)) return undefined
  try {
    const raw = readJsonConfig(path)
    const parsed = parseMachineActivitySnapshot(
      machineId,
      {
        subscriptions: raw.subscriptions,
        activeHours: raw.activeHours,
        updatedAt: raw.updatedAt,
      },
      now,
    )
    return parsed.ok ? parsed.value : undefined
  } catch {
    return undefined
  }
}

/** Read every valid machine activity snapshot stored under `stateDir`. */
export function readAllMachineActivitySnapshots(
  stateDir: string,
  now: Date = new Date(),
): readonly MachineActivitySnapshot[] {
  const dir = activitySnapshotsDir(stateDir)
  if (!existsSync(dir)) return []
  const snapshots: MachineActivitySnapshot[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const machineId = entry.name.slice(0, -".json".length)
    const snapshot = readMachineActivitySnapshot(stateDir, machineId, now)
    if (snapshot) snapshots.push(snapshot)
  }
  return snapshots.sort((left, right) => left.machineId.localeCompare(right.machineId))
}

/**
 * Compute the global set union of active hour timestamps (in epoch ms) across every machine
 * reporting activity for `subscription` within the trailing 4 weeks (SRQ-QTP-020).
 */
export function readGlobalSubscriptionActivity(
  stateDir: string,
  subscription: string,
  now: Date = new Date(),
): GlobalSubscriptionActivity {
  const snapshots = readAllMachineActivitySnapshots(stateDir, now)
  const earliestMs = now.getTime() - ACTIVITY_LOOKBACK_MS
  const hourUnion = new Set<number>()
  const machineIds: string[] = []
  let latestUpdatedAt: string | undefined

  for (const snapshot of snapshots) {
    if (!snapshot.subscriptions.includes(subscription)) continue
    machineIds.push(snapshot.machineId)
    if (
      latestUpdatedAt === undefined ||
      Date.parse(snapshot.updatedAt) > Date.parse(latestUpdatedAt)
    ) {
      latestUpdatedAt = snapshot.updatedAt
    }
    for (const iso of snapshot.activeHours) {
      const ms = Date.parse(iso)
      if (!Number.isNaN(ms) && ms >= earliestMs) {
        hourUnion.add(ms)
      }
    }
  }

  return {
    times: [...hourUnion].sort((a, b) => a - b),
    machineIds,
    ...(latestUpdatedAt ? { latestUpdatedAt } : {}),
  }
}
