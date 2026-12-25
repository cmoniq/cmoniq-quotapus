/**
 * Persistent dismissal store for manual-task subscription advice nudges (SRQ-QTP-025).
 *
 * Allows a user to snooze in-chat subscription-switch nudges (for a specific subscription/pool
 * or all nudges via `"*"`) until an explicit expiry timestamp. Stored atomically under
 * `<stateDir>/quota-advice-dismissals.json` with mode `0600` and pruned automatically on read.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isValidSubscriptionId } from "./quota-store.js"

/** Filename storing active nudge dismissals inside `stateDir`. */
export const ADVISE_DISMISSALS_FILENAME = "quota-advice-dismissals.json"

/** Wildcard subscription target dismissing all subscription-switch nudges until expiry. */
export const DISMISS_ALL_TARGET = "*"

/** Default snooze duration in hours when no `--for` or `--until` is specified. */
export const DEFAULT_DISMISS_HOURS = 4

/** Maximum permitted snooze duration in hours (7 days). */
export const MAX_DISMISS_HOURS = 168

/** Minimum permitted snooze duration in hours (6 minutes). */
export const MIN_DISMISS_HOURS = 0.1

/** Allowed JSON payload keys on `POST /v1/advise/dismiss`. */
const ALLOWED_DISMISS_KEYS = new Set(["subscription", "pool", "until", "forHours"])

/** Pattern for valid model pool identifiers inside a dismissal. */
const POOL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** One persisted active dismissal of a quota-advice switch nudge. */
export interface AdviceDismissal {
  readonly subscription: string
  readonly pool?: string
  readonly until: string
  readonly dismissedAt: string
}

/** Input payload for adding a dismissal. */
export interface AddAdviceDismissalInput {
  readonly subscription?: string
  readonly pool?: string
  readonly until?: string
  readonly forHours?: number
}

/** Result of adding a dismissal. */
export type AddAdviceDismissalResult =
  | {
      readonly ok: true
      readonly dismissal: AdviceDismissal
      readonly active: readonly AdviceDismissal[]
    }
  | { readonly ok: false; readonly reason: string }

/** Path to the dismissals file inside `stateDir`. */
export function adviseDismissalsPath(stateDir: string): string {
  return join(stateDir, ADVISE_DISMISSALS_FILENAME)
}

/** Parse a human snooze duration such as `30m`, `4h`, `1d`, or plain hours (`4`). */
export function parseDismissDurationHours(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0) return undefined
  const minMatch = /^(\d+(?:\.\d+)?)m$/.exec(trimmed)
  if (minMatch) return validateHours(Number(minMatch[1]) / 60)
  const hourMatch = /^(\d+(?:\.\d+)?)h?$/.exec(trimmed)
  if (hourMatch) return validateHours(Number(hourMatch[1]))
  const dayMatch = /^(\d+(?:\.\d+)?)d$/.exec(trimmed)
  if (dayMatch) return validateHours(Number(dayMatch[1]) * 24)
  return undefined
}

function validateHours(value: number): number | undefined {
  if (!Number.isFinite(value) || value < MIN_DISMISS_HOURS || value > MAX_DISMISS_HOURS) {
    return undefined
  }
  return value
}

/** Read all non-expired dismissals from `stateDir`. */
export function readActiveDismissals(
  stateDir: string,
  now: Date = new Date(),
): AdviceDismissal[] {
  const path = adviseDismissalsPath(stateDir)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const nowMs = now.getTime()
  const active: AdviceDismissal[] = []
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Partial<AdviceDismissal>
    if (typeof rec.subscription !== "string" || typeof rec.until !== "string") continue
    const untilMs = Date.parse(rec.until)
    if (Number.isNaN(untilMs) || untilMs <= nowMs) continue
    active.push({
      subscription: rec.subscription,
      ...(typeof rec.pool === "string" && rec.pool.length > 0 ? { pool: rec.pool } : {}),
      until: new Date(untilMs).toISOString(),
      dismissedAt:
        typeof rec.dismissedAt === "string" && !Number.isNaN(Date.parse(rec.dismissedAt))
          ? rec.dismissedAt
          : now.toISOString(),
    })
  }
  return active
}

