/**
 * Manual-task subscription advisor for quotapus Free Core (SRQ-QTP-024).
 *
 * Ranks eligible subscription model pools so developers burn quota that is about to expire
 * before touching freshly reset subscriptions or starting untouched idle 5-hour clocks.
 * Pure, deterministic, and transitive: takes a `LimitsAnswer` and never performs I/O.
 */

import type { AdviceDismissal } from "./advise-dismiss-store.js"
import {
  buildCandidateReason,
  describeExhaustedWindow,
  formatResetSuffix,
} from "./advise-report.js"
import type { LimitsAnswer, LimitsSubscription, LimitsWindow } from "./limits.js"

/** Identifier of the default weekly-pressure-first ranking strategy. */
export const ADVISE_STRATEGY = "weekly-pressure-first" as const

/** Standard length of a weekly quota window in hours. */
export const HOURS_PER_WEEK = 168

/** Standard length of a 5-hour quota window in hours. */
export const HOURS_PER_FIVE_HOUR_WINDOW = 5

/** Standard length of a daily quota window in hours. */
export const HOURS_PER_DAY = 24

/** Minimum remaining-hours denominator (1 minute) preventing division spikes near reset. */
export const MIN_PRESSURE_HOURS = 1 / 60

/** Threshold below which two floating-point urgencies are treated as equal for tie-breaking. */
const URGENCY_TIE_EPSILON = 1e-12

/** Non-coding media model pools excluded from manual advice unless `--all-pools` is requested. */
export const NON_CODING_POOLS: ReadonlySet<string> = new Set([
  "video",
  "image",
  "audio",
  "speech",
  "music",
])

/** Normalized summary of one window contributing to an advised pool. */
export interface AdviceWindowSummary {
  readonly window: string
  readonly shareLeft: number
  readonly resetAt?: string
  readonly hoursUntilReset?: number
  readonly idle: boolean
}

/** One eligible subscription pool recommended for manual work. */
export interface AdviceCandidate {
  readonly rank: number
  readonly subscription: string
  readonly label: string
  readonly pool: string
  readonly source?: string
  readonly usableShareLeft: number
  /** Weekly share lost per hour until weekly reset (`weeklyShareLeft / hoursUntilWeeklyReset`). */
  readonly weeklyPressurePerHour?: number
  /** Dimensionless pace multiple (`weeklyPressurePerHour * 168`; `1.0` = freshly reset on-pace). */
  readonly weeklyUrgency?: number
  /** Primary urgency metric used as the primary sort key. */
  readonly primaryUrgency: number
  /** False when the pool has an untouched rolling 5h clock (`window idle`). */
  readonly fiveHourActive: boolean
  readonly week?: AdviceWindowSummary
  readonly fiveHour?: AdviceWindowSummary
  readonly reason: string
}

/** Category describing why a subscription or pool was excluded from recommendations. */
export type AdviceExclusionKind = "unknown" | "exhausted" | "rate_limited" | "stale" | "media_pool"

/** One subscription or pool excluded from manual recommendations with its explicit reason. */
export interface AdviceExclusion {
  readonly subscription: string
  readonly label: string
  readonly pool?: string
  readonly kind: AdviceExclusionKind
  readonly reason: string
}

/** Options controlling manual-task subscription advice evaluation. */
export interface AdviseOptions {
  readonly now?: Date
  readonly subscription?: string
  readonly includeAllPools?: boolean
  readonly dismissals?: readonly AdviceDismissal[]
}

/** Deterministic output of `adviseSubscriptions` and `GET /v1/advise`. */
export interface AdviceAnswer {
  readonly readAt: string
  readonly strategy: typeof ADVISE_STRATEGY
  readonly includeAllPools: boolean
  readonly subscriptionFilter?: string
  readonly recommended: readonly AdviceCandidate[]
  readonly excluded: readonly AdviceExclusion[]
  readonly dismissals?: readonly AdviceDismissal[]
}

/** Internal candidate before final rank assignment. */
interface ScoredCandidate extends Omit<AdviceCandidate, "rank"> {
  readonly fiveHourResetMs: number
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
  const subscriptionFilter =
    options.subscription !== undefined && options.subscription.trim().length > 0
      ? options.subscription.trim()
      : undefined

  const scored: ScoredCandidate[] = []
  const excluded: AdviceExclusion[] = []
  for (const subscription of limits.subscriptions) {
    if (subscriptionFilter !== undefined && subscription.id !== subscriptionFilter) continue
    evaluateSubscription(subscription, nowMs, includeAllPools, scored, excluded)
  }

