/**
 * The room left in the subscriptions of the developer.
 *
 * The tool answers, for every window of every subscription, with the share that is left,
 * the time of the next reset and the time when the values were read — or with the state
 * "unknown" and the reason why it cannot know it (SRQ-QTP-008).
 *
 * The key of a subscription never leaves quotapus: the server asks the provider with it,
 * and the answer of the tool carries the numbers of the room and nothing else.
 */

import { connectTo } from "@cmoniq/cmoniq-logging"
import type { QuotapusConfig } from "./config.js"
import { resolveFiveHourMax } from "./five-hour-max.js"
import { validateLimitsAnswer } from "./limits-report.js"
import { evaluateQuotaSnapshot } from "./quota-evaluate.js"
import {
  readAllQuotaSnapshots,
  recordPolledTokenPlan,
  type ReportedQuotaWindow,
  type StoredQuotaSnapshot,
} from "./quota-store.js"
import { DEFAULT_FIT_SAFETY_FACTOR } from "./task-selector.js"
import { readTokenPlan, type PlanWindow } from "./token-plan.js"

/** The state of a subscription or of one of its windows. */
export type LimitsState = "known" | "unknown"

/** One window of a subscription: a period with a limit of its own. */
export interface LimitsWindow {
  /** The name of the window — the model and the period. */
  readonly id: string
  /** The model that the window belongs to. */
  readonly model: string
  /** The period of the window — `5h`, `week` or the name the provider gave. */
  readonly window: string
  readonly state: LimitsState
  /** Why the window is unknown. */
  readonly reason?: string
  /** The tokens that were used in the window. */
  readonly used?: number
  /** The tokens that are left in the window. */
  readonly left?: number
  /** The tokens that the window holds in all. */
  readonly total?: number
  /** The share that is left — a number between 0 and 1. */
  readonly shareLeft?: number
  /** Configured weekly share ceiling of one 5-hour window when batchRooms names this window (SRQ-QTP-018). */
  readonly fiveHourMax?: number
  /** Weekly-equivalent remaining share (`shareLeft * fiveHourMax`) for a tracked 5-hour window (SRQ-QTP-018). */
  readonly weeklyEquivalentLeft?: number
  /** The time of the next reset of the window. */
  readonly resetAt?: string
  /** The status of the window, as the provider names it. */
  readonly status?: number
  /** The time when the values were read. */
  readonly readAt: string
}

/** One subscription of the developer. */
export interface LimitsSubscription {
  /** The name of the subscription — the name of the provider. */
  readonly id: string
  /** The name that the developer knows the subscription by. */
  readonly label: string
  readonly state: LimitsState
  /** Collector or API source that produced this reading (e.g. "minimax-api", "agy-cli"). */
  readonly source?: string
  /** Machine identifier that reported this reading when pushed remotely. */
  readonly sourceMachine?: string
  /** Why the subscription is unknown. */
  readonly reason?: string
  /** A note about the subscription — the provider may report that its limit is reached. */
  readonly note?: string
  readonly windows: readonly LimitsWindow[]
}

/** The answer of the tool: the room left of every subscription. */
export interface LimitsAnswer {
  /** The time when the values were read. */
  readonly readAt: string
  /** Configured fit safety multiplier (>= 1, default 1.05) for callers performing quota fit checks. */
  readonly fitSafetyFactor?: number
  readonly subscriptions: readonly LimitsSubscription[]
}

/**
 * The subscriptions of the terms of quotapus.
 *
 * MiniMax is the only subscription with an API subscription: its provider reports the
 * room left. Claude and Google are tracked — the developer pays for them, but their room
 * left is not reported to a program of the machine.
 */
const TRACKED: readonly { readonly id: string; readonly label: string }[] = [
  { id: "minimax", label: "MiniMax" },
  { id: "claude", label: "Claude" },
  { id: "google", label: "Google" },
]

/** The provider whose subscription reports the room left through a token plan. */
const TOKEN_PLAN_PROVIDER = "minimax"

/** Source identifier recorded for live MiniMax token-plan API polls. */
const MINIMAX_API_SOURCE = "minimax-api"

/** What the reading of the room left needs. */
export interface LimitsDependencies {
  /** The configuration that serves now. */
  readonly config: () => QuotapusConfig
  /** The key of a subscription — undefined when its reference cannot be read. */
  readonly subscriptionKey: (name: string) => string | undefined
  /** Optional state directory holding persisted reported quota snapshots and JSONL history. */
  readonly stateDir?: () => string
  /** Optional override for maximum age of reported snapshots before marking unknown. */
  readonly reportedMaxAgeMs?: number
  /** The call to the provider — the tests give their own. */
  readonly fetchImpl?: typeof fetch
  /** The time of the reading — the tests give their own. */
  readonly now?: () => Date
}

/**
 * Read the room left of every subscription.
 *
 * The answer always holds every subscription: a subscription whose room left cannot be
 * read is named with its reason, and the others are read as usual. A tool that answers
 * only what it knows is a tool that hides what it does not know.
 */
