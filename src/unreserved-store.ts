/**
 * Atomic persistence and strict validation for one-off unreserved calendar windows
 * (SRQ-QTP-019).
 *
 * Each window defines an explicit `[start, end]` interval with timezone, a human reason,
 * and a non-empty ordered `priorities` array of task selectors. Empty selectors or
 * ambiguous timezone-less timestamps are refused loudly (explicit over implicit).
 */

import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  isValidIso8601WithTimezone,
  readJsonConfig,
  writeJsonConfigAtomic,
} from "@cmoniq/cmoniq-config"
import {
  parseTaskPriorityList,
  type ParseResult,
  type TaskSelector,
} from "./task-selector.js"

/** Filename under quotapus stateDir storing one-off unreserved calendar windows. */
export const UNRESERVED_WINDOWS_FILENAME = "unreserved-windows.json"

/** Allowed identifier pattern for unreserved window IDs. */
const WINDOW_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** One persisted one-off unreserved calendar window. */
export interface UnreservedWindow {
  readonly id: string
  readonly start: string
  readonly end: string
  readonly reason: string
  readonly priorities: readonly TaskSelector[]
  readonly createdAt: string
}

/** Input accepted when creating a new one-off unreserved window. */
export interface CreateUnreservedWindowInput {
  readonly id?: string
  readonly start: string
  readonly end: string
  readonly reason: string
  readonly priorities: readonly TaskSelector[]
}

/** Path to the persisted unreserved-windows JSON file inside `stateDir`. */
export function unreservedWindowsPath(stateDir: string): string {
  return join(stateDir, UNRESERVED_WINDOWS_FILENAME)
}

/** Validate raw input for creating a one-off unreserved calendar window. */
export function parseCreateUnreservedWindow(
  raw: unknown,
  now: Date = new Date(),
): ParseResult<UnreservedWindow> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "unreserved window payload must be a JSON object" }
  }
  const obj = raw as Record<string, unknown>
  const start = typeof obj.start === "string" ? obj.start.trim() : ""
  if (!start || !isValidIso8601WithTimezone(start)) {
    return {
      ok: false,
      reason: `start must be an ISO-8601 timestamp with explicit timezone (e.g. 2026-12-24T14:00:00+01:00), got ${JSON.stringify(obj.start)}`,
    }
  }
  const end = typeof obj.end === "string" ? obj.end.trim() : ""
  if (!end || !isValidIso8601WithTimezone(end)) {
    return {
      ok: false,
      reason: `end must be an ISO-8601 timestamp with explicit timezone (e.g. 2026-12-26T23:59:59+01:00), got ${JSON.stringify(obj.end)}`,
    }
  }
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (!(startMs < endMs)) {
    return { ok: false, reason: `start (${start}) must be strictly earlier than end (${end})` }
  }
  if (endMs <= now.getTime()) {
    return {
      ok: false,
      reason: `end (${end}) is already in the past (now is ${now.toISOString()})`,
    }
  }
  const reason = typeof obj.reason === "string" ? obj.reason.trim() : ""
  if (reason.length === 0) {
    return { ok: false, reason: "reason must be a non-empty string explaining why this window exists" }
  }
  const priorities = parseTaskPriorityList(obj.priorities, "priorities", { allowEmpty: false })
  if (!priorities.ok) return priorities

  let id: string
  if (obj.id !== undefined) {
    if (typeof obj.id !== "string" || !WINDOW_ID_PATTERN.test(obj.id.trim())) {
      return {
        ok: false,
        reason: `id must match ${WINDOW_ID_PATTERN.source}, got ${JSON.stringify(obj.id)}`,
      }
    }
    id = obj.id.trim()
  } else {
    const dateTag = new Date(startMs).toISOString().slice(0, 10)
    id = `uw-${dateTag}-${randomBytes(3).toString("hex")}`
  }

  return {
    ok: true,
    value: {
      id,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      reason,
      priorities: priorities.value,
      createdAt: now.toISOString(),
    },
  }
}

