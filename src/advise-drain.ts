/**
 * Weekly drain start timing calculator (`drainStartAt` and `drainNow`) for subscription
 * advice candidates (SRQ-QTP-030).
 *
 * Computes the latest UTC timestamp before weekly reset at which draining a positive
 * expiring weekly share must start so it fits within remaining five-hour windows capped by
 * `fiveHourMax` per five-hour window (accounting for live `5h` remaining weekly-equivalent
 * capacity when the `5h` clock is active, or fresh `fiveHourMax` windows when idle).
 */

import {
  HOURS_PER_FIVE_HOUR_WINDOW,
  type AdviceBurnSummary,
  type AdviceWindowSummary,
} from "./advise-types.js"

/** Duration of one 5-hour window in milliseconds. */
const FIVE_HOURS_MS = HOURS_PER_FIVE_HOUR_WINDOW * 3_600_000

/** Floating-point tolerance preventing off-by-one window counts on exact multiples (e.g. 0.26 / 0.13). */
const DRAIN_EPSILON = 1e-9

/** Weekly drain start advice attached to an eligible pool candidate (SRQ-QTP-030). */
export type AdviceDrainSummary =
  | {
      readonly status: "known"
      readonly drainStartAt: string
      readonly drainNow: boolean
      readonly latched?: boolean
      readonly expiringShare: number
      readonly fiveHourMax: number
      readonly windowsNeeded: number
      readonly remainingCapacity: number
      readonly reason: string
    }
  | {
      readonly status: "unknown"
      readonly reason: string
    }

/** Inputs required to compute weekly drain start timing for one eligible pool. */
export interface DrainAdviceInput {
  readonly nowMs: number
  readonly week?: AdviceWindowSummary
  readonly fiveHour?: AdviceWindowSummary
  readonly fiveHourMax?: number
  readonly burn?: AdviceBurnSummary
  /** Earlier `drainStartAt` latched for this weekly window so drainNow holds until reset or 0% left. */
  readonly latchedDrainStartAt?: string
}

/**
 * Compute `drainStartAt` and `drainNow` for an eligible pool (SRQ-QTP-030).
 *
 * Returns `{ status: "unknown", reason }` naming the missing field whenever a current weekly
 * window, known weekly reset time, or valid configured `fiveHourMax` is absent.
 */