  scored.sort(compareCandidates)
  const recommended: AdviceCandidate[] = scored.map((candidate, index) => {
    const { fiveHourResetMs: _ignored, ...publicFields } = candidate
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
    includeAllPools,
    ...(subscriptionFilter !== undefined ? { subscriptionFilter } : {}),
    recommended,
    excluded,
    ...(activeDismissals.length > 0 ? { dismissals: activeDismissals } : {}),
  }
}

/** Nominal duration in hours of a named window (e.g. `week`, `5h`, `day`, `24h`). */
export function periodHoursOfWindow(windowName: string): number {
  const lower = windowName.toLowerCase()
  if (lower === "week" || lower === "weekly") return HOURS_PER_WEEK
  if (lower === "5h") return HOURS_PER_FIVE_HOUR_WINDOW
  if (lower === "day" || lower === "daily") return HOURS_PER_DAY
  const hoursMatch = /^(\d+)h$/.exec(lower)
  if (hoursMatch) return Math.max(1, Number.parseInt(hoursMatch[1]!, 10))
  const daysMatch = /^(\d+)d$/.exec(lower)
  if (daysMatch) return Math.max(1, Number.parseInt(daysMatch[1]!, 10)) * HOURS_PER_DAY
  return HOURS_PER_WEEK
}

function evaluateSubscription(
  subscription: LimitsSubscription,
  nowMs: number,
  includeAllPools: boolean,
  scored: ScoredCandidate[],
  excluded: AdviceExclusion[],
): void {
  if (subscription.state !== "known") {
    excluded.push({
      subscription: subscription.id,
      label: subscription.label,
      kind: "unknown",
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
    scored.push(scoreEligiblePool(subscription, pool, windows, nowMs))
  }
}

function groupWindowsByPool(windows: readonly LimitsWindow[]): Map<string, LimitsWindow[]> {
  const grouped = new Map<string, LimitsWindow[]>()
  for (const window of windows) {
    const bucket = grouped.get(window.model)
    if (bucket) bucket.push(window)
    else grouped.set(window.model, [window])
  }
  return grouped
}

function checkPoolEligibility(
  subscription: LimitsSubscription,
  pool: string,
  windows: readonly LimitsWindow[],
  nowMs: number,
): AdviceExclusion | undefined {
  for (const window of windows) {
    if (window.state !== "known") {
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "unknown",
        reason: `${window.window} window is unknown${window.reason ? ` (${window.reason})` : ""}`,
      }
    }
    if (window.shareLeft === undefined || !Number.isFinite(window.shareLeft)) {
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "unknown",
        reason: `${window.window} window shareLeft is missing`,
      }
    }
    if (window.shareLeft <= 0) {
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "exhausted",
        reason: `${window.window} window exhausted (0% left${formatResetSuffix(window.resetAt, nowMs)})`,
      }
    }
    if (window.resetAt !== undefined) {
      const resetMs = Date.parse(window.resetAt)
      if (Number.isNaN(resetMs)) {
        return {
          subscription: subscription.id,
          label: subscription.label,
          pool,
          kind: "unknown",
          reason: `${window.window} window has invalid resetAt timestamp`,
        }
      }
      if (resetMs <= nowMs) {
        return {
          subscription: subscription.id,
          label: subscription.label,
          pool,
          kind: "stale",
          reason: `${window.window} window reset passed at ${window.resetAt}; awaiting fresh reading`,
        }
      }
    }
  }
  return undefined
}

function scoreEligiblePool(
  subscription: LimitsSubscription,
  pool: string,
  windows: readonly LimitsWindow[],
  nowMs: number,
): ScoredCandidate {
  const summaries = windows.map((window) => summarizeWindow(window, nowMs))
  const usableShareLeft = summaries.reduce((min, summary) => Math.min(min, summary.shareLeft), 1)
  const week = summaries.find((summary) => summary.window === "week")
  const fiveHour =
    summaries.find((summary) => summary.window === "5h") ??
    summaries.find((summary) => summary.window !== "week")

  let weeklyPressurePerHour: number | undefined
  let weeklyUrgency: number | undefined
  if (week !== undefined && week.hoursUntilReset !== undefined) {
    weeklyPressurePerHour = week.shareLeft / Math.max(MIN_PRESSURE_HOURS, week.hoursUntilReset)
    weeklyUrgency = weeklyPressurePerHour * HOURS_PER_WEEK
  }

  let primaryUrgency = 0
  if (weeklyUrgency !== undefined) {
    primaryUrgency = weeklyUrgency
  } else {
    const activeFallback = longestActiveWindow(summaries)
    if (activeFallback !== undefined && activeFallback.hoursUntilReset !== undefined) {
      primaryUrgency =
        (activeFallback.shareLeft / Math.max(MIN_PRESSURE_HOURS, activeFallback.hoursUntilReset)) *
        periodHoursOfWindow(activeFallback.window)
    }
  }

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
    reason: buildCandidateReason(week, fiveHour, weeklyPressurePerHour),
    fiveHourResetMs,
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
