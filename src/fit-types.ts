/**
 * Types, request parser, and human-readable renderer for `POST /v1/fit` and `quotapus fit`
 * (SRQ-QTP-036).
 */

import type { AdviceDismissal } from "./advise-dismiss-store.js"
import type { DrainLatchEntry } from "./advise-drain-latch.js"
import type { PublicProviderLease } from "./provider-lease-store.js"
import { isValidSubscriptionId, type QuotaHistoryEntry } from "./quota-store.js"
import {
  TASK_SIZES,
  type TaskEstimateQuery,
  type TaskEstimationConfig,
  type TaskShareEstimate,
  type TaskSize,
} from "./task-estimator.js"
import type { StoredTaskObservation } from "./task-observation-store.js"
import type { ParseResult } from "./task-selector.js"

const ALLOWED_FIT_KEYS = new Set([
  "provider",
  "subscriptions",
  "taskClass",
  "project",
  "size",
  "estimatedTokens",
  "roomEstimate",
  "safetyFactor",
  "includeAllPools",
  "reservedShares",
  "ignoreLeaseForHolder",
])

/** Overall pre-start fit verdict returned by `POST /v1/fit` and `quotapus fit`. */
export type FitVerdict = "allow" | "refuse_fit" | "unknown"

/** Window or constraint blocking task fit when `canFinish` is `false`. */
export type FitTightWindow = "5h" | "week" | "lease" | "unknown" | null

/** Evaluated pre-start fit result for one candidate `(subscription, pool)`. */
export interface FitCandidate {
  readonly rank: number
  readonly subscription: string
  readonly label: string
  readonly pool: string
  readonly canFinish: boolean
  readonly verdict: FitVerdict
  readonly requiredShare?: number
  readonly remaining5hShare?: number
  readonly remainingWeekShare?: number
  readonly headroom5hShare?: number
  readonly headroomWeekShare?: number
  readonly tightWindow: FitTightWindow
  readonly nextResetAt?: string
  readonly activeLeaseHolder?: string
  readonly activeLeaseExpiresAt?: string
  readonly estimate: TaskShareEstimate
  readonly reason: string
}

/** Excluded or non-fitting provider/pool entry with explicit reason. */
export interface FitExclusion {
  readonly subscription: string
  readonly label?: string
  readonly pool?: string
  readonly verdict: "refuse_fit" | "unknown"
  readonly tightWindow: FitTightWindow
  readonly requiredShare?: number
  readonly remaining5hShare?: number
  readonly remainingWeekShare?: number
  readonly nextResetAt?: string
  readonly reason: string
}

/** Full JSON answer served by `POST /v1/fit` and `quotapus fit --json`. */
export interface FitAnswer {
  readonly evaluatedAt: string
  readonly verdict: FitVerdict
  readonly canFinish: boolean
  readonly safetyFactor: number
  readonly preferredProvider?: string
  readonly preferred?: FitCandidate
  readonly query: TaskEstimateQuery
  readonly recommendedAlternatives: readonly FitCandidate[]
  readonly excluded: readonly FitExclusion[]
  readonly reason: string
}

/** Inputs to `evaluateTaskFit`. */
export interface EvaluateTaskFitOptions {
  readonly query: TaskEstimateQuery
  readonly provider?: string
  readonly subscriptions?: readonly string[]
  readonly includeAllPools?: boolean
  readonly safetyFactor?: number
  readonly reservedShares?: Readonly<Record<string, number>>
  readonly activeLeases?: readonly PublicProviderLease[]
  readonly ignoreLeaseForHolder?: string
  readonly observations?: readonly StoredTaskObservation[]
  readonly history?: readonly QuotaHistoryEntry[]
  readonly dismissals?: readonly AdviceDismissal[]
  readonly drainLatches?: readonly DrainLatchEntry[]
  readonly fiveHourMax?: Readonly<Record<string, number>>
  readonly resolveFiveHourMax?: (subscriptionId: string, pool: string) => number | undefined
  readonly estimationConfig?: TaskEstimationConfig
  readonly now?: Date
}

