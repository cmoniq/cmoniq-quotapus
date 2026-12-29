/**
 * Manual-task subscription advisor for quotapus Free Core (SRQ-QTP-024).
 *
 * Ranks eligible subscription model pools so developers burn quota that is about to expire
 * before touching freshly reset subscriptions or starting untouched idle 5-hour clocks.
 * Pure, deterministic, and transitive: takes a `LimitsAnswer` and never performs I/O.
 */

import { computeDrainAdvice, type AdviceDrainSummary } from "./advise-drain.js"
import { findMatchingDrainLatch, type DrainLatchEntry } from "./advise-drain-latch.js"
import {
  checkPoolEligibility,
  groupWindowsByPool,
  isStaleSubscription,
} from "./advise-eligibility.js"
import { buildCandidateReason, describeExhaustedWindow } from "./advise-report.js"
import { resolveFiveHourMaxFromMap } from "./five-hour-max.js"
import { defaultSubscriptionLabel } from "./quota-store.js"
import {
  ADVISE_STRATEGY,
  HOURS_PER_DAY,
  HOURS_PER_FIVE_HOUR_WINDOW,
  HOURS_PER_WEEK,
  MIN_PRESSURE_HOURS,
  NON_CODING_POOLS,
  periodHoursOfWindow,
  type AdviceAnswer,
  type AdviceBurnSummary,
  type AdviceCandidate,
  type AdviceExclusion,
  type AdviceExclusionKind,
  type AdviceWindowSummary,
  type AdviseOptions,
} from "./advise-types.js"
import type { LimitsAnswer, LimitsSubscription, LimitsWindow } from "./limits.js"
import {
  analyzeQuotaHistory,
  computePaceAdjustedPressure,
  indexWeeklyBurnAnalytics,
  toAdviceBurnSummary,
  type QuotaPoolAnalytics,
} from "./quota-analytics.js"
import { formatBurnAdviceClause } from "./quota-analytics-report.js"

export {
  ADVISE_STRATEGY,
  HOURS_PER_DAY,
  HOURS_PER_FIVE_HOUR_WINDOW,
  HOURS_PER_WEEK,
  MIN_PRESSURE_HOURS,
  NON_CODING_POOLS,
  computeDrainAdvice,
  periodHoursOfWindow,
}
export type {
  AdviceAnswer,
  AdviceBurnSummary,
  AdviceCandidate,
  AdviceDrainSummary,
  AdviceExclusion,
  AdviceExclusionKind,
  AdviceWindowSummary,
  AdviseOptions,
}

/** Threshold below which two floating-point urgencies are treated as equal for tie-breaking. */
const URGENCY_TIE_EPSILON = 1e-12

/** Internal candidate before final rank assignment. */
interface ScoredCandidate extends Omit<AdviceCandidate, "rank"> {
  readonly fiveHourResetMs: number
  readonly paceAdjusted: boolean
}

/**
 * Advise which subscription model pools to use right now for manual tasks.
 *
 * Strategy (`weekly-pressure-first`):
 * 1. Exclude unknown, rate-limited, stale/past-reset, exhausted (`shareLeft <= 0`), and
 *    non-coding media pools (unless `includeAllPools` is true).
 * 2. Rank eligible pools by highest weekly expiration pressure (`weeklyShareLeft /
 *    hoursUntilWeeklyReset`), falling back to longest active window urgency when a pool
 *    reports no weekly window.
 * 3. Break equal-pressure ties by preferring active 5-hour timers over `window idle`,
 *    soonest active 5-hour reset, higher usable share, then subscription and pool names.
 */
