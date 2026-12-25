/**
 * Observed burn-rate and projected-waste analytics over recorded quota history (SRQ-QTP-027).
 *
 * Pure, deterministic, zero-I/O computation over chronological `QuotaHistoryEntry` records:
 * detects window resets and clock jitter without counting refills as consumption, refuses to
 * fabricate burn rates below minimum observation thresholds, and provides a bounded monotone
 * pace-adjustment function for `adviseSubscriptions`.
 */

import {
  MIN_PRESSURE_HOURS,
  periodHoursOfWindow,
  type AdviceBurnSummary,
  type QuotaBurnConfidence,
  type QuotaPaceStatus,
} from "./advise-types.js"
import type { QuotaHistoryEntry } from "./quota-store.js"

/** Standard analytics thresholds for burn-rate estimation and pace classification (SRQ-QTP-027). */
export const QUOTA_ANALYTICS_LOOKBACK_DAYS = 14
export const QUOTA_ANALYTICS_MAX_ENTRIES = 10_000
export const MIN_BURN_SAMPLES = 2
export const MAX_MIN_BURN_OBSERVED_HOURS = 1
export const BURN_CONFIDENCE_MEDIUM_HOURS = 6
export const BURN_CONFIDENCE_HIGH_HOURS = 24
export const RESET_BOUNDARY_JITTER_MS = 15 * 60 * 1000
export const REFILL_BOUNDARY_JUMP = 0.02
export const UNDERBURN_PACE_THRESHOLD = 0.85
export const OVERBURN_PACE_THRESHOLD = 1.15
export const PACE_ADJUSTMENT_MAX_WEIGHT = 0.5

/** Analytics summary for one `(subscription, model, window)` time series. */
export interface QuotaPoolAnalytics {
  readonly subscription: string
  readonly label: string
  readonly model: string
  readonly window: string
  readonly source: string
  readonly currentShareLeft: number
  readonly currentReadAt: string
  readonly resetAt?: string
  readonly hoursUntilReset?: number
  readonly sampleCount: number
  readonly intervalCount: number
  readonly resetCount: number
  readonly observedHours: number
  readonly observedConsumption: number
  readonly confidence: QuotaBurnConfidence
  readonly state: "known" | "insufficient_history"
  readonly paceStatus: QuotaPaceStatus
  readonly burnRatePerHour?: number
  readonly requiredRatePerHour?: number
  readonly paceRatio?: number
  readonly projectedUnusedAtReset?: number
  readonly projectedDepletionHours?: number
  readonly projectedDepletionAt?: string
  readonly reason: string
}

/** Aggregate burn-rate and projected-waste summary over a filtered set of quota history entries. */
export interface QuotaHistorySummary {
  readonly generatedAt: string
  readonly since?: string
  readonly until?: string
  readonly totalEntries: number
  readonly pools: readonly QuotaPoolAnalytics[]
}

interface SeriesSample {
  readonly readAt: string
  readonly readAtMs: number
  readonly shareLeft: number
  readonly resetAt?: string
  readonly resetAtMs?: number
  readonly source: string
  readonly label: string
}

/** Minimum non-reset observation span in hours required for a window of `windowName`. */
export function minBurnObservedHoursForWindow(windowName: string): number {
  const periodHours = periodHoursOfWindow(windowName)
  return Math.min(MAX_MIN_BURN_OBSERVED_HOURS, Math.max(0.25, periodHours * 0.05))
}

