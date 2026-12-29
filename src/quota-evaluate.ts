/**
 * Staleness and reset-boundary evaluation for persisted provider quota snapshots
 * (SRQ-QTP-008, SRQ-QTP-022).
 *
 * Refuses to present stale or past-reset numbers as live: snapshots older than `maxAgeMs`
 * mark the whole subscription unknown, while individual windows whose `resetAt <= nowMs`
 * become unknown without hiding still-valid sibling windows (for example, a weekly window
 * remains known after a 5-hour window resets while idle).
 */

import type { BatchRoomConfig } from "./config.js"
import type { LimitsSubscription, LimitsWindow } from "./limits.js"
import type { StoredQuotaSnapshot } from "./quota-store.js"

/** Default maximum age of a reported snapshot before GET /limits marks it unknown (24 hours). */
export const DEFAULT_REPORTED_QUOTA_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Evaluate a stored snapshot at `nowMs` into the `GET /limits` subscription representation. */
export function evaluateQuotaSnapshot(
  snapshot: StoredQuotaSnapshot,
  nowMs: number,
  options: {
    readonly maxAgeMs?: number
    readonly batchRoom?: BatchRoomConfig
    readonly resolveFiveHourMax?: (pool: string) => number | undefined
  } = {},
): LimitsSubscription {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_REPORTED_QUOTA_MAX_AGE_MS
  const readMs = Date.parse(snapshot.readAt)
  const ageMs = nowMs - readMs
  if (Number.isNaN(readMs) || ageMs > maxAgeMs) {
    const maxHours = Math.round((maxAgeMs / 3_600_000) * 10) / 10
    return {
      id: snapshot.subscription,
      label: snapshot.label,
      state: "unknown",
      source: snapshot.source,
      ...(snapshot.sourceMachine ? { sourceMachine: snapshot.sourceMachine } : {}),
      reason: `last reported quota from "${snapshot.source}" at ${snapshot.readAt} is older than ${maxHours}h`,
      windows: [],
    }
  }

  const batchRoom = options.batchRoom
  const windows: LimitsWindow[] = snapshot.windows.map((window) => {
    const id = `${window.model}:${window.window}`
    const resetMs = window.resetAt !== undefined ? Date.parse(window.resetAt) : undefined
    if (resetMs !== undefined && !Number.isNaN(resetMs) && resetMs <= nowMs) {
      return {
        id,
        model: window.model,
        window: window.window,
        state: "unknown",
        reason: `last reported window from "${snapshot.source}" at ${snapshot.readAt} preceded its reset at ${window.resetAt}`,
        resetAt: window.resetAt,
        readAt: snapshot.readAt,
      }
    }
    const clampedShare = Math.max(0, Math.min(1, window.shareLeft))
    const resolvedFiveHourMax =
      window.window === "5h"
        ? (options.resolveFiveHourMax?.(window.model) ??
          (batchRoom !== undefined && id === `${batchRoom.room}:5h` ? batchRoom.fiveHourMax : undefined))
        : undefined
    return {
      id,
      model: window.model,
      window: window.window,
      state: "known",
      shareLeft: clampedShare,
      ...(window.used !== undefined ? { used: window.used } : {}),
      ...(window.left !== undefined ? { left: window.left } : {}),
      ...(window.total !== undefined ? { total: window.total } : {}),
      ...(window.status !== undefined ? { status: window.status } : {}),
      ...(resolvedFiveHourMax !== undefined
        ? {
            fiveHourMax: resolvedFiveHourMax,
            weeklyEquivalentLeft: clampedShare * resolvedFiveHourMax,
          }
        : {}),
      ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}),
      readAt: snapshot.readAt,
    }
  })

  const anyKnown = windows.some((window) => window.state === "known")
  if (!anyKnown) {
    return {
      id: snapshot.subscription,
      label: snapshot.label,
      state: "unknown",
      source: snapshot.source,
      ...(snapshot.sourceMachine ? { sourceMachine: snapshot.sourceMachine } : {}),
      reason:
        windows[0]?.reason ??
        `all reported windows from "${snapshot.source}" at ${snapshot.readAt} have expired`,
      windows,
    }
  }

  return {
    id: snapshot.subscription,
    label: snapshot.label,
    state: "known",
    source: snapshot.source,
    ...(snapshot.sourceMachine ? { sourceMachine: snapshot.sourceMachine } : {}),
    ...(snapshot.note ? { note: snapshot.note } : {}),
    windows,
  }
}
