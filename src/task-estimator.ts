/**
 * Two-stage empirical task cost estimator and provider token-to-quota calibration (SRQ-QTP-035).
 */

import type { QuotaHistoryEntry } from "./quota-store.js"
import {
  computeQuantile,
  computeWeightedTokens,
  DEFAULT_ESTIMATE_QUANTILE,
  DEFAULT_MIN_OBSERVATION_SAMPLES,
  DEFAULT_SIZE_PRIORS,
  DEFAULT_TOKEN_WEIGHTS,
  HIGH_CONFIDENCE_SAMPLES,
  resolveTokenWeights,
  type SizePrior,
  type TaskEstimationConfig,
  type TaskSize,
  type TokenWeights,
} from "./task-estimation-config.js"
import type { StoredTaskObservation } from "./task-observation-store.js"

export {
  computeQuantile,
  computeWeightedTokens,
  DEFAULT_ESTIMATE_QUANTILE,
  DEFAULT_MIN_OBSERVATION_SAMPLES,
  DEFAULT_SIZE_PRIORS,
  DEFAULT_TOKEN_WEIGHTS,
  HIGH_CONFIDENCE_SAMPLES,
  resolveTokenWeights,
  TASK_SIZES,
  validateTaskEstimationConfig,
} from "./task-estimation-config.js"
export type { SizePrior, TaskEstimationConfig, TaskSize, TokenWeights } from "./task-estimation-config.js"

const MIN_CALIBRATION_SHARE_DROP = 0.005
const RESET_JITTER_MS = 15 * 60 * 1000

/** Empirical or configured token-to-weekly-percent rate for one subscription or pool. */
export interface ProviderCalibration {
  readonly key: string
  readonly status: "calibrated" | "configured"
  readonly tokensPerWeeklyPercent: number
  readonly sampleCount: number
  readonly source: "observations" | "quota-history" | "config"
}

/** Task cost specification accepted by the estimator and `POST /v1/fit`. */
export interface TaskEstimateQuery {
  readonly taskClass?: string
  readonly project?: string
  readonly size?: TaskSize
  readonly estimatedTokens?: number
  readonly roomEstimate?: number
}

/** Estimated weekly share and metadata for one `(subscription, pool)`. */
export interface TaskShareEstimate {
  readonly estimatedWeeklyShare?: number
  readonly estimatedWeightedTokens?: number
  readonly source: "observed" | "prior" | "caller"
  readonly confidence: "high" | "medium" | "low"
  readonly calibrationStatus:
    | "calibrated"
    | "configured"
    | "share_direct"
    | "prior_share"
    | "unknown"
  readonly sampleCount: number
  readonly tokensPerWeeklyPercent?: number
  readonly reason: string
}

/** Summary payload served by `GET /v1/estimates/calibration`. */
export interface CalibrationSummary {
  readonly generatedAt: string
  readonly observationCount: number
  readonly minSamples: number
  readonly quantile: number
  readonly tokenWeights: TokenWeights
  readonly sizePriors: Readonly<Record<TaskSize, SizePrior>>
  readonly providers: readonly ProviderCalibration[]
  readonly classes: readonly {
    readonly taskClass: string
    readonly project?: string
    readonly sampleCount: number
    readonly tokenSampleCount: number
    readonly shareSampleCount: number
    readonly p75WeightedTokens?: number
    readonly p75WeeklyShare?: number
  }[]
}

/**
 * Calibrate `tokensPerWeeklyPercent` per `(subscription, pool)` or `subscription`.
 *
 * Precedence: paired observations > non-reset `quota-history` segments > `config` override.
 */
