/**
 * Owner-defined subscription quota-advice policy and wording for Quotapus
 * (SRQ-QTP-025, SRQ-RIZ-079, SRQ-RIZ-109).
 *
 * Owns provider-to-subscription mapping, model overrides, freshness, urgency-ratio
 * margins, reset expiration, global and individual dismissals, disabled-owner checks,
 * and three-form advice wording so no business policy lives in the generic runtime.
 */

import {
  cmoniqToolsPath,
  isCmoniqToolEnabledForIde,
  readCmoniqToolsRegistry,
} from "@cmoniq/cmoniq-config"
import { DISMISS_ALL_TARGET } from "./advise-dismiss-store.js"
import { QUOTAPUS_TOOL } from "./registry.js"

/** Stable historical rule and wire identifier preserved from legacy rizzstructions. */
export const QUOTA_ADVICE_RULE_ID = "quota-advice"

/** Maximum age (30 minutes) of a quota-advice snapshot before treating it as stale. */
export const QUOTA_ADVICE_MAX_AGE_MS = 30 * 60 * 1000

/** Minimum urgency multiple (`#1 / active`) required before nudging a switch. */
export const QUOTA_ADVICE_MIN_URGENCY_RATIO = 1.25

/** Default subscription ownership for IDEs tied to one provider. */
export const QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP: Readonly<Record<string, string>> = {
  "claude-code": "claude",
  codex: "openai",
  antigravity: "google",
}

/** Subscriptions recognized by provider mapping and model-override inference. */
export const QUOTA_ADVICE_KNOWN_SUBSCRIPTIONS: readonly string[] = [
  "claude",
  "openai",
  "google",
  "minimax",
]

/** Subset of a quotapus `AdviceCandidate` evaluated by quota-advice policy. */
export interface QuotaAdviceCandidate {
  readonly rank?: number
  readonly subscription: string
  readonly label: string
  readonly pool: string
  readonly primaryUrgency: number
  readonly reason: string
  readonly week?: { readonly resetAt?: string }
  readonly fiveHour?: { readonly resetAt?: string }
}

/** Subset of a quotapus `AdviceDismissal` evaluated by quota-advice policy. */
export interface QuotaAdviceDismissal {
  readonly subscription: string
  readonly pool?: string
  readonly until: string
}

/** Machine-wide quota-advice snapshot evaluated by quotapus policy. */
export interface QuotaAdviceSnapshot {
  readonly readAt?: string
  readonly recommended?: readonly QuotaAdviceCandidate[]
  readonly dismissals?: readonly QuotaAdviceDismissal[]
}

/** Per-session evaluation state for deciding whether to emit a switch nudge. */
export interface QuotaAdviceSessionState {
  readonly program?: string
  readonly model?: string
  readonly advice?: QuotaAdviceSnapshot
  readonly nudgedTarget?: string
}

/** Evaluated switch recommendation ready to render into the three-form instruction. */
export interface QuotaSwitchNudge {
  readonly targetKey: string
  readonly top: QuotaAdviceCandidate
  readonly activeSubscription: string
  readonly activePool?: QuotaAdviceCandidate
}

/** Three-form instruction text matching rizzstructions prompt forms. */
export interface QuotaAdviceInstructionForms {
  readonly full: string
  readonly brief: string
  readonly nudge: string
}

/** Closed set of minimal dynamic facts published under `contribute.facts`. */
export interface QuotaAdviceContributionFacts {
  readonly targetKey: string
  readonly topSubscription: string
  readonly topLabel: string
  readonly topPool: string
  readonly topReason: string
  readonly activeSubscription: string
  readonly activeContext: string
  readonly dismissCommand: string
}

/** Infer the subscription id from an explicit model identifier when recognizable. */
export function inferSubscriptionFromModel(model: string | undefined): string | undefined {
  if (typeof model !== "string") return undefined
  const lower = model.trim().toLowerCase()
  if (lower.length === 0) return undefined
  if (lower.includes("claude") || lower.includes("anthropic")) return "claude"
  if (lower.includes("gemini") || lower.includes("google")) return "google"
  if (lower.includes("minimax")) return "minimax"
  if (
    lower.includes("codex") ||
    lower.includes("openai") ||
    /(?:^|\/)(?:gpt-|o1|o3|o4)/.test(lower)
  ) {
    return "openai"
  }
  return undefined
}

