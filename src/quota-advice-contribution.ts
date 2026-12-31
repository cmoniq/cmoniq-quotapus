/**
 * Generic contribution contract decision planner and `POST /state` envelope builder for
 * Quotapus's `quotapus/quota-advice` contribution (SRQ-QTP-025, SRQ-RIZ-109, SRQ-RIZ-111).
 */

import {
  QUOTA_ADVICE_KNOWN_SUBSCRIPTIONS,
  QUOTA_ADVICE_MAX_AGE_MS,
  QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP,
  buildQuotaAdviceFacts,
  hasExpiredAdviceReset,
  isQuotaAdviceOwnerDisabled,
  isValidQuotaAdviceCandidate,
  matchingAdviceDismissalKind,
  meetsQuotaUrgencySwitchMargin,
  quotaAdviceDismissCommand,
  type QuotaAdviceCandidate,
  type QuotaAdviceContributionFacts,
  type QuotaAdviceSnapshot,
} from "./quota-advice-policy.js"
import { QUOTAPUS_TOOL } from "./registry.js"

/** Local contribution identifier declared in `quotapus/rizzdeck/rizzdeck.json`. */
export const QUOTA_ADVICE_CONTRIBUTION_ID = "quota-advice"

/** Canonical owner-scoped contribution reference `<owner>/<id>`. */
export const QUOTA_ADVICE_CONTRIBUTION_REF = `${QUOTAPUS_TOOL}/${QUOTA_ADVICE_CONTRIBUTION_ID}`

/** Supported generic contribution contract version (`SRQ-RIZ-111`). */
export const QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION = 1

/** Fallback label used in machine-wide wording when multiple subscriptions are eligible. */
const MACHINE_ACTIVE_SUBSCRIPTION_LABEL = "your active subscription"

/** Compiled rizzplay content reference bound into active contribution envelopes. */
export interface QuotaAdviceContributionContentRef {
  readonly ref: string
  readonly digest: string
}

/** Publication-level safe session match predicate allowed by `contributionContract: 1`. */
export interface QuotaAdviceContributionMatch {
  readonly programs?: readonly string[]
  readonly excludePrograms?: readonly string[]
}

/** Active `POST /state` `contribute` envelope for `quotapus/quota-advice`. */
export interface ActiveQuotaAdviceContributionEnvelope {
  readonly owner: typeof QUOTAPUS_TOOL
  readonly id: typeof QUOTA_ADVICE_CONTRIBUTION_ID
  readonly revision: number
  readonly contract: typeof QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION
  readonly content: QuotaAdviceContributionContentRef
  readonly facts: QuotaAdviceContributionFacts
  readonly observedAt: string
  readonly expiresAt: string
  readonly match?: QuotaAdviceContributionMatch
}

/** Withdrawal `POST /state` `contribute` envelope for `quotapus/quota-advice`. */
export interface WithdrawQuotaAdviceContributionEnvelope {
  readonly owner: typeof QUOTAPUS_TOOL
  readonly id: typeof QUOTA_ADVICE_CONTRIBUTION_ID
  readonly revision: number
  readonly contract: typeof QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION
  readonly withdraw: true
}

/** Wire request body sent to `POST /state` (`scope: "machine"`) under `contributionContract: 1`. */
export interface QuotaAdviceContributionRequest {
  readonly program: typeof QUOTAPUS_TOOL
  readonly scope: "machine"
  readonly contribute:
    | ActiveQuotaAdviceContributionEnvelope
    | WithdrawQuotaAdviceContributionEnvelope
}

/** Machine-wide suppression reasons explaining why Quotapus stays silent or withdraws. */
export type QuotaAdviceSuppressionReason =
  | "owner-disabled"
  | "invalid-timestamp"
  | "stale-snapshot"
  | "future-snapshot"
  | "no-candidate"
  | "non-positive-urgency"
  | "reset-expired"
  | "dismissed-global"
  | "dismissed-subscription"
  | "dismissed-pool"
  | "no-eligible-switch"

