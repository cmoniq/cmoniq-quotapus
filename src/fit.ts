/**
 * Pre-start task quota-fit gate and alternative-provider recommender (SRQ-QTP-036).
 */

import { adviseSubscriptions, type AdviceCandidate, type AdviceExclusion } from "./advise.js"
import { resolveFiveHourMaxFromMap } from "./five-hour-max.js"
import type {
  EvaluateTaskFitOptions,
  FitAnswer,
  FitCandidate,
  FitExclusion,
  FitVerdict,
} from "./fit-types.js"
import type { LimitsAnswer, LimitsSubscription, LimitsWindow } from "./limits.js"
import type { PublicProviderLease } from "./provider-lease-store.js"
import {
  calibrateProviderRates,
  estimateTaskQuotaShare,
  type ProviderCalibration,
  type TaskEstimateQuery,
  type TaskEstimationConfig,
} from "./task-estimator.js"
import type { StoredTaskObservation } from "./task-observation-store.js"
import { DEFAULT_FIT_SAFETY_FACTOR } from "./task-selector.js"

export { parseFitRequestBody, renderFitReport } from "./fit-types.js"
export type {
  EvaluateTaskFitOptions,
  FitAnswer,
  FitCandidate,
  FitExclusion,
  FitTightWindow,
  FitVerdict,
  ParsedFitBody,
} from "./fit-types.js"

const EPSILON = 1e-9