export function calibrateProviderRates(
  observations: readonly StoredTaskObservation[],
  quotaHistory: readonly QuotaHistoryEntry[],
  config?: TaskEstimationConfig,
): Map<string, ProviderCalibration> {
  const rates = new Map<string, ProviderCalibration>()

  if (config?.tokensPerWeeklyPercent) {
    for (const [key, value] of Object.entries(config.tokensPerWeeklyPercent)) {
      rates.set(key, { key, status: "configured", tokensPerWeeklyPercent: value, sampleCount: 0, source: "config" })
    }
  }

  const historySamples = collectHistoryCalibrationSamples(observations, quotaHistory, config)
  for (const [key, values] of historySamples.entries()) {
    if (values.length === 0) continue
    rates.set(key, {
      key,
      status: "calibrated",
      tokensPerWeeklyPercent: Math.round(computeQuantile(values, 0.5)),
      sampleCount: values.length,
      source: "quota-history",
    })
  }

  const directSamples = new Map<string, number[]>()
  for (const obs of observations) {
    if (!obs.subscription || !obs.tokens || obs.measuredWeeklyShare === undefined) continue
    if (obs.measuredWeeklyShare < MIN_CALIBRATION_SHARE_DROP) continue
    const weighted = computeWeightedTokens(obs.tokens, resolveTokenWeights(config, obs.subscription, obs.pool))
    if (!(weighted > 0)) continue
    const tokensPerPercent = weighted / (obs.measuredWeeklyShare * 100)
    const keys = obs.pool ? [`${obs.subscription}/${obs.pool}`, obs.subscription] : [obs.subscription]
    for (const key of keys) {
      const list = directSamples.get(key) ?? []
      list.push(tokensPerPercent)
      directSamples.set(key, list)
    }
  }
  for (const [key, values] of directSamples.entries()) {
    if (values.length === 0) continue
    rates.set(key, {
      key,
      status: "calibrated",
      tokensPerWeeklyPercent: Math.round(computeQuantile(values, 0.5)),
      sampleCount: values.length,
      source: "observations",
    })
  }

  return rates
}

/** Resolve calibrated or configured `tokensPerWeeklyPercent` for one `(subscription, pool)`. */
export function lookupProviderCalibration(
  rates: ReadonlyMap<string, ProviderCalibration>,
  subscription: string,
  pool?: string,
): ProviderCalibration | undefined {
  if (pool) {
    const exact = rates.get(`${subscription}/${pool}`)
    if (exact) return exact
  }
  return rates.get(subscription)
}