/** Outcome of evaluating a machine-wide advice snapshot under Quotapus policy. */
export type MachineQuotaAdviceDecision =
  | {
      readonly action: "publish"
      readonly targetKey: string
      readonly top: QuotaAdviceCandidate
      readonly observedAt: string
      readonly expiresAt: string
      readonly eligiblePrograms: readonly string[]
      readonly excludedPrograms: readonly string[]
      readonly eligibleSubscriptions: readonly string[]
      readonly suppressedSubscriptions: readonly string[]
      readonly facts: QuotaAdviceContributionFacts
      readonly match?: QuotaAdviceContributionMatch
    }
  | {
      readonly action: "withdraw"
      readonly suppressionReason: QuotaAdviceSuppressionReason
      readonly observedAt?: string
      readonly targetKey?: string
    }

/** Options controlling machine-wide quota-advice policy evaluation. */
export interface EvaluateMachineQuotaAdviceOptions {
  readonly nowMs?: number
  readonly env?: NodeJS.ProcessEnv
}

/**
 * Compute the earliest `expiresAt` timestamp for a valid top candidate and snapshot `readAtMs`.
 *
 * Encodes both window-reset expiration (`resetMs <= nowMs`) and freshness expiration
 * (`nowMs - readAtMs > QUOTA_ADVICE_MAX_AGE_MS`, i.e., expires at `readAtMs + 30m + 1ms`).
 */
export function computeQuotaAdviceExpiresAt(
  readAtMs: number,
  top: QuotaAdviceCandidate,
): string {
  let expiresAtMs = readAtMs + QUOTA_ADVICE_MAX_AGE_MS + 1
  for (const resetAt of [top.week?.resetAt, top.fiveHour?.resetAt]) {
    if (typeof resetAt !== "string") continue
    const resetMs = Date.parse(resetAt)
    if (!Number.isNaN(resetMs) && resetMs < expiresAtMs) {
      expiresAtMs = resetMs
    }
  }
  return new Date(Math.max(readAtMs, expiresAtMs)).toISOString()
}

/**
 * Evaluate a machine-wide advice snapshot and decide whether Quotapus should publish an
 * active generic contribution or suppress/withdraw it.
 */
export function evaluateMachineQuotaAdvice(
  advice: QuotaAdviceSnapshot | undefined,
  options: EvaluateMachineQuotaAdviceOptions = {},
): MachineQuotaAdviceDecision {
  const nowMs = options.nowMs ?? Date.now()
  if (options.env !== undefined && isQuotaAdviceOwnerDisabled(options.env)) {
    return { action: "withdraw", suppressionReason: "owner-disabled" }
  }
  if (!advice || typeof advice.readAt !== "string") {
    return { action: "withdraw", suppressionReason: "invalid-timestamp" }
  }
  const readAtMs = Date.parse(advice.readAt)
  if (Number.isNaN(readAtMs)) {
    return { action: "withdraw", suppressionReason: "invalid-timestamp" }
  }
  if (nowMs - readAtMs > QUOTA_ADVICE_MAX_AGE_MS) {
    return { action: "withdraw", suppressionReason: "stale-snapshot", observedAt: advice.readAt }
  }
  if (readAtMs - nowMs > QUOTA_ADVICE_MAX_AGE_MS) {
    return { action: "withdraw", suppressionReason: "future-snapshot", observedAt: advice.readAt }
  }

  const recommended = Array.isArray(advice.recommended)
    ? advice.recommended.filter(isValidQuotaAdviceCandidate)
    : []
  const top = recommended[0]
  if (!top) {
    return { action: "withdraw", suppressionReason: "no-candidate", observedAt: advice.readAt }
  }
  const targetKey = `${top.subscription}/${top.pool}`
  if (top.primaryUrgency <= 0) {
    return {
      action: "withdraw",
      suppressionReason: "non-positive-urgency",
      observedAt: advice.readAt,
      targetKey,
    }
  }
  if (hasExpiredAdviceReset(top, nowMs)) {
    return {
      action: "withdraw",
      suppressionReason: "reset-expired",
      observedAt: advice.readAt,
      targetKey,
    }
  }
  const dismissalKind = matchingAdviceDismissalKind(top, advice.dismissals, nowMs)
  if (dismissalKind !== undefined) {
    return {
      action: "withdraw",
      suppressionReason: dismissalKind,
      observedAt: advice.readAt,
      targetKey,
    }
  }

  const subscriptionUniverse = new Set<string>(QUOTA_ADVICE_KNOWN_SUBSCRIPTIONS)
  for (const candidate of recommended) subscriptionUniverse.add(candidate.subscription)

  const eligibleSubscriptions: string[] = []
  const suppressedSubscriptions: string[] = []
  for (const subscription of subscriptionUniverse) {
    if (subscription === top.subscription) {
      suppressedSubscriptions.push(subscription)
      continue
    }
    const activePool = recommended.find((entry) => entry.subscription === subscription)
    if (meetsQuotaUrgencySwitchMargin(top, activePool)) {
      eligibleSubscriptions.push(subscription)
    } else {
      suppressedSubscriptions.push(subscription)
    }
  }
  if (eligibleSubscriptions.length === 0) {
    return {
      action: "withdraw",
      suppressionReason: "no-eligible-switch",
      observedAt: advice.readAt,
      targetKey,
    }
  }

  const eligibleSet = new Set(eligibleSubscriptions)
  const eligiblePrograms: string[] = []
  const excludedPrograms: string[] = []
  for (const [program, subscription] of Object.entries(QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP)) {
    if (options.env !== undefined && isQuotaAdviceOwnerDisabled(options.env, program)) {
      excludedPrograms.push(program)
      continue
    }
    if (eligibleSet.has(subscription)) eligiblePrograms.push(program)
    else excludedPrograms.push(program)
  }

  return {
    action: "publish",
    targetKey,
    top,
    observedAt: advice.readAt,
    expiresAt: computeQuotaAdviceExpiresAt(readAtMs, top),
    eligiblePrograms,
    excludedPrograms,
    eligibleSubscriptions,
    suppressedSubscriptions,
    facts: buildMachineFacts(targetKey, top, eligibleSubscriptions, recommended),
    ...(excludedPrograms.length > 0 ? { match: { excludePrograms: excludedPrograms } } : {}),
  }
}