/** Compute burn-rate and projected-waste analytics for every pool present in `entries`. */
export function analyzeQuotaHistory(
  entries: readonly QuotaHistoryEntry[],
  options: { readonly now?: Date; readonly since?: string; readonly until?: string } = {},
): QuotaHistorySummary {
  const nowDate = options.now ?? new Date()
  const nowMs = nowDate.getTime()
  const grouped = new Map<
    string,
    { readonly subscription: string; readonly model: string; readonly window: string; readonly samples: SeriesSample[] }
  >()

  for (const entry of entries) {
    const readAtMs = Date.parse(entry.readAt)
    if (Number.isNaN(readAtMs)) continue
    for (const win of entry.windows) {
      const shareLeft = Math.max(0, Math.min(1, win.shareLeft))
      const resetAtMs = win.resetAt !== undefined ? Date.parse(win.resetAt) : undefined
      const key = `${entry.subscription}\0${win.model}\0${win.window}`
      let series = grouped.get(key)
      if (!series) {
        series = { subscription: entry.subscription, model: win.model, window: win.window, samples: [] }
        grouped.set(key, series)
      }
      series.samples.push({
        readAt: entry.readAt,
        readAtMs,
        shareLeft,
        ...(win.resetAt !== undefined && resetAtMs !== undefined && !Number.isNaN(resetAtMs)
          ? { resetAt: win.resetAt, resetAtMs }
          : {}),
        source: entry.source,
        label: entry.label,
      })
    }
  }

  const pools: QuotaPoolAnalytics[] = []
  for (const series of grouped.values()) {
    pools.push(analyzeSeries(series.subscription, series.model, series.window, series.samples, nowMs))
  }

  pools.sort((left, right) => {
    const sub = left.subscription.localeCompare(right.subscription)
    if (sub !== 0) return sub
    const model = left.model.localeCompare(right.model)
    if (model !== 0) return model
    return windowSortOrder(left.window) - windowSortOrder(right.window) || left.window.localeCompare(right.window)
  })

  return {
    generatedAt: nowDate.toISOString(),
    ...(options.since ? { since: options.since } : {}),
    ...(options.until ? { until: options.until } : {}),
    totalEntries: entries.length,
    pools,
  }
}

/** Index weekly analytics rows by `${subscription}\0${model}` for O(1) advice lookup. */
export function indexWeeklyBurnAnalytics(
  summary: QuotaHistorySummary,
): ReadonlyMap<string, QuotaPoolAnalytics> {
  const index = new Map<string, QuotaPoolAnalytics>()
  for (const pool of summary.pools) {
    if (pool.window.toLowerCase() === "week" || pool.window.toLowerCase() === "weekly") {
      index.set(`${pool.subscription}\0${pool.model}`, pool)
    }
  }
  return index
}

/**
 * Convert a weekly `QuotaPoolAnalytics` row into the compact `AdviceBurnSummary` shape.
 */
export function toAdviceBurnSummary(analytics: QuotaPoolAnalytics): AdviceBurnSummary {
  return {
    state: analytics.state,
    paceStatus: analytics.paceStatus,
    ...(analytics.burnRatePerHour !== undefined ? { burnRatePerHour: analytics.burnRatePerHour } : {}),
    ...(analytics.projectedUnusedAtReset !== undefined
      ? { projectedUnusedAtReset: analytics.projectedUnusedAtReset }
      : {}),
    ...(analytics.projectedDepletionHours !== undefined
      ? { projectedDepletionHours: analytics.projectedDepletionHours }
      : {}),
    ...(analytics.projectedDepletionAt !== undefined
      ? { projectedDepletionAt: analytics.projectedDepletionAt }
      : {}),
    observedHours: analytics.observedHours,
    sampleCount: analytics.sampleCount,
    confidence: analytics.confidence,
    reason: analytics.reason,
  }
}

/**
 * Compute bounded, confidence-weighted, monotone pace-adjusted weekly expiration pressure.
 *
 * `effectivePressure = requiredRate - 0.5 * confidence * min(burnRate, requiredRate)`
 * - Identical to `requiredRate` when history is absent or insufficient (`confidence = 0`).
 * - Strictly positive in `[0.5 * requiredRate, requiredRate]` and monotone decreasing in `burnRate`.
 */