export async function readLimits(dependencies: LimitsDependencies): Promise<LimitsAnswer> {
  const config = dependencies.config()
  const now = dependencies.now ?? ((): Date => new Date())
  const nowDate = now()
  const readAt = nowDate.toISOString()
  const stateDir = dependencies.stateDir?.()
  const reportedSnapshots = stateDir ? readAllQuotaSnapshots(stateDir) : []
  const snapshotById = new Map(reportedSnapshots.map((snapshot) => [snapshot.subscription, snapshot]))
  const subscriptions: LimitsSubscription[] = []
  for (const subscription of subscriptionsOf(config, reportedSnapshots)) {
    subscriptions.push(
      await readSubscription(
        subscription,
        config,
        dependencies,
        nowDate,
        readAt,
        stateDir,
        snapshotById.get(subscription.id),
      ),
    )
  }
  const answer: LimitsAnswer = {
    readAt,
    fitSafetyFactor: config.fitSafetyFactor ?? DEFAULT_FIT_SAFETY_FACTOR,
    subscriptions,
  }
  validateLimitsAnswer(answer)
  return answer
}

/**
 * The subscriptions of the answer.
 *
 * The three of the terms come first — the developer knows them by name. Any subscription
 * key in the configuration or reported snapshot in stateDir joins them so pushed providers
 * such as OpenAI Codex appear alongside MiniMax, Claude, and Google.
 */
function subscriptionsOf(
  config: QuotapusConfig,
  reportedSnapshots: readonly StoredQuotaSnapshot[],
): readonly { id: string; label: string }[] {
  const found: { id: string; label: string }[] = TRACKED.map((entry) => ({ ...entry }))
  for (const name of Object.keys(config.subscriptionKeys)) {
    if (found.some((subscription) => subscription.id === name)) continue
    found.push({ id: name, label: name })
  }
  for (const snapshot of reportedSnapshots) {
    if (found.some((subscription) => subscription.id === snapshot.subscription)) continue
    found.push({ id: snapshot.subscription, label: snapshot.label })
  }
  return found
}

/**
 * Read one subscription.
 *
 * MiniMax is polled directly via its token plan API; other subscriptions evaluate their
 * latest reported snapshot from stateDir (marking stale or past-reset windows unknown) or
 * report tracked-unknown when no snapshot has been pushed yet.
 */
async function readSubscription(
  subscription: { readonly id: string; readonly label: string },
  config: QuotapusConfig,
  dependencies: LimitsDependencies,
  nowDate: Date,
  readAt: string,
  stateDir: string | undefined,
  reportedSnapshot: StoredQuotaSnapshot | undefined,
): Promise<LimitsSubscription> {
  const unknown = (reason: string): LimitsSubscription => ({
    id: subscription.id,
    label: subscription.label,
    state: "unknown",
    reason,
    windows: [],
  })

  if (subscription.id !== TOKEN_PLAN_PROVIDER) {
    if (reportedSnapshot) {
      return evaluateQuotaSnapshot(reportedSnapshot, nowDate.getTime(), {
        ...(dependencies.reportedMaxAgeMs !== undefined
          ? { maxAgeMs: dependencies.reportedMaxAgeMs }
          : {}),
        resolveFiveHourMax: (pool) => resolveFiveHourMax(config, subscription.id, pool),
      })
    }
    return unknown(
      `the subscription of ${subscription.label} is tracked, but no quota snapshot has been reported yet (run quotapus sync-quota or push via PUT /v1/limits/${subscription.id})`,
    )
  }
  if (config.upstream.provider !== TOKEN_PLAN_PROVIDER) {
    return unknown(
      `the configuration points the upstream at "${config.upstream.provider}", so the address of the token plan of ${subscription.label} is not known`,
    )
  }
  const key = dependencies.subscriptionKey(subscription.id)
  if (!key) {
    return unknown(`the key of the subscription of ${subscription.label} cannot be read`)
  }

  const answer = await callTokenPlan({
    baseUrl: config.upstream.baseUrl,
    providerKey: key,
    timeoutSeconds: config.upstream.timeoutSeconds,
    ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
  })
  if (!answer.ok) return unknown(answer.reason)

  const plan = readTokenPlan(answer.body, readAt)
  if (!plan.ok) return unknown(plan.reason)
  const recordedSnapshot = stateDir
    ? recordPolledTokenPlan(
        stateDir,
        subscription,
        MINIMAX_API_SOURCE,
        plan.windows,
        plan.note,
        nowDate,
        readAt,
      )
    : undefined
  const effectivePlanWindows = recordedSnapshot
    ? applyEffectiveSnapshotWindows(plan.windows, recordedSnapshot.windows)
    : plan.windows
  const effectiveReadAt = recordedSnapshot ? recordedSnapshot.readAt : readAt
  const windows = windowsOf(effectivePlanWindows, effectiveReadAt, (pool) =>
    resolveFiveHourMax(config, subscription.id, pool),
  )
  return {
    id: subscription.id,
    label: subscription.label,
    state: "known",
    source: MINIMAX_API_SOURCE,
    ...(plan.note ? { note: plan.note } : {}),
    windows,
  }
}