/** Build the `POST /state` (`scope: "machine"`) generic contribution request for `decision`. */
export function buildQuotaAdviceContributionRequest(
  decision: MachineQuotaAdviceDecision,
  options: {
    readonly content: QuotaAdviceContributionContentRef
    readonly revision: number
  },
): QuotaAdviceContributionRequest {
  if (!Number.isInteger(options.revision) || options.revision < 1) {
    throw new Error(`Invalid quota-advice contribution revision: ${options.revision}`)
  }
  if (decision.action === "withdraw") {
    return {
      program: QUOTAPUS_TOOL,
      scope: "machine",
      contribute: {
        owner: QUOTAPUS_TOOL,
        id: QUOTA_ADVICE_CONTRIBUTION_ID,
        revision: options.revision,
        contract: QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION,
        withdraw: true,
      },
    }
  }
  return {
    program: QUOTAPUS_TOOL,
    scope: "machine",
    contribute: {
      owner: QUOTAPUS_TOOL,
      id: QUOTA_ADVICE_CONTRIBUTION_ID,
      revision: options.revision,
      contract: QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION,
      content: options.content,
      facts: decision.facts,
      observedAt: decision.observedAt,
      expiresAt: decision.expiresAt,
      ...(decision.match !== undefined ? { match: decision.match } : {}),
    },
  }
}

function buildMachineFacts(
  targetKey: string,
  top: QuotaAdviceCandidate,
  eligibleSubscriptions: readonly string[],
  recommended: readonly QuotaAdviceCandidate[],
): QuotaAdviceContributionFacts {
  if (eligibleSubscriptions.length === 1) {
    const activeSubscription = eligibleSubscriptions[0]!
    const activePool = recommended.find((entry) => entry.subscription === activeSubscription)
    return buildQuotaAdviceFacts({
      targetKey,
      top,
      activeSubscription,
      ...(activePool ? { activePool } : {}),
    })
  }
  return {
    targetKey,
    topSubscription: top.subscription,
    topLabel: top.label,
    topPool: top.pool,
    topReason: top.reason,
    activeSubscription: MACHINE_ACTIVE_SUBSCRIPTION_LABEL,
    activeContext: `${MACHINE_ACTIVE_SUBSCRIPTION_LABEL} (lower priority or unavailable compared to ${top.label} / ${top.pool})`,
    dismissCommand: quotaAdviceDismissCommand(top.subscription),
  }
}