/** Evaluate pre-start task fit across eligible candidate providers/pools (SRQ-QTP-036). */
export function evaluateTaskFit(limits: LimitsAnswer, options: EvaluateTaskFitOptions): FitAnswer {
  const now = options.now ?? new Date()
  const safetyFactor =
    options.safetyFactor !== undefined && Number.isFinite(options.safetyFactor) && options.safetyFactor >= 1
      ? options.safetyFactor
      : limits.fitSafetyFactor !== undefined && limits.fitSafetyFactor >= 1
        ? limits.fitSafetyFactor
        : DEFAULT_FIT_SAFETY_FACTOR

  const observations = options.observations ?? []
  const history = options.history ?? []
  const rates = calibrateProviderRates(observations, history, options.estimationConfig)
  const resolveFiveHourMax = (subId: string, pool: string): number | undefined =>
    options.resolveFiveHourMax?.(subId, pool) ??
    resolveFiveHourMaxFromMap(options.fiveHourMax, subId, pool)

  const requestedSubs = buildEffectiveSubscriptions(options.provider, options.subscriptions)
  const advice = adviseSubscriptions(limits, {
    includeAllPools: options.includeAllPools === true,
    ...(requestedSubs ? { subscriptions: requestedSubs } : {}),
    ...(options.history && options.history.length > 0 ? { history: options.history } : {}),
    ...(options.dismissals ? { dismissals: options.dismissals } : {}),
    ...(options.drainLatches ? { drainLatches: options.drainLatches } : {}),
    resolveFiveHourMax,
    now,
  })

  const subById = new Map<string, LimitsSubscription>(limits.subscriptions.map((s) => [s.id, s]))
  const leaseBySub = new Map<string, PublicProviderLease>(
    (options.activeLeases ?? []).map((lease) => [lease.subscription, lease]),
  )

  const evaluatedCandidates: FitCandidate[] = []
  const excluded: FitExclusion[] = advice.excluded.map((ex) => toFitExclusionFromAdvice(ex))

  for (const cand of advice.recommended) {
    const evaluated = evaluateCandidateFit({
      candidate: cand,
      subscription: subById.get(cand.subscription),
      query: options.query,
      safetyFactor,
      observations,
      rates,
      reservedShare: reservedShareOf(options.reservedShares, cand.subscription, cand.pool),
      activeLease: leaseBySub.get(cand.subscription),
      ignoreLeaseForHolder: options.ignoreLeaseForHolder,
      fiveHourMax: resolveFiveHourMax(cand.subscription, cand.pool),
      estimationConfig: options.estimationConfig,
    })
    evaluatedCandidates.push(evaluated)
    if (!evaluated.canFinish) {
      excluded.push({
        subscription: evaluated.subscription,
        label: evaluated.label,
        pool: evaluated.pool,
        verdict: evaluated.verdict === "refuse_fit" ? "refuse_fit" : "unknown",
        tightWindow: evaluated.tightWindow,
        ...(evaluated.requiredShare !== undefined ? { requiredShare: evaluated.requiredShare } : {}),
        ...(evaluated.remaining5hShare !== undefined ? { remaining5hShare: evaluated.remaining5hShare } : {}),
        ...(evaluated.remainingWeekShare !== undefined
          ? { remainingWeekShare: evaluated.remainingWeekShare }
          : {}),
        ...(evaluated.nextResetAt ? { nextResetAt: evaluated.nextResetAt } : {}),
        reason: evaluated.reason,
      })
    }
  }

  const allowedSubSet =
    options.subscriptions && options.subscriptions.length > 0
      ? new Set(options.subscriptions)
      : undefined

  if (options.provider) {
    const preferredMatches = evaluatedCandidates.filter((c) => c.subscription === options.provider)
    const bestPreferred = preferredMatches.find((c) => c.canFinish) ?? preferredMatches[0]
    const alternatives = evaluatedCandidates
      .filter(
        (c) =>
          c.canFinish &&
          c.subscription !== options.provider &&
          (allowedSubSet === undefined || allowedSubSet.has(c.subscription)),
      )
      .map((c, idx) => ({ ...c, rank: idx + 1 }))

    if (bestPreferred) {
      return {
        evaluatedAt: now.toISOString(),
        verdict: bestPreferred.verdict,
        canFinish: bestPreferred.canFinish,
        safetyFactor,
        preferredProvider: options.provider,
        preferred: { ...bestPreferred, rank: 1 },
        query: options.query,
        recommendedAlternatives: alternatives,
        excluded,
        reason: bestPreferred.reason,
      }
    }

    const prefExcluded = excluded.find((e) => e.subscription === options.provider)
    const verdict: FitVerdict = prefExcluded?.verdict ?? "unknown"
    return {
      evaluatedAt: now.toISOString(),
      verdict,
      canFinish: false,
      safetyFactor,
      preferredProvider: options.provider,
      query: options.query,
      recommendedAlternatives: alternatives,
      excluded,
      reason: prefExcluded?.reason ?? `preferred provider "${options.provider}" is not known in quotapus limits`,
    }
  }

  const fitting = evaluatedCandidates.filter((c) => c.canFinish).map((c, idx) => ({ ...c, rank: idx + 1 }))
  if (fitting.length > 0) {
    const top = fitting[0]!
    return {
      evaluatedAt: now.toISOString(),
      verdict: "allow",
      canFinish: true,
      safetyFactor,
      query: options.query,
      recommendedAlternatives: fitting,
      excluded,
      reason: `best fitting provider is ${top.label} / ${top.pool}: ${top.reason}`,
    }
  }

  const anyRefuseFit = excluded.some((e) => e.verdict === "refuse_fit")
  return {
    evaluatedAt: now.toISOString(),
    verdict: anyRefuseFit ? "refuse_fit" : "unknown",
    canFinish: false,
    safetyFactor,
    query: options.query,
    recommendedAlternatives: [],
    excluded,
    reason: anyRefuseFit
      ? "no candidate provider has enough remaining 5h and weekly quota to finish the estimated task"
      : "no candidate provider has known quota and calibration to verify task fit",
  }
}

