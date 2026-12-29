/**
 * General per-subscription and per-pool `fiveHourMax` validation and resolution (SRQ-QTP-031).
 *
 * Accepts either subscription-wide entries (`"claude": 0.13`) or pool-specific entries
 * (`"google/gemini": 0.25`) in `(0, 1]`, falling back to legacy `batchRooms` entries when
 * no general `fiveHourMax` override matches.
 */

import type { BatchRoomConfig } from "./config.js"
import { isValidSubscriptionId } from "./quota-store.js"

/** Valid model pool identifier inside a `"<subscription>/<pool>"` fiveHourMax key. */
const POOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** Validation outcome for a `fiveHourMax` value or map. */
export type FiveHourMaxValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string }

/** Validate one numeric `fiveHourMax` share in `(0, 1]`. */
export function validateFiveHourMaxValue(
  value: unknown,
  label: string,
): FiveHourMaxValidationResult<number> {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    return {
      ok: false,
      reason: `fiveHourMax for "${label}" must be a finite number greater than 0 and at most 1, got ${String(value)}`,
    }
  }
  return { ok: true, value }
}

/** Validate a `"<subscription>"` or `"<subscription>/<pool>"` key in `config.fiveHourMax`. */
export function isValidFiveHourMaxKey(key: string): boolean {
  const slashIndex = key.indexOf("/")
  if (slashIndex === -1) return isValidSubscriptionId(key)
  if (key.indexOf("/", slashIndex + 1) !== -1) return false
  const subscription = key.slice(0, slashIndex)
  const pool = key.slice(slashIndex + 1)
  return isValidSubscriptionId(subscription) && POOL_NAME_PATTERN.test(pool)
}

/** Validate the optional top-level `fiveHourMax` configuration object fail-closed at startup. */
export function validateFiveHourMaxMap(
  raw: unknown,
): FiveHourMaxValidationResult<Record<string, number>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "fiveHourMax must be an object mapping subscription or subscription/pool to (0, 1]" }
  }
  const validated: Record<string, number> = {}
  for (const [key, rawValue] of Object.entries(raw)) {
    if (!isValidFiveHourMaxKey(key)) {
      return {
        ok: false,
        reason: `fiveHourMax key ${JSON.stringify(key)} is invalid; expected "<subscription>" or "<subscription>/<pool>"`,
      }
    }
    const checked = validateFiveHourMaxValue(rawValue, key)
    if (!checked.ok) return checked
    validated[key] = checked.value
  }
  return { ok: true, value: validated }
}

/** Resolve `fiveHourMax` from an explicit map (`<subId>/<pool>` takes precedence over `<subId>`). */
export function resolveFiveHourMaxFromMap(
  map: Readonly<Record<string, number>> | undefined,
  subscriptionId: string,
  pool: string,
): number | undefined {
  if (!map) return undefined
  const poolKey = `${subscriptionId}/${pool}`
  const exactPool = map[poolKey]
  if (exactPool !== undefined) return exactPool
  const lowerPool = map[`${subscriptionId}/${pool.toLowerCase()}`]
  if (lowerPool !== undefined) return lowerPool
  return map[subscriptionId]
}

/**
 * Resolve the effective `fiveHourMax` for `(subscriptionId, pool)` across `config.fiveHourMax`
 * and legacy `config.batchRooms` (SRQ-QTP-018, SRQ-QTP-031).
 */
export function resolveFiveHourMax(
  config: {
    readonly fiveHourMax?: Readonly<Record<string, number>>
    readonly batchRooms?: Readonly<Record<string, BatchRoomConfig>>
  },
  subscriptionId: string,
  pool: string,
): number | undefined {
  const explicit = resolveFiveHourMaxFromMap(config.fiveHourMax, subscriptionId, pool)
  if (explicit !== undefined) return explicit
  const batchRoom = config.batchRooms?.[subscriptionId]
  if (batchRoom !== undefined && batchRoom.room === pool) {
    return batchRoom.fiveHourMax
  }
  return undefined
}