function applyEffectiveSnapshotWindows(
  planWindows: readonly PlanWindow[],
  effectiveWindows: readonly ReportedQuotaWindow[],
): readonly PlanWindow[] {
  const byKey = new Map(effectiveWindows.map((win) => [`${win.model}:${win.window}`, win]))
  return planWindows.map((planWindow) => {
    if (planWindow.reason || planWindow.shareLeft === undefined) return planWindow
    const effective = byKey.get(`${planWindow.model}:${planWindow.window}`)
    if (!effective) return planWindow
    return {
      model: planWindow.model,
      window: planWindow.window,
      shareLeft: effective.shareLeft,
      ...(effective.resetAt !== undefined ? { resetAt: effective.resetAt } : {}),
      ...(effective.used !== undefined ? { used: effective.used } : {}),
      ...(effective.left !== undefined ? { left: effective.left } : {}),
      ...(effective.total !== undefined ? { total: effective.total } : {}),
      ...(effective.status !== undefined ? { status: effective.status } : {}),
    }
  })
}

/**
 * The windows of the plan, as the answer of the tool carries them.
 *
 * The time of the reading is the time of the whole answer: every window was read at the
 * same moment, and the moment is what makes two readings comparable.
 */
function windowsOf(
  plan: readonly PlanWindow[],
  readAt: string,
  resolveMax: (pool: string) => number | undefined,
): readonly LimitsWindow[] {
  return plan.map((window) => {
    const id = `${window.model}:${window.window}`
    const explicitReason = window.reason?.trim() || undefined
    const hasFiniteShare = typeof window.shareLeft === "number" && Number.isFinite(window.shareLeft)
    if (explicitReason !== undefined || !hasFiniteShare) {
      return {
        id,
        model: window.model,
        window: window.window,
        state: "unknown",
        reason: explicitReason ?? "the answer names no share that is left for the window",
        ...(window.left === undefined ? {} : { left: window.left }),
        ...(window.total === undefined ? {} : { total: window.total }),
        ...(window.used === undefined ? {} : { used: window.used }),
        ...(hasFiniteShare ? { shareLeft: window.shareLeft } : {}),
        ...(window.resetAt === undefined ? {} : { resetAt: window.resetAt }),
        ...(window.status === undefined ? {} : { status: window.status }),
        readAt,
      }
    }
    const clampedShare = Math.max(0, Math.min(1, window.shareLeft))
    const fiveHourMax = window.window === "5h" ? resolveMax(window.model) : undefined
    return {
      id,
      model: window.model,
      window: window.window,
      state: "known",
      shareLeft: window.shareLeft,
      ...(window.left === undefined ? {} : { left: window.left }),
      ...(window.total === undefined ? {} : { total: window.total }),
      ...(window.used === undefined ? {} : { used: window.used }),
      ...(fiveHourMax !== undefined
        ? {
            fiveHourMax,
            weeklyEquivalentLeft: clampedShare * fiveHourMax,
          }
        : {}),
      ...(window.resetAt === undefined ? {} : { resetAt: window.resetAt }),
      ...(window.status === undefined ? {} : { status: window.status }),
      readAt,
    }
  })
}

/** The result of the call of the provider. */
type CallResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: string }

/**
 * Ask the provider for the token plan.
 *
 * The key goes into the header of the call and into nothing else: the answer of the
 * provider never carries it, and the answer of the tool never carries it either.
 */
async function callTokenPlan(options: {
  readonly baseUrl: string
  readonly providerKey: string
  readonly timeoutSeconds: number
  readonly fetchImpl?: typeof fetch
}): Promise<CallResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/token_plan/remains`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, options.timeoutSeconds) * 1000)
  try {
    connectTo("providers", "http")
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers: { authorization: `Bearer ${options.providerKey}`, accept: "application/json" },
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) return { ok: false, reason: reasonOfStatus(response.status) }
    try {
      return { ok: true, body: JSON.parse(text) as unknown }
    } catch {
      return { ok: false, reason: "the answer of the provider is not JSON" }
    }
  } catch (err) {
    return { ok: false, reason: `the provider cannot be reached: ${messageOf(err)}` }
  } finally {
    clearTimeout(timer)
  }
}

/** The reason of a status of the provider. */
function reasonOfStatus(status: number): string {
  if (status === 401 || status === 403) {
    return `the provider refused the key of the subscription (status ${status})`
  }
  if (status === 429) {
    return `the provider reports that the limit of the subscription is reached (status ${status})`
  }
  return `the provider answered with the status ${status}`
}

/** The text of an error, without the stack. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