function evaluateCandidateFit(input: {
  readonly candidate: AdviceCandidate
  readonly subscription?: LimitsSubscription
  readonly query: TaskEstimateQuery
  readonly safetyFactor: number
  readonly observations: readonly StoredTaskObservation[]
  readonly rates: ReadonlyMap<string, ProviderCalibration>
  readonly reservedShare: number
  readonly activeLease?: PublicProviderLease
  readonly ignoreLeaseForHolder?: string
  readonly fiveHourMax?: number
  readonly estimationConfig?: TaskEstimationConfig
}): FitCandidate {
  const { candidate, subscription, query, safetyFactor, observations, rates, reservedShare } = input
  const estimate = estimateTaskQuotaShare({
    query,
    subscription: candidate.subscription,
    pool: candidate.pool,
    observations,
    rates,
    config: input.estimationConfig,
  })

  if (estimate.calibrationStatus === "unknown" || estimate.estimatedWeeklyShare === undefined) {
    return buildFailedCandidate(candidate, "unknown", "unknown", estimate, `cannot convert task estimate for ${candidate.subscription}/${candidate.pool}: ${estimate.reason}`)
  }

  const requiredShare = estimate.estimatedWeeklyShare * safetyFactor
  const lease = input.activeLease
  if (lease && (!input.ignoreLeaseForHolder || lease.holder !== input.ignoreLeaseForHolder)) {
    return {
      ...buildFailedCandidate(candidate, "refuse_fit", "lease", estimate, `subscription "${candidate.subscription}" holds an active lease by "${lease.holder}" until ${lease.expiresAt}`),
      requiredShare,
      nextResetAt: lease.expiresAt,
      activeLeaseHolder: lease.holder,
      activeLeaseExpiresAt: lease.expiresAt,
    }
  }

  const windows = subscription?.windows ?? []
  const fiveHourWin = findPoolWindow(windows, "5h", candidate.pool)
  const weekWin = findPoolWindow(windows, "week", candidate.pool)
  const weekShareLeft =
    weekWin?.state === "known" && typeof weekWin.shareLeft === "number" ? weekWin.shareLeft : candidate.week?.shareLeft
  if (weekShareLeft === undefined) {
    return {
      ...buildFailedCandidate(candidate, "unknown", "unknown", estimate, `weekly window share for ${candidate.subscription}/${candidate.pool} is unknown (need ${pct(requiredShare)})`),
      requiredShare,
    }
  }

  const fiveHourAvailRaw = resolveFiveHourWeeklyEquivalent(fiveHourWin, candidate, input.fiveHourMax)
  if (fiveHourAvailRaw === undefined) {
    const nextResetAt = fiveHourWin?.resetAt ?? candidate.fiveHour?.resetAt
    return {
      ...buildFailedCandidate(candidate, "unknown", "unknown", estimate, `5h window for ${candidate.subscription}/${candidate.pool} lacks fiveHourMax / weeklyEquivalentLeft (need ${pct(requiredShare)})`),
      requiredShare,
      remainingWeekShare: Math.max(0, weekShareLeft - reservedShare),
      ...(nextResetAt ? { nextResetAt } : {}),
    }
  }

  const remaining5hShare = Math.max(0, fiveHourAvailRaw - reservedShare)
  const remainingWeekShare = Math.max(0, weekShareLeft - reservedShare)
  const headroom5hShare = remaining5hShare - requiredShare
  const headroomWeekShare = remainingWeekShare - requiredShare

  if (requiredShare > remaining5hShare + EPSILON) {
    const nextResetAt = fiveHourWin?.resetAt ?? candidate.fiveHour?.resetAt
    return {
      rank: candidate.rank,
      subscription: candidate.subscription,
      label: candidate.label,
      pool: candidate.pool,
      canFinish: false,
      verdict: "refuse_fit",
      requiredShare,
      remaining5hShare,
      remainingWeekShare,
      headroom5hShare,
      headroomWeekShare,
      tightWindow: "5h",
      ...(nextResetAt ? { nextResetAt } : {}),
      estimate,
      reason: `insufficient 5h quota on ${candidate.subscription}/${candidate.pool} (need ${pct(requiredShare)}, remaining ${pct(remaining5hShare)}, resets ${nextResetAt ?? "unknown"})`,
    }
  }

  if (requiredShare > remainingWeekShare + EPSILON) {
    const nextResetAt = weekWin?.resetAt ?? candidate.week?.resetAt
    return {
      rank: candidate.rank,
      subscription: candidate.subscription,
      label: candidate.label,
      pool: candidate.pool,
      canFinish: false,
      verdict: "refuse_fit",
      requiredShare,
      remaining5hShare,
      remainingWeekShare,
      headroom5hShare,
      headroomWeekShare,
      tightWindow: "week",
      ...(nextResetAt ? { nextResetAt } : {}),
      estimate,
      reason: `insufficient weekly quota on ${candidate.subscription}/${candidate.pool} (need ${pct(requiredShare)}, remaining ${pct(remainingWeekShare)}, resets ${nextResetAt ?? "unknown"})`,
    }
  }

  return {
    rank: candidate.rank,
    subscription: candidate.subscription,
    label: candidate.label,
    pool: candidate.pool,
    canFinish: true,
    verdict: "allow",
    requiredShare,
    remaining5hShare,
    remainingWeekShare,
    headroom5hShare,
    headroomWeekShare,
    tightWindow: null,
    estimate,
    reason: `fits ${candidate.subscription}/${candidate.pool} (need ${pct(requiredShare)}; 5h remaining ${pct(remaining5hShare)}, week remaining ${pct(remainingWeekShare)}; ${estimate.source}/${estimate.confidence})`,
  }
}