/** Parsed body accepted by `POST /v1/fit`. */
export interface ParsedFitBody {
  readonly provider?: string
  readonly subscriptions?: readonly string[]
  readonly includeAllPools: boolean
  readonly safetyFactor?: number
  readonly reservedShares?: Readonly<Record<string, number>>
  readonly ignoreLeaseForHolder?: string
  readonly query: TaskEstimateQuery
}

/** Strictly validate and normalize a `POST /v1/fit` JSON request body. */
export function parseFitRequestBody(raw: unknown): ParseResult<ParsedFitBody> {
  if (!isRecord(raw)) return { ok: false, reason: "fit request body must be a JSON object" }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIT_KEYS.has(key)) {
      return { ok: false, reason: `unrecognized field "${key}" in fit request` }
    }
  }

  let provider: string | undefined
  if (raw["provider"] !== undefined) {
    if (typeof raw["provider"] !== "string" || !isValidSubscriptionId(raw["provider"])) {
      return { ok: false, reason: `provider must be a valid subscription id, got ${JSON.stringify(raw["provider"])}` }
    }
    provider = raw["provider"]
  }

  let subscriptions: string[] | undefined
  if (raw["subscriptions"] !== undefined) {
    if (!Array.isArray(raw["subscriptions"]) || raw["subscriptions"].length === 0) {
      return { ok: false, reason: "subscriptions must be a non-empty array of subscription ids" }
    }
    subscriptions = []
    for (const item of raw["subscriptions"]) {
      if (typeof item !== "string" || !isValidSubscriptionId(item)) {
        return { ok: false, reason: `invalid subscription id in subscriptions: ${JSON.stringify(item)}` }
      }
      if (!subscriptions.includes(item)) subscriptions.push(item)
    }
  }

  let taskClass: string | undefined
  if (raw["taskClass"] !== undefined) {
    if (typeof raw["taskClass"] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(raw["taskClass"].trim())) {
      return { ok: false, reason: `invalid taskClass: ${JSON.stringify(raw["taskClass"])}` }
    }
    taskClass = raw["taskClass"].trim().toLowerCase()
  }

  let project: string | undefined
  if (raw["project"] !== undefined) {
    if (typeof raw["project"] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(raw["project"].trim())) {
      return { ok: false, reason: `invalid project: ${JSON.stringify(raw["project"])}` }
    }
    project = raw["project"].trim()
  }

  let size: TaskSize | undefined
  if (raw["size"] !== undefined) {
    if (typeof raw["size"] !== "string" || !(TASK_SIZES as readonly string[]).includes(raw["size"].toUpperCase())) {
      return { ok: false, reason: `size must be one of ${TASK_SIZES.join(", ")}, got ${JSON.stringify(raw["size"])}` }
    }
    size = raw["size"].toUpperCase() as TaskSize
  }

  let estimatedTokens: number | undefined
  if (raw["estimatedTokens"] !== undefined) {
    const val = raw["estimatedTokens"]
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      return { ok: false, reason: `estimatedTokens must be a finite number > 0, got ${JSON.stringify(val)}` }
    }
    estimatedTokens = val
  }

  let roomEstimate: number | undefined
  if (raw["roomEstimate"] !== undefined) {
    const val = raw["roomEstimate"]
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0 || val > 1) {
      return { ok: false, reason: `roomEstimate must be a finite number in (0, 1], got ${JSON.stringify(val)}` }
    }
    roomEstimate = val
  }

  if (taskClass === undefined && size === undefined && estimatedTokens === undefined && roomEstimate === undefined) {
    return { ok: false, reason: "fit request must specify at least one of taskClass, size, estimatedTokens, or roomEstimate" }
  }

  let safetyFactor: number | undefined
  if (raw["safetyFactor"] !== undefined) {
    const val = raw["safetyFactor"]
    if (typeof val !== "number" || !Number.isFinite(val) || val < 1) {
      return { ok: false, reason: `safetyFactor must be a finite number >= 1, got ${JSON.stringify(val)}` }
    }
    safetyFactor = val
  }

  let includeAllPools = false
  if (raw["includeAllPools"] !== undefined) {
    if (typeof raw["includeAllPools"] !== "boolean") {
      return { ok: false, reason: "includeAllPools must be a boolean" }
    }
    includeAllPools = raw["includeAllPools"]
  }

  let reservedShares: Record<string, number> | undefined
  if (raw["reservedShares"] !== undefined) {
    if (!isRecord(raw["reservedShares"])) {
      return { ok: false, reason: "reservedShares must be an object mapping subscription to share in [0, 1]" }
    }
    reservedShares = {}
    for (const [key, val] of Object.entries(raw["reservedShares"])) {
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
        return { ok: false, reason: `reservedShares.${key} must be a finite number in [0, 1]` }
      }
      reservedShares[key] = val
    }
  }

  let ignoreLeaseForHolder: string | undefined
  if (raw["ignoreLeaseForHolder"] !== undefined) {
    if (typeof raw["ignoreLeaseForHolder"] !== "string" || raw["ignoreLeaseForHolder"].trim().length === 0) {
      return { ok: false, reason: "ignoreLeaseForHolder must be a non-empty string" }
    }
    ignoreLeaseForHolder = raw["ignoreLeaseForHolder"].trim()
  }

  return {
    ok: true,
    value: {
      ...(provider ? { provider } : {}),
      ...(subscriptions ? { subscriptions } : {}),
      includeAllPools,
      ...(safetyFactor !== undefined ? { safetyFactor } : {}),
      ...(reservedShares ? { reservedShares } : {}),
      ...(ignoreLeaseForHolder ? { ignoreLeaseForHolder } : {}),
      query: {
        ...(taskClass ? { taskClass } : {}),
        ...(project ? { project } : {}),
        ...(size ? { size } : {}),
        ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
        ...(roomEstimate !== undefined ? { roomEstimate } : {}),
      },
    },
  }
}