export function adviseSubscriptions(
  limits: LimitsAnswer,
  options: AdviseOptions = {},
): AdviceAnswer {
  const parsedReadAtMs = Date.parse(limits.readAt)
  const nowMs = options.now
    ? options.now.getTime()
    : Number.isNaN(parsedReadAtMs)
      ? Date.now()
      : parsedReadAtMs
  const includeAllPools = options.includeAllPools === true
  const requestedSubscriptions = normalizeRequestedSubscriptions(options)
  const filterSet = requestedSubscriptions ? new Set(requestedSubscriptions) : undefined
  const subscriptionFilter =
    requestedSubscriptions?.length === 1 ? requestedSubscriptions[0] : undefined
  const resolvePoolFiveHourMax = (subscriptionId: string, pool: string): number | undefined =>
    options.resolveFiveHourMax?.(subscriptionId, pool) ??
    resolveFiveHourMaxFromMap(options.fiveHourMax, subscriptionId, pool)

  const weeklyAnalytics =
    options.history && options.history.length > 0
      ? indexWeeklyBurnAnalytics(analyzeQuotaHistory(options.history, { now: new Date(nowMs) }))
      : undefined

  const scored: ScoredCandidate[] = []
  const excluded: AdviceExclusion[] = []
  const seenIds = new Set<string>()
  for (const subscription of limits.subscriptions) {
    if (filterSet !== undefined && !filterSet.has(subscription.id)) continue
    seenIds.add(subscription.id)
    evaluateSubscription(
      subscription,
      nowMs,
      includeAllPools,
      weeklyAnalytics,
      resolvePoolFiveHourMax,
      options.drainLatches,
      scored,
      excluded,
    )
  }
  if (requestedSubscriptions !== undefined) {
    for (const id of requestedSubscriptions) {
      if (seenIds.has(id)) continue
      excluded.push({
        subscription: id,
        label: defaultSubscriptionLabel(id),
        kind: "unknown",
        reason: `no quota reading reported for subscription "${id}"`,
      })
    }
  }

  scored.sort(compareCandidates)
  const anyPaceAdjusted = scored.some((candidate) => candidate.paceAdjusted)
  const recommended: AdviceCandidate[] = scored.map((candidate, index) => {
    const { fiveHourResetMs: _ignoredReset, paceAdjusted: _ignoredPace, ...publicFields } = candidate
    return { rank: index + 1, ...publicFields }
  })

  const activeDismissals =
    options.dismissals?.filter((entry) => {
      const untilMs = Date.parse(entry.until)
      return !Number.isNaN(untilMs) && untilMs > nowMs
    }) ?? []

  return {
    readAt: limits.readAt,
    strategy: ADVISE_STRATEGY,
    ...(anyPaceAdjusted ? { paceAdjusted: true } : {}),
    includeAllPools,
    ...(subscriptionFilter !== undefined ? { subscriptionFilter } : {}),
    ...(requestedSubscriptions !== undefined ? { subscriptionsFilter: requestedSubscriptions } : {}),
    recommended,
    excluded,
    ...(activeDismissals.length > 0 ? { dismissals: activeDismissals } : {}),
  }
}

function normalizeRequestedSubscriptions(options: AdviseOptions): readonly string[] | undefined {
  const rawList: string[] = []
  if (options.subscriptions && options.subscriptions.length > 0) {
    for (const entry of options.subscriptions) {
      const trimmed = entry.trim()
      if (trimmed.length > 0) rawList.push(trimmed)
    }
  } else if (options.subscription !== undefined && options.subscription.trim().length > 0) {
    rawList.push(options.subscription.trim())
  }
  return rawList.length > 0 ? [...new Set(rawList)] : undefined
}

function evaluateSubscription(
  subscription: LimitsSubscription,
  nowMs: number,
  includeAllPools: boolean,
  weeklyAnalytics: ReadonlyMap<string, QuotaPoolAnalytics> | undefined,
  resolvePoolFiveHourMax: (subscription: string, pool: string) => number | undefined,
  drainLatches: readonly DrainLatchEntry[] | undefined,
  scored: ScoredCandidate[],
  excluded: AdviceExclusion[],
): void {
  if (subscription.state !== "known") {
    excluded.push({
      subscription: subscription.id,
      label: subscription.label,
      kind: isStaleSubscription(subscription, nowMs) ? "stale" : "unknown",
      reason: subscription.reason ?? "subscription room left is unknown",
    })
    return
  }
  if (subscription.note === "rate_limit_reached") {
    const detail = describeExhaustedWindow(subscription.windows, nowMs)
    excluded.push({
      subscription: subscription.id,
      label: subscription.label,
      kind: "rate_limited",
      reason: detail ? `rate limit reached (${detail})` : "rate limit reached",
    })
    return
  }

  const pools = groupWindowsByPool(subscription.windows)
  if (pools.size === 0) {
    excluded.push({
      subscription: subscription.id,
      label: subscription.label,
      kind: "unknown",
      reason: "no quota windows reported",
    })
    return
  }

  for (const [pool, windows] of pools) {
    if (!includeAllPools && NON_CODING_POOLS.has(pool.toLowerCase())) {
      excluded.push({
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "media_pool",
        reason: "media pool excluded by default (pass --all-pools to include)",
      })
      continue
    }
    const exclusion = checkPoolEligibility(subscription, pool, windows, nowMs)
    if (exclusion !== undefined) {
      excluded.push(exclusion)
      continue
    }
    const poolAnalytics = weeklyAnalytics?.get(`${subscription.id}\0${pool}`)
    scored.push(
      scoreEligiblePool(
        subscription,
        pool,
        windows,
        nowMs,
        poolAnalytics,
        resolvePoolFiveHourMax(subscription.id, pool),
        drainLatches,
      ),
    )
  }
}