export function computeDrainAdvice(input: DrainAdviceInput): AdviceDrainSummary {
  const { nowMs, week, fiveHour, fiveHourMax, burn } = input
  if (week === undefined) {
    return { status: "unknown", reason: "missing current weekly window" }
  }
  if (week.idle || week.resetAt === undefined) {
    return { status: "unknown", reason: "missing weekly reset time" }
  }
  const weekResetMs = Date.parse(week.resetAt)
  if (Number.isNaN(weekResetMs)) {
    return { status: "unknown", reason: "missing weekly reset time" }
  }
  if (fiveHourMax === undefined || !Number.isFinite(fiveHourMax) || fiveHourMax <= 0 || fiveHourMax > 1) {
    return { status: "unknown", reason: "missing configured fiveHourMax" }
  }

  const weekShare = Math.max(0, Math.min(1, week.shareLeft))
  const rawExpiring =
    burn !== undefined && burn.state === "known" && burn.projectedUnusedAtReset !== undefined
      ? burn.projectedUnusedAtReset
      : weekShare
  const expiringShare = roundSix(Math.max(0, Math.min(weekShare, rawExpiring)))

  const isFiveHourActive =
    fiveHour !== undefined &&
    !fiveHour.idle &&
    fiveHour.resetAt !== undefined &&
    !Number.isNaN(Date.parse(fiveHour.resetAt)) &&
    Date.parse(fiveHour.resetAt) > nowMs

  const remainingCapacity = computeRemainingCapacity(
    nowMs,
    weekResetMs,
    fiveHourMax,
    isFiveHourActive ? fiveHour : undefined,
  )

  // Hold drainNow=true once latched for this weekly window until reset or weekly quota reaches zero.
  if (
    input.latchedDrainStartAt !== undefined &&
    weekShare > DRAIN_EPSILON &&
    nowMs < weekResetMs
  ) {
    const windowsNeeded =
      expiringShare > DRAIN_EPSILON
        ? Math.max(1, Math.ceil((expiringShare - DRAIN_EPSILON) / fiveHourMax))
        : 0
    return {
      status: "known",
      drainStartAt: input.latchedDrainStartAt,
      drainNow: true,
      latched: true,
      expiringShare,
      fiveHourMax,
      windowsNeeded,
      remainingCapacity: roundSix(remainingCapacity),
      reason: `drain now (latched until weekly reset): ${Math.round(weekShare * 100)}% week left`,
    }
  }

  if (expiringShare <= DRAIN_EPSILON) {
    return {
      status: "known",
      drainStartAt: new Date(weekResetMs).toISOString(),
      drainNow: false,
      expiringShare: 0,
      fiveHourMax,
      windowsNeeded: 0,
      remainingCapacity: roundSix(remainingCapacity),
      reason: "no expiring weekly share projected before reset",
    }
  }

  const windowsNeeded = Math.max(1, Math.ceil((expiringShare - DRAIN_EPSILON) / fiveHourMax))
  const idealStartMs = weekResetMs - windowsNeeded * FIVE_HOURS_MS
  const expiringPct = Math.round(expiringShare * 100)

  if (!isFiveHourActive) {
    const drainNow = nowMs >= idealStartMs
    const drainStartAt = new Date(idealStartMs).toISOString()
    return {
      status: "known",
      drainStartAt,
      drainNow,
      expiringShare,
      fiveHourMax,
      windowsNeeded,
      remainingCapacity: roundSix(remainingCapacity),
      reason: drainNow
        ? `drain now: ${expiringPct}% expiring needs ${windowsNeeded}x 5h window(s) before weekly reset`
        : `${expiringPct}% expiring needs ${windowsNeeded}x 5h window(s); start draining by ${drainStartAt}`,
    }
  }

  const fiveHourResetMs = Date.parse(fiveHour!.resetAt!)
  const afterResetMs = Math.max(0, weekResetMs - fiveHourResetMs)
  const futureWindows = Math.floor(afterResetMs / FIVE_HOURS_MS)
  const futureCapacity = futureWindows * fiveHourMax

  if (futureCapacity + DRAIN_EPSILON >= expiringShare) {
    const drainStartAt = new Date(idealStartMs).toISOString()
    return {
      status: "known",
      drainStartAt,
      drainNow: false,
      expiringShare,
      fiveHourMax,
      windowsNeeded,
      remainingCapacity: roundSix(remainingCapacity),
      reason: `${expiringPct}% expiring fits in ${windowsNeeded}x 5h window(s) after active 5h reset; start draining by ${drainStartAt}`,
    }
  }

  const activeWindowStartMs = Math.min(nowMs, fiveHourResetMs - FIVE_HOURS_MS)
  const drainStartAt = new Date(activeWindowStartMs).toISOString()
  const overdue = remainingCapacity + DRAIN_EPSILON < expiringShare
  return {
    status: "known",
    drainStartAt,
    drainNow: true,
    expiringShare,
    fiveHourMax,
    windowsNeeded,
    remainingCapacity: roundSix(remainingCapacity),
    reason: overdue
      ? `drain now (overdue): ${expiringPct}% expiring exceeds remaining capacity (${Math.round(remainingCapacity * 100)}%) before weekly reset`
      : `drain now: active 5h window is needed to drain ${expiringPct}% expiring before weekly reset`,
  }
}

function computeRemainingCapacity(
  nowMs: number,
  weekResetMs: number,
  fiveHourMax: number,
  activeFiveHour: AdviceWindowSummary | undefined,
): number {
  if (activeFiveHour === undefined || activeFiveHour.resetAt === undefined) {
    const idleWindows = Math.floor(Math.max(0, weekResetMs - nowMs) / FIVE_HOURS_MS)
    return idleWindows * fiveHourMax
  }
  const fiveHourResetMs = Date.parse(activeFiveHour.resetAt)
  const currentWindowCap = Math.max(0, Math.min(1, activeFiveHour.shareLeft)) * fiveHourMax
  const futureWindows = Math.floor(Math.max(0, weekResetMs - fiveHourResetMs) / FIVE_HOURS_MS)
  return currentWindowCap + futureWindows * fiveHourMax
}

function roundSix(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}
