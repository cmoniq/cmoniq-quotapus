/**
 * HTTP route handler for `GET /v1/advise` (SRQ-QTP-024).
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { adviseSubscriptions } from "./advise.js"
import { answerJson } from "./http-answer.js"
import { readLimits, type LimitsDependencies } from "./limits.js"
import { isValidSubscriptionId } from "./quota-store.js"

/** Allowed query parameter keys on `GET /v1/advise`. */
const ALLOWED_ADVISE_PARAMS = new Set(["subscription", "allPools"])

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

  const subscriptionRaw = parsedUrl.searchParams.get("subscription")
  let subscription: string | undefined
  if (subscriptionRaw !== null) {
    const trimmed = subscriptionRaw.trim()
    if (!isValidSubscriptionId(trimmed)) {
      answerJson(response, 400, {
        error: {
          kind: "invalid_request",
          message: `invalid subscription filter: ${JSON.stringify(subscriptionRaw)}`,
        },
      })
      return
    }
    subscription = trimmed
  }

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

  const limits = await readLimits(dependencies)
  const advice = adviseSubscriptions(limits, {
    includeAllPools,
    ...(subscription !== undefined ? { subscription } : {}),
    ...(dependencies.now ? { now: dependencies.now() } : {}),
  })
  answerJson(response, 200, advice)
}
