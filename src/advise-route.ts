/**
 * HTTP route handlers for `GET /v1/advise`, `POST /v1/advise/dismiss`, and
 * `DELETE /v1/advise/dismiss` (SRQ-QTP-024, SRQ-QTP-025).
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { adviseSubscriptions, type AdviceAnswer } from "./advise.js"
import {
  addAdviceDismissal,
  clearAdviceDismissals,
  readActiveDismissals,
} from "./advise-dismiss-store.js"
import { readActiveDrainLatches, syncDrainLatches } from "./advise-drain-latch.js"
import { resolveFiveHourMax } from "./five-hour-max.js"
import { answerJson } from "./http-answer.js"
import { readLimits, type LimitsDependencies } from "./limits.js"
import { reportNote } from "./output.js"
import { QUOTA_ANALYTICS_LOOKBACK_DAYS } from "./quota-analytics.js"
import { isValidSubscriptionId, readQuotaHistoryForAnalytics } from "./quota-store.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"

/** Allowed query parameter keys on `GET /v1/advise`. */
const ALLOWED_ADVISE_PARAMS = new Set(["subscription", "subscriptions", "allPools"])

/** Allowed query parameter keys on `DELETE /v1/advise/dismiss`. */
const ALLOWED_CLEAR_PARAMS = new Set(["subscription", "pool"])

/** Maximum JSON body size accepted by `POST /v1/advise/dismiss` (16 KiB). */
const MAX_DISMISS_BODY_BYTES = 16_384

/** Compute full advice including active dismissals from `stateDir` when configured. */
export async function computeCurrentAdvice(
  dependencies: LimitsDependencies,
  options: {
    readonly subscription?: string
    readonly subscriptions?: readonly string[]
    readonly includeAllPools?: boolean
  } = {},
): Promise<AdviceAnswer> {
  const now = dependencies.now ? dependencies.now() : new Date()
  const config = dependencies.config()
  const limits = await readLimits(dependencies)
  const stateDir = dependencies.stateDir?.()
  const dismissals = stateDir ? readActiveDismissals(stateDir, now) : undefined
  const drainLatches = stateDir ? readActiveDrainLatches(stateDir, now) : undefined
  const requestedSubs =
    options.subscriptions && options.subscriptions.length > 0
      ? options.subscriptions
      : options.subscription !== undefined
        ? [options.subscription]
        : undefined
  const singleSub = requestedSubs?.length === 1 ? requestedSubs[0] : undefined
  const history = stateDir
    ? readQuotaHistoryForAnalytics(stateDir, {
        ...(singleSub !== undefined ? { subscription: singleSub } : {}),
        sinceMs: now.getTime() - QUOTA_ANALYTICS_LOOKBACK_DAYS * 86_400_000,
        untilMs: now.getTime(),
      })
    : undefined
  const advice = adviseSubscriptions(limits, {
    includeAllPools: options.includeAllPools === true,
    ...(requestedSubs !== undefined ? { subscriptions: requestedSubs } : {}),
    ...(dismissals !== undefined ? { dismissals } : {}),
    ...(drainLatches !== undefined && drainLatches.length > 0 ? { drainLatches } : {}),
    ...(history !== undefined && history.length > 0 ? { history } : {}),
    resolveFiveHourMax: (subscriptionId, pool) => resolveFiveHourMax(config, subscriptionId, pool),
    now,
  })
  if (stateDir) {
    syncDrainLatches(stateDir, limits, advice.recommended, now)
  }
  return advice
}

/** Handle `/v1/advise` behind `QuotapusServer`'s fail-closed bearer auth. */
export async function answerAdviseRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  if (request.method !== "GET") {
    answerJson(response, 405, {
      error: {
        kind: "method_not_allowed",
        message: `${request.method ?? "UNKNOWN"} not allowed on /v1/advise`,
      },
    })
    return
  }

  const parsedUrl = new URL(request.url ?? "/v1/advise", "http://127.0.0.1")
  for (const key of parsedUrl.searchParams.keys()) {
    if (!ALLOWED_ADVISE_PARAMS.has(key)) {
      answerJson(response, 400, {
        error: {
          kind: "invalid_request",
          message: `unknown query parameter "${key}"; allowed: ${[...ALLOWED_ADVISE_PARAMS].join(", ")}`,
        },
      })
      return
    }
  }

  const parsedSubs = parseAdviseSubscriptionsQuery(parsedUrl.searchParams)
  if (!parsedSubs.ok) {
    answerJson(response, 400, {
      error: {
        kind: "invalid_request",
        message: parsedSubs.reason,
      },
    })
    return
  }
  const subscriptions = parsedSubs.value

  const allPoolsRaw = parsedUrl.searchParams.get("allPools")
  let includeAllPools = false
  if (allPoolsRaw !== null) {
    const normalized = allPoolsRaw.trim().toLowerCase()
    if (normalized === "1" || normalized === "true") {
      includeAllPools = true
    } else if (normalized === "0" || normalized === "false") {
      includeAllPools = false
    } else {
      answerJson(response, 400, {
        error: {
          kind: "invalid_request",
          message: `invalid allPools flag ${JSON.stringify(allPoolsRaw)}; expected 1, true, 0, or false`,
        },
      })
      return
    }
  }

  const advice = await computeCurrentAdvice(dependencies, {
    includeAllPools,
    ...(subscriptions !== undefined ? { subscriptions } : {}),
  })
  if (subscriptions === undefined && !includeAllPools) {
    const stateDir = dependencies.stateDir?.()
    const now = dependencies.now ? dependencies.now() : new Date()
    void publishQuotaAdviceToRizzstructions(advice, {
      ...(stateDir ? { stateDir } : {}),
      nowMs: now.getTime(),
    })
  }
  answerJson(response, 200, advice)
}