export function computePaceAdjustedPressure(
  requiredRatePerHour: number,
  analytics: QuotaPoolAnalytics | undefined,
): { readonly effectivePressurePerHour: number; readonly adjusted: boolean } {
  if (
    !analytics ||
    analytics.state !== "known" ||
    analytics.burnRatePerHour === undefined ||
    !Number.isFinite(analytics.burnRatePerHour) ||
    analytics.burnRatePerHour <= 0 ||
    requiredRatePerHour <= 0
  ) {
    return { effectivePressurePerHour: requiredRatePerHour, adjusted: false }
  }
  const confidenceWeight = Math.min(1, Math.max(0, analytics.observedHours / BURN_CONFIDENCE_HIGH_HOURS))
  const paceWeight = PACE_ADJUSTMENT_MAX_WEIGHT * confidenceWeight
  const effectivePressurePerHour =
    requiredRatePerHour - paceWeight * Math.min(analytics.burnRatePerHour, requiredRatePerHour)
  return { effectivePressurePerHour, adjusted: paceWeight > 0 }
}

function analyzeSeries(
  subscription: string,
  model: string,
  windowName: string,
  samples: SeriesSample[],
  nowMs: number,
): QuotaPoolAnalytics {
  samples.sort((a, b) => a.readAtMs - b.readAtMs)
  const latest = samples[samples.length - 1]!

  let observedHours = 0
  let observedConsumption = 0
  let intervalCount = 0
  let resetCount = 0

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!
    const curr = samples[i]!
    const dtHours = (curr.readAtMs - prev.readAtMs) / 3_600_000
    if (dtHours <= 0) continue

    if (isResetBoundary(prev, curr)) {
      resetCount += 1
      continue
    }
    observedConsumption += Math.max(0, prev.shareLeft - curr.shareLeft)
    observedHours += dtHours
    intervalCount += 1
  }

  const minHours = minBurnObservedHoursForWindow(windowName)
  const hasSufficientHistory = samples.length >= MIN_BURN_SAMPLES && observedHours >= minHours
  const burnRatePerHour = hasSufficientHistory ? observedConsumption / observedHours : undefined
  const confidence: QuotaBurnConfidence = !hasSufficientHistory
    ? "none"
    : observedHours >= BURN_CONFIDENCE_HIGH_HOURS
      ? "high"
      : observedHours >= BURN_CONFIDENCE_MEDIUM_HOURS
        ? "medium"
        : "low"

  const base = {
    subscription,
    label: latest.label,
    model,
    window: windowName,
    source: latest.source,
    currentShareLeft: latest.shareLeft,
    currentReadAt: latest.readAt,
    ...(latest.resetAt !== undefined ? { resetAt: latest.resetAt } : {}),
    sampleCount: samples.length,
    intervalCount,
    resetCount,
    observedHours: round4(observedHours),
    observedConsumption: round4(observedConsumption),
    confidence,
  }

  if (latest.resetAtMs === undefined) {
    return {
      ...base,
      state: hasSufficientHistory ? "known" : "insufficient_history",
      paceStatus: "idle",
      ...(burnRatePerHour !== undefined ? { burnRatePerHour } : {}),
      reason: "rolling window idle (no active reset timer)",
    }
  }

  const hoursUntilReset = (latest.resetAtMs - nowMs) / 3_600_000
  if (hoursUntilReset <= 0) {
    return {
      ...base,
      hoursUntilReset: 0,
      state: hasSufficientHistory ? "known" : "insufficient_history",
      paceStatus: "expired",
      ...(burnRatePerHour !== undefined ? { burnRatePerHour } : {}),
      reason: `reset time passed at ${latest.resetAt}; awaiting fresh reading`,
    }
  }

  if (latest.shareLeft <= 0) {
    return {
      ...base,
      hoursUntilReset: round4(hoursUntilReset),
      state: hasSufficientHistory ? "known" : "insufficient_history",
      paceStatus: "exhausted",
      ...(burnRatePerHour !== undefined ? { burnRatePerHour } : {}),
      requiredRatePerHour: 0,
      projectedUnusedAtReset: 0,
      reason: `window exhausted (0% left until ${latest.resetAt})`,
    }
  }

  const requiredRatePerHour = latest.shareLeft / Math.max(MIN_PRESSURE_HOURS, hoursUntilReset)
  if (!hasSufficientHistory || burnRatePerHour === undefined) {
    const needText = minHours >= 1 ? `${minHours.toFixed(0)}h` : `${Math.round(minHours * 60)}m`
    const reason =
      samples.length < MIN_BURN_SAMPLES
        ? `insufficient history: only ${samples.length} reading (need >= ${MIN_BURN_SAMPLES})`
        : `insufficient history: ${observedHours.toFixed(2)}h non-reset span observed (need >= ${needText})`
    return {
      ...base,
      hoursUntilReset: round4(hoursUntilReset),
      state: "insufficient_history",
      paceStatus: "insufficient_history",
      requiredRatePerHour,
      reason,
    }
  }

  const paceRatio = requiredRatePerHour > 0 ? burnRatePerHour / requiredRatePerHour : 0
  const projectedUnusedAtReset = Math.max(
    0,
    Math.min(latest.shareLeft, latest.shareLeft - burnRatePerHour * hoursUntilReset),
  )
  const hoursToEmpty = burnRatePerHour > 0 ? latest.shareLeft / burnRatePerHour : Number.POSITIVE_INFINITY
  const depletesBeforeReset = hoursToEmpty < hoursUntilReset && projectedUnusedAtReset === 0
  const projectedDepletionHours = depletesBeforeReset ? round4(hoursToEmpty) : undefined
  const projectedDepletionAt = depletesBeforeReset
    ? new Date(nowMs + hoursToEmpty * 3_600_000).toISOString()
    : undefined

  const paceStatus: QuotaPaceStatus =
    paceRatio < UNDERBURN_PACE_THRESHOLD
      ? "underburning"
      : paceRatio > OVERBURN_PACE_THRESHOLD
        ? "overburning"
        : "on_pace"

  const burnPct = (burnRatePerHour * 100).toFixed(2)
  const reqPct = (requiredRatePerHour * 100).toFixed(2)
  const outcomeClause =
    projectedDepletionHours !== undefined
      ? `depletes in ~${projectedDepletionHours.toFixed(1)}h`
      : projectedUnusedAtReset > 0.005
        ? `projected ${Math.round(projectedUnusedAtReset * 100)}% unused at reset`
        : "on track to finish near reset"

  return {
    ...base,
    hoursUntilReset: round4(hoursUntilReset),
    state: "known",
    paceStatus,
    burnRatePerHour,
    requiredRatePerHour,
    paceRatio: round4(paceRatio),
    projectedUnusedAtReset: round4(projectedUnusedAtReset),
    ...(projectedDepletionHours !== undefined ? { projectedDepletionHours } : {}),
    ...(projectedDepletionAt !== undefined ? { projectedDepletionAt } : {}),
    reason: `burning ${burnPct}%/h (need ${reqPct}%/h) · ${outcomeClause}`,
  }
}

function isResetBoundary(prev: SeriesSample, curr: SeriesSample): boolean {
  if (prev.resetAtMs !== undefined && curr.readAtMs >= prev.resetAtMs) return true
  if (
    prev.resetAtMs !== undefined &&
    curr.resetAtMs !== undefined &&
    Math.abs(curr.resetAtMs - prev.resetAtMs) > RESET_BOUNDARY_JITTER_MS
  ) {
    return true
  }
  return curr.shareLeft - prev.shareLeft > REFILL_BOUNDARY_JUMP
}

function windowSortOrder(windowName: string): number {
  const lower = windowName.toLowerCase()
  if (lower === "week" || lower === "weekly") return 0
  if (lower === "5h") return 1
  if (lower === "day" || lower === "daily") return 2
  return 3
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}