function scoreEligiblePool(
  subscription: LimitsSubscription,
  pool: string,
  windows: readonly LimitsWindow[],
  nowMs: number,
  weeklyAnalytics?: QuotaPoolAnalytics,
  configuredFiveHourMax?: number,
  drainLatches?: readonly DrainLatchEntry[],
): ScoredCandidate {
  const summaries = windows.map((window) => summarizeWindow(window, nowMs))
  const usableShareLeft = summaries.reduce((min, summary) => Math.min(min, summary.shareLeft), 1)
  const week = summaries.find((summary) => summary.window === "week")
  const fiveHourRaw = windows.find((window) => window.window === "5h")
  const fiveHour =
    summaries.find((summary) => summary.window === "5h") ??
    summaries.find((summary) => summary.window !== "week")
  const fiveHourMax = fiveHourRaw?.fiveHourMax ?? configuredFiveHourMax

  let weeklyPressurePerHour: number | undefined
  let weeklyUrgency: number | undefined
  let paceAdjusted = false
  let primaryUrgency = 0
  if (week !== undefined && week.hoursUntilReset !== undefined) {
    weeklyPressurePerHour = week.shareLeft / Math.max(MIN_PRESSURE_HOURS, week.hoursUntilReset)
    weeklyUrgency = weeklyPressurePerHour * HOURS_PER_WEEK
    const pace = computePaceAdjustedPressure(weeklyPressurePerHour, weeklyAnalytics)
    primaryUrgency = pace.effectivePressurePerHour * HOURS_PER_WEEK
    paceAdjusted = pace.adjusted
  } else {
    const activeFallback = longestActiveWindow(summaries)
    if (activeFallback !== undefined && activeFallback.hoursUntilReset !== undefined) {
      primaryUrgency =
        (activeFallback.shareLeft / Math.max(MIN_PRESSURE_HOURS, activeFallback.hoursUntilReset)) *
        periodHoursOfWindow(activeFallback.window)
    }
  }

  const burn = weeklyAnalytics ? toAdviceBurnSummary(weeklyAnalytics) : undefined
  const weekResetMs = week?.resetAt !== undefined ? Date.parse(week.resetAt) : Number.NaN
  const matchingLatch = !Number.isNaN(weekResetMs)
    ? findMatchingDrainLatch(drainLatches, subscription.id, pool, weekResetMs)
    : undefined
  const drain = computeDrainAdvice({
    nowMs,
    ...(week !== undefined ? { week } : {}),
    ...(fiveHourRaw !== undefined && fiveHour !== undefined && fiveHour.window === "5h"
      ? { fiveHour }
      : {}),
    ...(fiveHourMax !== undefined ? { fiveHourMax } : {}),
    ...(burn !== undefined ? { burn } : {}),
    ...(matchingLatch !== undefined ? { latchedDrainStartAt: matchingLatch.drainStartAt } : {}),
  })
  const burnClause = formatBurnAdviceClause(burn)
  const baseReason = buildCandidateReason(week, fiveHour, weeklyPressurePerHour)
  const reason = burnClause ? `${baseReason} · ${burnClause}` : baseReason

  const fiveHourActive = fiveHour === undefined ? true : !fiveHour.idle
  const fiveHourResetMs =
    fiveHour !== undefined && fiveHour.resetAt !== undefined
      ? Date.parse(fiveHour.resetAt)
      : Number.POSITIVE_INFINITY

  return {
    subscription: subscription.id,
    label: subscription.label,
    pool,
    ...(subscription.source ? { source: subscription.source } : {}),
    usableShareLeft,
    ...(weeklyPressurePerHour !== undefined ? { weeklyPressurePerHour } : {}),
    ...(weeklyUrgency !== undefined ? { weeklyUrgency } : {}),
    primaryUrgency,
    fiveHourActive,
    ...(week !== undefined ? { week } : {}),
    ...(fiveHour !== undefined ? { fiveHour } : {}),
    ...(burn !== undefined ? { burn } : {}),
    drain,
    reason,
    fiveHourResetMs,
    paceAdjusted,
  }
}

function summarizeWindow(window: LimitsWindow, nowMs: number): AdviceWindowSummary {
  const shareLeft = Math.max(0, Math.min(1, window.shareLeft ?? 0))
  if (window.resetAt === undefined) {
    return { window: window.window, shareLeft, idle: true }
  }
  const hoursUntilReset = Math.max(0, (Date.parse(window.resetAt) - nowMs) / 3_600_000)
  return { window: window.window, shareLeft, resetAt: window.resetAt, hoursUntilReset, idle: false }
}

function longestActiveWindow(
  summaries: readonly AdviceWindowSummary[],
): AdviceWindowSummary | undefined {
  let chosen: AdviceWindowSummary | undefined
  let chosenPeriod = -1
  for (const summary of summaries) {
    if (summary.idle || summary.hoursUntilReset === undefined) continue
    const period = periodHoursOfWindow(summary.window)
    if (period > chosenPeriod) {
      chosen = summary
      chosenPeriod = period
    }
  }
  return chosen
}

function compareCandidates(left: ScoredCandidate, right: ScoredCandidate): number {
  const urgencyDiff = right.primaryUrgency - left.primaryUrgency
  if (Math.abs(urgencyDiff) > URGENCY_TIE_EPSILON) return urgencyDiff
  if (left.fiveHourActive !== right.fiveHourActive) return left.fiveHourActive ? -1 : 1
  if (left.fiveHourResetMs !== right.fiveHourResetMs) return left.fiveHourResetMs - right.fiveHourResetMs
  const shareDiff = right.usableShareLeft - left.usableShareLeft
  if (Math.abs(shareDiff) > URGENCY_TIE_EPSILON) return shareDiff
  const subDiff = left.subscription.localeCompare(right.subscription)
  return subDiff !== 0 ? subDiff : left.pool.localeCompare(right.pool)
}