/** Validate and persist a dismissal atomically, replacing any prior entry for the same target. */
export function addAdviceDismissal(
  stateDir: string,
  rawInput: unknown,
  now: Date = new Date(),
): AddAdviceDismissalResult {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { ok: false, reason: "dismiss payload must be a JSON object" }
  }
  const obj = rawInput as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DISMISS_KEYS.has(key)) {
      return {
        ok: false,
        reason: `unknown dismissal field ${JSON.stringify(key)}; allowed: ${[...ALLOWED_DISMISS_KEYS].join(", ")}`,
      }
    }
  }

  let subscription = DISMISS_ALL_TARGET
  if (obj.subscription !== undefined) {
    if (typeof obj.subscription !== "string") {
      return { ok: false, reason: "subscription must be a string" }
    }
    const trimmed = obj.subscription.trim()
    if (trimmed !== DISMISS_ALL_TARGET && !isValidSubscriptionId(trimmed)) {
      return {
        ok: false,
        reason: `invalid subscription ${JSON.stringify(obj.subscription)}; expected "*" or lowercase id [a-z0-9._-]`,
      }
    }
    subscription = trimmed
  }

  let pool: string | undefined
  if (obj.pool !== undefined) {
    if (typeof obj.pool !== "string" || !POOL_ID_PATTERN.test(obj.pool.trim())) {
      return { ok: false, reason: `invalid pool ${JSON.stringify(obj.pool)}` }
    }
    if (subscription === DISMISS_ALL_TARGET) {
      return { ok: false, reason: "pool requires an explicit subscription id" }
    }
    pool = obj.pool.trim()
  }

  if (obj.until !== undefined && obj.forHours !== undefined) {
    return { ok: false, reason: "specify either until or forHours, not both" }
  }

  const nowMs = now.getTime()
  let untilMs: number
  if (obj.until !== undefined) {
    if (typeof obj.until !== "string" || obj.until.trim().length === 0) {
      return { ok: false, reason: "until must be an ISO-8601 timestamp with timezone" }
    }
    const parsedMs = Date.parse(obj.until.trim())
    if (Number.isNaN(parsedMs)) {
      return { ok: false, reason: `invalid until timestamp ${JSON.stringify(obj.until)}` }
    }
    if (parsedMs <= nowMs) {
      return { ok: false, reason: `until timestamp must be in the future: ${obj.until}` }
    }
    if (parsedMs - nowMs > MAX_DISMISS_HOURS * 3_600_000) {
      return { ok: false, reason: `until exceeds maximum snooze horizon of ${MAX_DISMISS_HOURS} hours` }
    }
    untilMs = parsedMs
  } else {
    let hours = DEFAULT_DISMISS_HOURS
    if (obj.forHours !== undefined) {
      if (typeof obj.forHours !== "number" || validateHours(obj.forHours) === undefined) {
        return {
          ok: false,
          reason: `forHours must be a number between ${MIN_DISMISS_HOURS} and ${MAX_DISMISS_HOURS}`,
        }
      }
      hours = obj.forHours
    }
    untilMs = nowMs + Math.round(hours * 3_600_000)
  }

  const dismissal: AdviceDismissal = {
    subscription,
    ...(pool !== undefined ? { pool } : {}),
    until: new Date(untilMs).toISOString(),
    dismissedAt: now.toISOString(),
  }

  const existing = readActiveDismissals(stateDir, now).filter(
    (entry) => !(entry.subscription === dismissal.subscription && entry.pool === dismissal.pool),
  )
  const active = [...existing, dismissal]
  writeDismissalsAtomically(stateDir, active)
  return { ok: true, dismissal, active }
}

/** Clear all dismissals, or only those matching `subscription` (and optional `pool`). */
export function clearAdviceDismissals(
  stateDir: string,
  filter: { readonly subscription?: string; readonly pool?: string } = {},
  now: Date = new Date(),
): { readonly removed: number; readonly active: readonly AdviceDismissal[] } {
  const existing = readActiveDismissals(stateDir, now)
  const kept =
    filter.subscription === undefined
      ? []
      : existing.filter((entry) => {
          if (entry.subscription !== filter.subscription) return true
          if (filter.pool !== undefined && entry.pool !== filter.pool) return true
          return false
        })
  const removed = existing.length - kept.length
  if (removed > 0 || existsSync(adviseDismissalsPath(stateDir))) {
    writeDismissalsAtomically(stateDir, kept)
  }
  return { removed, active: kept }
}

/** Whether a candidate `(subscription, pool)` is currently covered by an active dismissal. */
export function isCandidateDismissed(
  candidate: { readonly subscription: string; readonly pool: string },
  dismissals: readonly AdviceDismissal[] | undefined,
  nowMs: number,
): boolean {
  if (!dismissals || dismissals.length === 0) return false
  return dismissals.some((entry) => {
    const untilMs = Date.parse(entry.until)
    if (Number.isNaN(untilMs) || untilMs <= nowMs) return false
    if (entry.subscription === DISMISS_ALL_TARGET) return true
    if (entry.subscription !== candidate.subscription) return false
    return entry.pool === undefined || entry.pool === candidate.pool
  })
}

function writeDismissalsAtomically(stateDir: string, entries: readonly AdviceDismissal[]): void {
  const path = adviseDismissalsPath(stateDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}