/** Render a concise human-readable report for `quotapus fit`. */
export function renderFitReport(answer: FitAnswer): string {
  const lines: string[] = []
  const target = answer.preferredProvider ? `provider=${answer.preferredProvider} ` : ""
  lines.push(`fit verdict: ${answer.verdict.toUpperCase()} (${target}safety=${answer.safetyFactor}x)`)
  lines.push(`  reason: ${answer.reason}`)
  if (answer.preferred) {
    lines.push(`  preferred: ${formatCandidateLine(answer.preferred)}`)
  }
  if (answer.recommendedAlternatives.length > 0) {
    lines.push("recommended alternatives:")
    for (const alt of answer.recommendedAlternatives) {
      lines.push(`  ${alt.rank}. ${formatCandidateLine(alt)}`)
    }
  } else if (!answer.canFinish) {
    lines.push("recommended alternatives: none")
  }
  if (answer.excluded.length > 0) {
    lines.push("excluded:")
    for (const ex of answer.excluded) {
      const label = ex.pool ? `${ex.subscription}/${ex.pool}` : ex.subscription
      lines.push(`  - ${label} (${ex.verdict}): ${ex.reason}`)
    }
  }
  return lines.join("\n")
}

function formatCandidateLine(cand: FitCandidate): string {
  const need = cand.requiredShare !== undefined ? `${(cand.requiredShare * 100).toFixed(2)}%` : "unknown"
  const rem5h = cand.remaining5hShare !== undefined ? `${(cand.remaining5hShare * 100).toFixed(2)}%` : "unknown"
  const remW = cand.remainingWeekShare !== undefined ? `${(cand.remainingWeekShare * 100).toFixed(2)}%` : "unknown"
  return `${cand.label} / ${cand.pool} — ${cand.verdict} (need ${need}, 5h ${rem5h}, week ${remW}, ${cand.estimate.source}/${cand.estimate.confidence})`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
