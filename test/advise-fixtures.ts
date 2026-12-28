/**
 * The fixtures of the tests of the advisor of quotapus (SRQ-QTP-024).
 *
 * The pools of the fixtures are invented: they carry the share left and the moments of the
 * reset of a window, never the key of a subscription. Every moment of a fixture is
 * relative to one moment of the tests, so a test reads the room left of a pool that
 * resets in a known number of hours.
 */

import type { LimitsSubscription } from "../src/limits.js"

/** The moment the tests read the room left from. */
export const BASE_NOW = new Date("2026-12-25T14:44:25.000Z")

/** The moment the tests read the room left from, as the server writes it. */
export const BASE_ISO = BASE_NOW.toISOString()

/** The moment `hours` hours after the moment of the tests, as the server writes it. */
export function hoursFromBase(hours: number): string {
  return new Date(BASE_NOW.getTime() + Math.round(hours * 3_600_000)).toISOString()
}

/** A subscription whose pools carry the room left of the tests. */
export function makePoolSubscription(params: {
  id: string
  label: string
  source?: string
  note?: string
  pools: ReadonlyArray<{
    model: string
    weekShare?: number
    weekResetHours?: number
    fiveHourShare?: number
    fiveHourResetHours?: number
    fiveHourIdle?: boolean
    fiveHourUnknownReason?: string
  }>
}): LimitsSubscription {
  const windows: LimitsSubscription["windows"][number][] = []
  for (const pool of params.pools) {
    if (pool.weekShare !== undefined) {
      windows.push({
        id: `${pool.model}:week`,
        model: pool.model,
        window: "week",
        state: "known",
        shareLeft: pool.weekShare,
        ...(pool.weekResetHours !== undefined ? { resetAt: hoursFromBase(pool.weekResetHours) } : {}),
        readAt: BASE_ISO,
      })
    }
    if (pool.fiveHourUnknownReason !== undefined) {
      windows.push({
        id: `${pool.model}:5h`,
        model: pool.model,
        window: "5h",
        state: "unknown",
        reason: pool.fiveHourUnknownReason,
        readAt: BASE_ISO,
      })
    } else if (pool.fiveHourShare !== undefined) {
      windows.push({
        id: `${pool.model}:5h`,
        model: pool.model,
        window: "5h",
        state: "known",
        shareLeft: pool.fiveHourShare,
        ...(!pool.fiveHourIdle && pool.fiveHourResetHours !== undefined
          ? { resetAt: hoursFromBase(pool.fiveHourResetHours) }
          : {}),
        readAt: BASE_ISO,
      })
    }
  }
  return {
    id: params.id,
    label: params.label,
    state: "known",
    ...(params.source ? { source: params.source } : {}),
    ...(params.note ? { note: params.note } : {}),
    windows,
  }
}
