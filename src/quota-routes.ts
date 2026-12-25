/**
 * HTTP routes for multi-provider quota snapshot ingestion and history queries (SRQ-QTP-022).
 *
 * Mounted behind QuotapusServer's fail-closed bearer auth:
 * - `GET /v1/limits/history` — query append-only JSONL history filtered by subscription,
 *   since, until, and limit.
 * - `GET /v1/limits/:subscription` — inspect the latest persisted snapshot for one provider.
 * - `PUT /v1/limits/:subscription` — ingest a validated quota snapshot, update latest state,
 *   append JSONL history when changed or heartbeat is due, and emit `quotapus.quota.recorded`.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { answerJson } from "./http-answer.js"
import { reportNote } from "./output.js"
import { QUOTA_ANALYTICS_LOOKBACK_DAYS, analyzeQuotaHistory } from "./quota-analytics.js"
import {
  DEFAULT_QUOTA_HISTORY_LIMIT,
  MAX_QUOTA_HISTORY_LIMIT,
  isValidSubscriptionId,
  parseReportedQuotaSnapshot,
  readQuotaHistory,
  readQuotaHistoryForAnalytics,
  readQuotaSnapshot,
  recordQuotaSnapshot,
} from "./quota-store.js"

/** Allowed query parameter keys on GET /v1/limits/history. */
const ALLOWED_HISTORY_PARAMS = new Set(["subscription", "since", "until", "limit", "summary"])

/** Dependencies for handling `/v1/limits/*` management routes. */
export interface QuotaRouteOptions {
  readonly stateDir: () => string
  readonly onScheduleChange: () => void
  readonly now: () => Date
  readonly readJsonBody: (
    request: IncomingMessage,
  ) => Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly status: number; readonly reason: string }
  >
}

