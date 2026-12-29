/**
 * Shared constants, window-period helper, and types for manual-task subscription advice
 * and burn-rate analytics (SRQ-QTP-024, SRQ-QTP-027).
 */

import type { AdviceDismissal } from "./advise-dismiss-store.js"
import type { AdviceDrainSummary } from "./advise-drain.js"
import type { DrainLatchEntry } from "./advise-drain-latch.js"
import type { QuotaHistoryEntry } from "./quota-store.js"

export type { AdviceDrainSummary } from "./advise-drain.js"
export type { DrainLatchEntry } from "./advise-drain-latch.js"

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

/** Non-coding media model pools excluded from manual advice unless `--all-pools` is requested. */
export const NON_CODING_POOLS: ReadonlySet<string> = new Set([
  "video",
  "image",
  "audio",
  "speech",
  "music",
])

/** Pace classification for one quota pool window relative to its remaining reset horizon. */
export type QuotaPaceStatus =
  | "underburning"
  | "on_pace"
  | "overburning"
  | "exhausted"
  | "idle"
  | "expired"
  | "insufficient_history"

/** Confidence level of an observed burn-rate estimate based on non-reset observation span. */
export type QuotaBurnConfidence = "none" | "low" | "medium" | "high"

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

/** Normalized summary of one window contributing to an advised pool. */
export interface AdviceWindowSummary {
  readonly window: string
  readonly shareLeft: number
  readonly resetAt?: string
  readonly hoursUntilReset?: number
  readonly idle: boolean
}

/** Observed burn-rate and projected-waste summary attached to an advised pool (SRQ-QTP-027). */
export interface AdviceBurnSummary {
  readonly state: "known" | "insufficient_history"
  readonly paceStatus: QuotaPaceStatus
  readonly burnRatePerHour?: number
  readonly projectedUnusedAtReset?: number
  readonly projectedDepletionHours?: number
  readonly projectedDepletionAt?: string
  readonly observedHours: number
  readonly sampleCount: number
  readonly confidence: QuotaBurnConfidence
  readonly reason: string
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
  /** Dimensionless static pace multiple (`weeklyPressurePerHour * 168`; `1.0` = freshly reset on-pace). */
  readonly weeklyUrgency?: number
  /** Primary urgency metric used as the primary sort key (pace-adjusted when sufficient history exists). */
  readonly primaryUrgency: number
  /** False when the pool has an untouched rolling 5h clock (`window idle`). */
  readonly fiveHourActive: boolean
  readonly week?: AdviceWindowSummary
  readonly fiveHour?: AdviceWindowSummary
  readonly burn?: AdviceBurnSummary
  readonly drain?: AdviceDrainSummary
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
  readonly subscriptions?: readonly string[]
  readonly includeAllPools?: boolean
  readonly dismissals?: readonly AdviceDismissal[]
  readonly history?: readonly QuotaHistoryEntry[]
  readonly fiveHourMax?: Readonly<Record<string, number>>
  readonly resolveFiveHourMax?: (subscription: string, pool: string) => number | undefined
  readonly drainLatches?: readonly DrainLatchEntry[]
}

/** Deterministic output of `adviseSubscriptions` and `GET /v1/advise`. */
export interface AdviceAnswer {
  readonly readAt: string
  readonly strategy: typeof ADVISE_STRATEGY
  readonly paceAdjusted?: boolean
  readonly includeAllPools: boolean
  readonly subscriptionFilter?: string
  readonly subscriptionsFilter?: readonly string[]
  readonly recommended: readonly AdviceCandidate[]
  readonly excluded: readonly AdviceExclusion[]
  readonly dismissals?: readonly AdviceDismissal[]
}