/** Validate a stored window entry loaded from disk. */
function parseStoredWindow(raw: unknown): UnreservedWindow | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== "string" || !WINDOW_ID_PATTERN.test(obj.id)) return undefined
  if (typeof obj.start !== "string" || !isValidIso8601WithTimezone(obj.start)) return undefined
  if (typeof obj.end !== "string" || !isValidIso8601WithTimezone(obj.end)) return undefined
  if (!(Date.parse(obj.start) < Date.parse(obj.end))) return undefined
  if (typeof obj.reason !== "string" || obj.reason.trim().length === 0) return undefined
  if (typeof obj.createdAt !== "string" || Number.isNaN(Date.parse(obj.createdAt))) return undefined
  const priorities = parseTaskPriorityList(obj.priorities, "priorities", { allowEmpty: false })
  if (!priorities.ok) return undefined
  return {
    id: obj.id,
    start: obj.start,
    end: obj.end,
    reason: obj.reason.trim(),
    priorities: priorities.value,
    createdAt: obj.createdAt,
  }
}

/** Read persisted unreserved windows, omitting expired entries unless `includeExpired` is true. */
export function readUnreservedWindows(
  stateDir: string,
  options: { readonly now?: Date; readonly includeExpired?: boolean } = {},
): readonly UnreservedWindow[] {
  const path = unreservedWindowsPath(stateDir)
  if (!existsSync(path)) return []
  const raw = readJsonConfig(path)
  const list = Array.isArray(raw.windows) ? raw.windows : []
  const nowMs = (options.now ?? new Date()).getTime()
  const parsed: UnreservedWindow[] = []
  for (const entry of list) {
    const window = parseStoredWindow(entry)
    if (!window) continue
    if (!options.includeExpired && Date.parse(window.end) <= nowMs) continue
    parsed.push(window)
  }
  return parsed.sort((left, right) => Date.parse(left.start) - Date.parse(right.start))
}

/** Persist a list of unreserved windows atomically with mode 0600. */
function writeUnreservedWindows(stateDir: string, windows: readonly UnreservedWindow[]): void {
  const path = unreservedWindowsPath(stateDir)
  mkdirSync(dirname(path), { recursive: true })
  writeJsonConfigAtomic(path, { version: 1, windows })
  chmodSync(path, 0o600)
}

/** Result of adding an unreserved calendar window. */
export type AddWindowResult =
  | { readonly ok: true; readonly window: UnreservedWindow }
  | { readonly ok: false; readonly conflict?: boolean; readonly reason: string }

/** Validate and atomically add one unreserved calendar window (pruning expired windows). */
export function addUnreservedWindow(
  stateDir: string,
  raw: unknown,
  now: Date = new Date(),
): AddWindowResult {
  const parsed = parseCreateUnreservedWindow(raw, now)
  if (!parsed.ok) return parsed
  const active = readUnreservedWindows(stateDir, { now, includeExpired: false })
  if (active.some((existing) => existing.id === parsed.value.id)) {
    return {
      ok: false,
      conflict: true,
      reason: `unreserved window "${parsed.value.id}" already exists`,
    }
  }
  const next = [...active, parsed.value].sort(
    (left, right) => Date.parse(left.start) - Date.parse(right.start),
  )
  writeUnreservedWindows(stateDir, next)
  return { ok: true, window: parsed.value }
}

/** Remove an unreserved calendar window by ID, pruning expired entries alongside. */
export function removeUnreservedWindow(
  stateDir: string,
  id: string,
  now: Date = new Date(),
): { readonly removed: boolean } {
  const existing = readUnreservedWindows(stateDir, { now, includeExpired: true })
  const found = existing.some((window) => window.id === id)
  if (!found) return { removed: false }
  const nowMs = now.getTime()
  const remaining = existing.filter(
    (window) => window.id !== id && Date.parse(window.end) > nowMs,
  )
  writeUnreservedWindows(stateDir, remaining)
  return { removed: true }
}