/** Resolve which subscription the current IDE session is consuming (model overrides program). */
export function resolveActiveSubscription(
  program: string | undefined,
  model: string | undefined,
): string | undefined {
  const fromModel = inferSubscriptionFromModel(model)
  if (fromModel !== undefined) return fromModel
  if (typeof program !== "string") return undefined
  const normalizedProgram = program.trim().toLowerCase()
  if (normalizedProgram.length === 0) return undefined
  return Object.hasOwn(QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP, normalizedProgram)
    ? QUOTA_ADVICE_PROGRAM_SUBSCRIPTION_MAP[normalizedProgram]
    : undefined
}

/**
 * Whether Quotapus quota-advice nudges are disabled in `cmoniq-tools.json` or via `CMONIQ_DISABLED=1`.
 *
 * Unregistered standalone installs stay enabled; malformed registries fail closed (silent).
 */
export function isQuotaAdviceOwnerDisabled(
  env: NodeJS.ProcessEnv = process.env,
  ide?: string,
): boolean {
  try {
    const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
    return !isCmoniqToolEnabledForIde(registry, {
      tool: QUOTAPUS_TOOL,
      ...(ide !== undefined ? { ide } : {}),
      env,
    })
  } catch {
    return true
  }
}

/** Whether `value` has all required finite candidate fields for quota-advice evaluation. */
export function isValidQuotaAdviceCandidate(value: unknown): value is QuotaAdviceCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Partial<QuotaAdviceCandidate>
  return (
    typeof rec.subscription === "string" &&
    rec.subscription.length > 0 &&
    typeof rec.label === "string" &&
    rec.label.length > 0 &&
    typeof rec.pool === "string" &&
    rec.pool.length > 0 &&
    typeof rec.primaryUrgency === "number" &&
    Number.isFinite(rec.primaryUrgency) &&
    typeof rec.reason === "string" &&
    rec.reason.length > 0
  )
}

/** Return the target key (`subscription/pool`) of the top recommended candidate if valid. */
export function topAdviceTargetKey(advice: QuotaAdviceSnapshot | undefined): string | undefined {
  const top = advice?.recommended?.[0]
  if (!isValidQuotaAdviceCandidate(top)) return undefined
  return `${top.subscription}/${top.pool}`
}

/** Whether any reported window reset on `candidate` has already passed or equals `nowMs`. */
export function hasExpiredAdviceReset(candidate: QuotaAdviceCandidate, nowMs: number): boolean {
  for (const resetAt of [candidate.week?.resetAt, candidate.fiveHour?.resetAt]) {
    if (typeof resetAt !== "string") continue
    const resetMs = Date.parse(resetAt)
    if (!Number.isNaN(resetMs) && resetMs <= nowMs) return true
  }
  return false
}

/** Check whether an active dismissal covers `candidate` at `nowMs`, returning the matching scope kind. */
export function matchingAdviceDismissalKind(
  candidate: QuotaAdviceCandidate,
  dismissals: readonly QuotaAdviceDismissal[] | undefined,
  nowMs: number,
): "dismissed-global" | "dismissed-subscription" | "dismissed-pool" | undefined {
  if (!Array.isArray(dismissals) || dismissals.length === 0) return undefined
  for (const entry of dismissals) {
    if (!entry || typeof entry.subscription !== "string" || typeof entry.until !== "string") {
      continue
    }
    const untilMs = Date.parse(entry.until)
    if (Number.isNaN(untilMs) || untilMs <= nowMs) continue
    if (entry.subscription === DISMISS_ALL_TARGET) return "dismissed-global"
    if (entry.subscription !== candidate.subscription) continue
    if (entry.pool === undefined) return "dismissed-subscription"
    if (entry.pool === candidate.pool) return "dismissed-pool"
  }
  return undefined
}

/** Whether an active global, subscription, or pool dismissal covers `candidate` at `nowMs`. */
export function isAdviceCandidateDismissed(
  candidate: QuotaAdviceCandidate,
  dismissals: readonly QuotaAdviceDismissal[] | undefined,
  nowMs: number,
): boolean {
  return matchingAdviceDismissalKind(candidate, dismissals, nowMs) !== undefined
}