function resolveFiveHourWeeklyEquivalent(
  fiveHourWin: LimitsWindow | undefined,
  candidate: AdviceCandidate,
  configuredFiveHourMax: number | undefined,
): number | undefined {
  if (fiveHourWin && fiveHourWin.state === "known") {
    if (typeof fiveHourWin.weeklyEquivalentLeft === "number" && Number.isFinite(fiveHourWin.weeklyEquivalentLeft)) {
      return Math.max(0, fiveHourWin.weeklyEquivalentLeft)
    }
    if (typeof fiveHourWin.shareLeft === "number" && Number.isFinite(fiveHourWin.shareLeft)) {
      const cap =
        typeof fiveHourWin.fiveHourMax === "number" && Number.isFinite(fiveHourWin.fiveHourMax)
          ? fiveHourWin.fiveHourMax
          : configuredFiveHourMax
      if (cap !== undefined) return Math.max(0, Math.min(1, fiveHourWin.shareLeft)) * cap
    }
  }
  if (candidate.fiveHour && configuredFiveHourMax !== undefined) {
    return Math.max(0, Math.min(1, candidate.fiveHour.shareLeft)) * configuredFiveHourMax
  }
  return undefined
}

function findPoolWindow(windows: readonly LimitsWindow[], kind: "5h" | "week", pool: string): LimitsWindow | undefined {
  const lowerPool = pool.toLowerCase()
  return (
    windows.find((w) => w.window === kind && (w.model ?? "general").toLowerCase() === lowerPool) ??
    windows.find((w) => w.window === kind && (w.model ?? "general").toLowerCase() === "general")
  )
}

function buildEffectiveSubscriptions(
  provider: string | undefined,
  subscriptions: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!subscriptions || subscriptions.length === 0) return undefined
  const out = [...subscriptions]
  if (provider && !out.includes(provider)) out.push(provider)
  return out
}

function reservedShareOf(
  reservedShares: Readonly<Record<string, number>> | undefined,
  subscription: string,
  pool: string,
): number {
  if (!reservedShares) return 0
  const specific = reservedShares[`${subscription}/${pool}`]
  if (typeof specific === "number" && Number.isFinite(specific) && specific > 0) return specific
  const subWide = reservedShares[subscription]
  if (typeof subWide === "number" && Number.isFinite(subWide) && subWide > 0) return subWide
  return 0
}

function toFitExclusionFromAdvice(ex: AdviceExclusion): FitExclusion {
  const isRefuse = ex.kind === "exhausted" || ex.kind === "rate_limited"
  return {
    subscription: ex.subscription,
    label: ex.label,
    ...(ex.pool ? { pool: ex.pool } : {}),
    verdict: isRefuse ? "refuse_fit" : "unknown",
    tightWindow: "unknown",
    reason: ex.reason,
  }
}

function buildFailedCandidate(
  candidate: AdviceCandidate,
  verdict: "refuse_fit" | "unknown",
  tightWindow: "5h" | "week" | "lease" | "unknown",
  estimate: FitCandidate["estimate"],
  reason: string,
): FitCandidate {
  return {
    rank: candidate.rank,
    subscription: candidate.subscription,
    label: candidate.label,
    pool: candidate.pool,
    canFinish: false,
    verdict,
    tightWindow,
    estimate,
    reason,
  }
}

function pct(share: number): string {
  return `${(share * 100).toFixed(2)}%`
}