/** Estimate weekly quota share required for a task on one `(subscription, pool)` (SRQ-QTP-035). */
export function estimateTaskQuotaShare(input: {
  readonly query: TaskEstimateQuery
  readonly subscription: string
  readonly pool?: string
  readonly observations: readonly StoredTaskObservation[]
  readonly rates: ReadonlyMap<string, ProviderCalibration>
  readonly config?: TaskEstimationConfig
}): TaskShareEstimate {
  const { query, subscription, pool, observations, rates, config } = input
  const quantile = config?.quantile ?? DEFAULT_ESTIMATE_QUANTILE
  const minSamples = config?.minSamples ?? DEFAULT_MIN_OBSERVATION_SAMPLES
  const priors = config?.sizePriors ?? DEFAULT_SIZE_PRIORS
  const calibration = lookupProviderCalibration(rates, subscription, pool)

  if (query.roomEstimate !== undefined) {
    return {
      estimatedWeeklyShare: query.roomEstimate,
      source: "caller",
      confidence: "high",
      calibrationStatus: "share_direct",
      sampleCount: 0,
      reason: `caller supplied roomEstimate=${query.roomEstimate}`,
    }
  }

  if (query.estimatedTokens !== undefined) {
    if (!calibration) {
      return {
        estimatedWeightedTokens: query.estimatedTokens,
        source: "caller",
        confidence: "low",
        calibrationStatus: "unknown",
        sampleCount: 0,
        reason: `no tokensPerWeeklyPercent calibration or config override for "${subscription}${pool ? `/${pool}` : ""}"`,
      }
    }
    const share = query.estimatedTokens / (calibration.tokensPerWeeklyPercent * 100)
    return {
      estimatedWeeklyShare: share,
      estimatedWeightedTokens: query.estimatedTokens,
      source: "caller",
      confidence: calibration.status === "calibrated" ? "medium" : "low",
      calibrationStatus: calibration.status,
      sampleCount: calibration.sampleCount,
      tokensPerWeeklyPercent: calibration.tokensPerWeeklyPercent,
      reason: `converted caller ${Math.round(query.estimatedTokens)} weighted tokens via ${calibration.status} rate (${Math.round(calibration.tokensPerWeeklyPercent)} tok/1%)`,
    }
  }

  if (query.taskClass) {
    const normalizedClass = query.taskClass.toLowerCase()
    const scoped = query.project
      ? observations.filter((o) => o.taskClass === normalizedClass && o.project === query.project)
      : []
    const classWide = observations.filter((o) => o.taskClass === normalizedClass)
    const bucket = scoped.length >= minSamples ? scoped : classWide
    const bucketLabel = scoped.length >= minSamples ? `${normalizedClass} (${query.project})` : normalizedClass

    if (bucket.length >= minSamples) {
      const tokenValues = bucket
        .filter((o) => o.tokens !== undefined)
        .map((o) => computeWeightedTokens(o.tokens!, resolveTokenWeights(config, o.subscription ?? subscription, o.pool ?? pool)))
        .filter((v) => v > 0)
      const shareValues = bucket
        .filter((o) => o.measuredWeeklyShare !== undefined && o.measuredWeeklyShare > 0)
        .map((o) => o.measuredWeeklyShare!)

      if (tokenValues.length >= minSamples && calibration) {
        const estTokens = computeQuantile(tokenValues, quantile)
        const estShare = estTokens / (calibration.tokensPerWeeklyPercent * 100)
        return {
          estimatedWeeklyShare: estShare,
          estimatedWeightedTokens: estTokens,
          source: "observed",
          confidence: tokenValues.length >= HIGH_CONFIDENCE_SAMPLES ? "high" : "medium",
          calibrationStatus: calibration.status,
          sampleCount: tokenValues.length,
          tokensPerWeeklyPercent: calibration.tokensPerWeeklyPercent,
          reason: `p${Math.round(quantile * 100)} of ${tokenValues.length} ${bucketLabel} observations (${Math.round(estTokens)} weighted tokens) converted via ${calibration.status} rate`,
        }
      }

      if (shareValues.length >= minSamples) {
        const estShare = computeQuantile(shareValues, quantile)
        return {
          estimatedWeeklyShare: estShare,
          source: "observed",
          confidence: shareValues.length >= HIGH_CONFIDENCE_SAMPLES ? "high" : "medium",
          calibrationStatus: "share_direct",
          sampleCount: shareValues.length,
          reason: `p${Math.round(quantile * 100)} of ${shareValues.length} ${bucketLabel} measuredWeeklyShare observations`,
        }
      }
    }
  }

  const tier: TaskSize = query.size ?? "M"
  const prior = priors[tier]
  if (calibration) {
    const share = prior.weightedTokens / (calibration.tokensPerWeeklyPercent * 100)
    return {
      estimatedWeeklyShare: share,
      estimatedWeightedTokens: prior.weightedTokens,
      source: "prior",
      confidence: "low",
      calibrationStatus: calibration.status,
      sampleCount: calibration.sampleCount,
      tokensPerWeeklyPercent: calibration.tokensPerWeeklyPercent,
      reason: `cold-start size ${tier} prior (${prior.weightedTokens} weighted tokens) converted via ${calibration.status} rate`,
    }
  }
  return {
    estimatedWeeklyShare: prior.weeklyShare,
    estimatedWeightedTokens: prior.weightedTokens,
    source: "prior",
    confidence: "low",
    calibrationStatus: "prior_share",
    sampleCount: 0,
    reason: `standalone cold-start size ${tier} weekly-share prior (${(prior.weeklyShare * 100).toFixed(1)}% week; uncalibrated)`,
  }
}