/** Handle `/v1/limits/history` and `/v1/limits/:subscription`; returns true when matched. */
export async function handleQuotaRoute(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  options: QuotaRouteOptions,
): Promise<boolean> {
  const method = request.method ?? "GET"

  if (path === "/v1/limits/history") {
    if (method !== "GET") {
      answerJson(response, 405, {
        error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` },
      })
      return true
    }
    const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1")
    for (const key of parsedUrl.searchParams.keys()) {
      if (!ALLOWED_HISTORY_PARAMS.has(key)) {
        answerJson(response, 400, {
          error: {
            kind: "invalid_request",
            message: `unknown query parameter "${key}"; allowed: ${[...ALLOWED_HISTORY_PARAMS].join(", ")}`,
          },
        })
        return true
      }
    }

    const subscription = parsedUrl.searchParams.get("subscription")?.trim() || undefined
    if (subscription !== undefined && !isValidSubscriptionId(subscription)) {
      answerJson(response, 400, {
        error: {
          kind: "invalid_request",
          message: `invalid subscription filter: ${JSON.stringify(subscription)}`,
        },
      })
      return true
    }

    const sinceRaw = parsedUrl.searchParams.get("since")?.trim() || undefined
    let sinceMs: number | undefined
    if (sinceRaw !== undefined) {
      sinceMs = Date.parse(sinceRaw)
      if (Number.isNaN(sinceMs)) {
        answerJson(response, 400, {
          error: { kind: "invalid_request", message: `invalid since timestamp: ${JSON.stringify(sinceRaw)}` },
        })
        return true
      }
    }

    const untilRaw = parsedUrl.searchParams.get("until")?.trim() || undefined
    let untilMs: number | undefined
    if (untilRaw !== undefined) {
      untilMs = Date.parse(untilRaw)
      if (Number.isNaN(untilMs)) {
        answerJson(response, 400, {
          error: { kind: "invalid_request", message: `invalid until timestamp: ${JSON.stringify(untilRaw)}` },
        })
        return true
      }
    }

    const limitRaw = parsedUrl.searchParams.get("limit")?.trim() || undefined
    let limit = DEFAULT_QUOTA_HISTORY_LIMIT
    if (limitRaw !== undefined) {
      if (!/^\d+$/.test(limitRaw)) {
        answerJson(response, 400, {
          error: {
            kind: "invalid_request",
            message: `limit must be a positive integer (1..${MAX_QUOTA_HISTORY_LIMIT}), got ${JSON.stringify(limitRaw)}`,
          },
        })
        return true
      }
      const parsedLimit = Number.parseInt(limitRaw, 10)
      if (parsedLimit < 1 || parsedLimit > MAX_QUOTA_HISTORY_LIMIT) {
        answerJson(response, 400, {
          error: {
            kind: "invalid_request",
            message: `limit must be between 1 and ${MAX_QUOTA_HISTORY_LIMIT}, got ${parsedLimit}`,
          },
        })
        return true
      }
      limit = parsedLimit
    }

    const summaryRaw = parsedUrl.searchParams.get("summary")
    let wantSummary = false
    if (summaryRaw !== null) {
      const normalized = summaryRaw.trim().toLowerCase()
      if (normalized === "1" || normalized === "true") {
        wantSummary = true
      } else if (normalized === "0" || normalized === "false") {
        wantSummary = false
      } else {
        answerJson(response, 400, {
          error: {
            kind: "invalid_request",
            message: `invalid summary flag ${JSON.stringify(summaryRaw)}; expected 1, true, 0, or false`,
          },
        })
        return true
      }
    }

    const entries = readQuotaHistory(options.stateDir(), {
      ...(subscription ? { subscription } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      limit,
    })
    if (!wantSummary) {
      answerJson(response, 200, { entries })
      return true
    }

    const now = options.now()
    const summaryEntries =
      limitRaw !== undefined
        ? entries
        : readQuotaHistoryForAnalytics(options.stateDir(), {
            ...(subscription ? { subscription } : {}),
            sinceMs:
              sinceMs !== undefined
                ? sinceMs
                : now.getTime() - QUOTA_ANALYTICS_LOOKBACK_DAYS * 86_400_000,
            ...(untilMs !== undefined ? { untilMs } : {}),
          })
    const summary = analyzeQuotaHistory(summaryEntries, {
      now,
      ...(sinceRaw ? { since: sinceRaw } : {}),
      ...(untilRaw ? { until: untilRaw } : {}),
    })
    answerJson(response, 200, { entries, summary })
    return true
  }

  if (!path.startsWith("/v1/limits/")) return false
  const subscription = decodeURIComponent(path.slice("/v1/limits/".length))
  if (!isValidSubscriptionId(subscription)) {
    answerJson(response, 400, {
      error: {
        kind: "invalid_request",
        message: `invalid subscription id: ${JSON.stringify(subscription)}`,
      },
    })
    return true
  }

  if (method === "GET") {
    const snapshot = readQuotaSnapshot(options.stateDir(), subscription)
    if (!snapshot) {
      answerJson(response, 404, {
        error: {
          kind: "not_found",
          message: `no quota snapshot recorded for subscription "${subscription}"`,
        },
      })
      return true
    }
    answerJson(response, 200, { snapshot })
    return true
  }

  if (method === "PUT") {
    const body = await options.readJsonBody(request)
    if (!body.ok) {
      answerJson(response, body.status, {
        error: { kind: "invalid_request", message: body.reason },
      })
      return true
    }
    const now = options.now()
    const parsed = parseReportedQuotaSnapshot(subscription, body.value, now)
    if (!parsed.ok) {
      answerJson(response, 400, {
        error: { kind: "invalid_request", message: parsed.reason },
      })
      return true
    }
    const result = recordQuotaSnapshot(options.stateDir(), parsed.value, { now })
    if (result.recordedHistory) {
      reportNote("quotapus recorded provider quota snapshot", "quotapus.quota.recorded", {
        subscription: result.snapshot.subscription,
        source: result.snapshot.source,
        ...(result.snapshot.sourceMachine ? { source_machine: result.snapshot.sourceMachine } : {}),
        windows: result.snapshot.windows.length,
        read_at: result.snapshot.readAt,
      })
    }
    options.onScheduleChange()
    answerJson(response, 200, {
      snapshot: result.snapshot,
      recordedHistory: result.recordedHistory,
    })
    return true
  }

  answerJson(response, 405, {
    error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` },
  })
  return true
}