/** Whether switching from `activePool` to `top` satisfies the 1.25x urgency margin (or active is exhausted). */
export function meetsQuotaUrgencySwitchMargin(
  top: QuotaAdviceCandidate,
  activePool: QuotaAdviceCandidate | undefined,
): boolean {
  if (activePool === undefined || activePool.primaryUrgency <= 0) return true
  return top.primaryUrgency >= activePool.primaryUrgency * QUOTA_ADVICE_MIN_URGENCY_RATIO
}

/** Evaluate whether a session should receive a one-line subscription-switch nudge right now. */
export function evaluateQuotaSwitchNudge(
  state: QuotaAdviceSessionState | undefined,
  nowMs: number,
  env?: NodeJS.ProcessEnv,
): QuotaSwitchNudge | undefined {
  if (env !== undefined && isQuotaAdviceOwnerDisabled(env, state?.program)) {
    return undefined
  }
  const advice = state?.advice
  if (!advice || typeof advice.readAt !== "string") return undefined
  const readAtMs = Date.parse(advice.readAt)
  if (
    Number.isNaN(readAtMs) ||
    nowMs - readAtMs > QUOTA_ADVICE_MAX_AGE_MS ||
    readAtMs - nowMs > QUOTA_ADVICE_MAX_AGE_MS
  ) {
    return undefined
  }
  const recommended = Array.isArray(advice.recommended)
    ? advice.recommended.filter(isValidQuotaAdviceCandidate)
    : []
  const top = recommended[0]
  if (!top || top.primaryUrgency <= 0) return undefined
  if (hasExpiredAdviceReset(top, nowMs)) return undefined
  if (isAdviceCandidateDismissed(top, advice.dismissals, nowMs)) return undefined

  const activeSubscription = resolveActiveSubscription(state?.program, state?.model)
  if (activeSubscription === undefined || activeSubscription === top.subscription) return undefined

  const activePool = recommended.find((entry) => entry.subscription === activeSubscription)
  if (!meetsQuotaUrgencySwitchMargin(top, activePool)) return undefined

  const targetKey = `${top.subscription}/${top.pool}`
  if (state?.nudgedTarget === targetKey) return undefined
  return { targetKey, top, activeSubscription, ...(activePool ? { activePool } : {}) }
}

/** Build the dismiss CLI command targeting `subscription`. */
export function quotaAdviceDismissCommand(subscription: string): string {
  return `quotapus advise dismiss --subscription ${subscription}`
}

/** Build the minimal structured `contribute.facts` payload for a matched switch nudge. */
export function buildQuotaAdviceFacts(match: QuotaSwitchNudge): QuotaAdviceContributionFacts {
  const { targetKey, top, activeSubscription, activePool } = match
  const activeContext = activePool
    ? `${activeSubscription} (${activePool.reason})`
    : `${activeSubscription} (currently unavailable or lower priority)`
  return {
    targetKey,
    topSubscription: top.subscription,
    topLabel: top.label,
    topPool: top.pool,
    topReason: top.reason,
    activeSubscription,
    activeContext,
    dismissCommand: quotaAdviceDismissCommand(top.subscription),
  }
}

/** Render the three-form conditional instruction for a matched switch nudge. */
export function renderQuotaAdviceInstruction(
  match: QuotaSwitchNudge,
): QuotaAdviceInstructionForms {
  const facts = buildQuotaAdviceFacts(match)
  const brief =
    `Mention once in one short line at the start of your reply (do not block the user's task): ` +
    `Quota tip — ${facts.topLabel} / ${facts.topPool} (${facts.topReason}) outranks ${facts.activeSubscription} right now; ` +
    `run \`quotapus advise\` for details, or say "dismiss" (runs \`${facts.dismissCommand}\`) to snooze this nudge.`
  const full =
    `${brief}\n` +
    `Active subscription context: ${facts.activeContext}. ` +
    `If the developer replies "dismiss" or asks to stop nudging, run \`${facts.dismissCommand}\` (or \`quotapus advise dismiss\` to snooze all) and continue normally.`
  const nudge =
    `Quota tip (mention in 1 line, non-blocking): ${facts.topLabel} / ${facts.topPool} (${facts.topReason}) outranks ${facts.activeSubscription}; ` +
    `dismiss with \`${facts.dismissCommand}\`.`
  return { full, brief, nudge }
}