function parseAdviseSubscriptionsQuery(
  searchParams: URLSearchParams,
): { readonly ok: true; readonly value: readonly string[] | undefined } | { readonly ok: false; readonly reason: string } {
  const singleParams = searchParams.getAll("subscription")
  const listParams = searchParams.getAll("subscriptions")
  if (singleParams.length > 0 && listParams.length > 0) {
    return { ok: false, reason: "pass either subscription or subscriptions query parameter, not both" }
  }
  if (singleParams.length === 0 && listParams.length === 0) {
    return { ok: true, value: undefined }
  }
  const collected: string[] = []
  if (singleParams.length > 0) {
    for (const raw of singleParams) {
      const trimmed = raw.trim()
      if (!isValidSubscriptionId(trimmed)) {
        return { ok: false, reason: `invalid subscription filter: ${JSON.stringify(raw)}` }
      }
      collected.push(trimmed)
    }
    return { ok: true, value: [...new Set(collected)] }
  }
  for (const raw of listParams) {
    if (raw.trim().length === 0) {
      return { ok: false, reason: "subscriptions query parameter must be a non-empty list of subscription ids" }
    }
    for (const part of raw.split(",")) {
      const trimmed = part.trim()
      if (trimmed.length === 0 || !isValidSubscriptionId(trimmed)) {
        return { ok: false, reason: `invalid entry in subscriptions filter: ${JSON.stringify(part)}` }
      }
      collected.push(trimmed)
    }
  }
  return { ok: true, value: [...new Set(collected)] }
}

/** Handle `POST /v1/advise/dismiss` and `DELETE /v1/advise/dismiss` (SRQ-QTP-025). */
export async function answerAdviseDismissRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  const method = request.method ?? "GET"
  if (method !== "POST" && method !== "DELETE") {
    answerJson(response, 405, {
      error: { kind: "method_not_allowed", message: `${method} not allowed on /v1/advise/dismiss` },
    })
    return
  }

  const stateDir = dependencies.stateDir?.()
  if (!stateDir) {
    answerJson(response, 503, {
      error: {
        kind: "state_unavailable",
        message: "quotapus server has no stateDir configured for persisting advice dismissals",
      },
    })
    return
  }

  const now = dependencies.now ? dependencies.now() : new Date()
  if (method === "POST") {
    const body = await readDismissJsonBody(request)
    if (!body.ok) {
      answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
      return
    }
    const added = addAdviceDismissal(stateDir, body.value, now)
    if (!added.ok) {
      answerJson(response, 400, { error: { kind: "invalid_request", message: added.reason } })
      return
    }
    const advice = await computeCurrentAdvice(dependencies)
    void publishQuotaAdviceToRizzstructions(advice, { stateDir, nowMs: now.getTime() })
    reportNote("quotapus dismissed subscription advice nudge", "quotapus.advise.dismissed", {
      subscription: added.dismissal.subscription,
      ...(added.dismissal.pool ? { pool: added.dismissal.pool } : {}),
      until: added.dismissal.until,
    })
    answerJson(response, 200, { dismissal: added.dismissal, active: added.active, advice })
    return
  }

  const parsedUrl = new URL(request.url ?? "/v1/advise/dismiss", "http://127.0.0.1")
  for (const key of parsedUrl.searchParams.keys()) {
    if (!ALLOWED_CLEAR_PARAMS.has(key)) {
      answerJson(response, 400, {
        error: {
          kind: "invalid_request",
          message: `unknown query parameter "${key}"; allowed: ${[...ALLOWED_CLEAR_PARAMS].join(", ")}`,
        },
      })
      return
    }
  }
  const subRaw = parsedUrl.searchParams.get("subscription")?.trim() || undefined
  if (subRaw !== undefined && subRaw !== "*" && !isValidSubscriptionId(subRaw)) {
    answerJson(response, 400, {
      error: { kind: "invalid_request", message: `invalid subscription filter: ${JSON.stringify(subRaw)}` },
    })
    return
  }
  const poolRaw = parsedUrl.searchParams.get("pool")?.trim() || undefined
  const cleared = clearAdviceDismissals(
    stateDir,
    { ...(subRaw ? { subscription: subRaw } : {}), ...(poolRaw ? { pool: poolRaw } : {}) },
    now,
  )
  const advice = await computeCurrentAdvice(dependencies)
  void publishQuotaAdviceToRizzstructions(advice, { stateDir, nowMs: now.getTime() })
  reportNote("quotapus cleared subscription advice dismissals", "quotapus.advise.dismiss_cleared", {
    removed: cleared.removed,
  })
  answerJson(response, 200, { removed: cleared.removed, active: cleared.active, advice })
}

async function readDismissJsonBody(
  request: IncomingMessage,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: number; readonly reason: string }
> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_DISMISS_BODY_BYTES) {
      return { ok: false, status: 413, reason: `request body exceeds ${MAX_DISMISS_BODY_BYTES} bytes` }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text.length === 0) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    return { ok: false, status: 400, reason: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` }
  }
}