/** Build the diagnostic payload for `GET /v1/estimates/calibration` (SRQ-QTP-034). */
export function summarizeCalibration(
  observations: readonly StoredTaskObservation[],
  quotaHistory: readonly QuotaHistoryEntry[],
  config?: TaskEstimationConfig,
  now: Date = new Date(),
): CalibrationSummary {
  const quantile = config?.quantile ?? DEFAULT_ESTIMATE_QUANTILE
  const minSamples = config?.minSamples ?? DEFAULT_MIN_OBSERVATION_SAMPLES
  const rates = calibrateProviderRates(observations, quotaHistory, config)

  const grouped = new Map<string, StoredTaskObservation[]>()
  for (const obs of observations) {
    const key = obs.project ? `${obs.taskClass}\0${obs.project}` : obs.taskClass
    const list = grouped.get(key) ?? []
    list.push(obs)
    grouped.set(key, list)
  }

  const classes = [...grouped.entries()]
    .map(([key, items]) => {
      const [taskClass, project] = key.split("\0")
      const tokenValues = items
        .filter((o) => o.tokens !== undefined)
        .map((o) => computeWeightedTokens(o.tokens!, resolveTokenWeights(config, o.subscription, o.pool)))
        .filter((v) => v > 0)
      const shareValues = items
        .filter((o) => o.measuredWeeklyShare !== undefined && o.measuredWeeklyShare > 0)
        .map((o) => o.measuredWeeklyShare!)
      return {
        taskClass: taskClass!,
        ...(project ? { project } : {}),
        sampleCount: items.length,
        tokenSampleCount: tokenValues.length,
        shareSampleCount: shareValues.length,
        ...(tokenValues.length > 0 ? { p75WeightedTokens: computeQuantile(tokenValues, quantile) } : {}),
        ...(shareValues.length > 0 ? { p75WeeklyShare: computeQuantile(shareValues, quantile) } : {}),
      }
    })
    .sort((a, b) => a.taskClass.localeCompare(b.taskClass) || (a.project ?? "").localeCompare(b.project ?? ""))

  return {
    generatedAt: now.toISOString(),
    observationCount: observations.length,
    minSamples,
    quantile,
    tokenWeights: config?.tokenWeights ?? DEFAULT_TOKEN_WEIGHTS,
    sizePriors: config?.sizePriors ?? DEFAULT_SIZE_PRIORS,
    providers: [...rates.values()].sort((a, b) => a.key.localeCompare(b.key)),
    classes,
  }
}

function collectHistoryCalibrationSamples(
  observations: readonly StoredTaskObservation[],
  quotaHistory: readonly QuotaHistoryEntry[],
  config?: TaskEstimationConfig,
): Map<string, number[]> {
  const bySub = new Map<string, Array<{ readAtMs: number; resetAtMs: number; shareLeft: number }>>()
  for (const entry of quotaHistory) {
    const readAtMs = Date.parse(entry.readAt)
    if (Number.isNaN(readAtMs)) continue
    for (const win of entry.windows) {
      if (win.window !== "week" || typeof win.shareLeft !== "number" || !Number.isFinite(win.shareLeft)) continue
      const resetAtMs = win.resetAt ? Date.parse(win.resetAt) : Number.NaN
      const list = bySub.get(entry.subscription) ?? []
      list.push({ readAtMs, resetAtMs, shareLeft: win.shareLeft })
      bySub.set(entry.subscription, list)
    }
  }

  const samples = new Map<string, number[]>()
  const segments: Array<{ startMs: number; endMs: number; shareDrop: number }> = []
  for (const [sub, points] of bySub.entries()) {
    if (points.length < 2) continue
    points.sort((a, b) => a.readAtMs - b.readAtMs)
    segments.length = 0
    let segStart = points[0]!
    let segMin = segStart.shareLeft
    let segEnd = segStart
    for (let i = 1; i < points.length; i += 1) {
      const curr = points[i]!
      const sameWindow =
        Number.isNaN(segStart.resetAtMs) || Number.isNaN(curr.resetAtMs) || Math.abs(curr.resetAtMs - segStart.resetAtMs) <= RESET_JITTER_MS
      if (!sameWindow) {
        const drop = segStart.shareLeft - segMin
        if (drop >= MIN_CALIBRATION_SHARE_DROP) segments.push({ startMs: segStart.readAtMs, endMs: segEnd.readAtMs, shareDrop: drop })
        segStart = curr; segMin = curr.shareLeft; segEnd = curr
        continue
      }
      if (curr.shareLeft < segMin) segMin = curr.shareLeft
      segEnd = curr
    }
    const lastDrop = segStart.shareLeft - segMin
    if (lastDrop >= MIN_CALIBRATION_SHARE_DROP) segments.push({ startMs: segStart.readAtMs, endMs: segEnd.readAtMs, shareDrop: lastDrop })

    for (const seg of segments) {
      let totalWeighted = 0
      for (const obs of observations) {
        if (obs.subscription !== sub || !obs.tokens) continue
        const ts = Date.parse(obs.finishedAt ?? obs.recordedAt)
        if (Number.isNaN(ts) || ts < seg.startMs || ts > seg.endMs) continue
        totalWeighted += computeWeightedTokens(obs.tokens, resolveTokenWeights(config, sub, obs.pool))
      }
      if (totalWeighted > 0) {
        const list = samples.get(sub) ?? []
        list.push(totalWeighted / (seg.shareDrop * 100))
        samples.set(sub, list)
      }
    }
  }
  return samples
}
