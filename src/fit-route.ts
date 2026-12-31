/**
 * HTTP route handlers for task usage ingestion, estimation calibration, and pre-start fit checks
 * (SRQ-QTP-034, SRQ-QTP-035, SRQ-QTP-036).
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { readActiveDismissals } from "./advise-dismiss-store.js"
import { readActiveDrainLatches } from "./advise-drain-latch.js"
import { evaluateTaskFit } from "./fit.js"
import { parseFitRequestBody } from "./fit-types.js"
import { resolveFiveHourMax } from "./five-hour-max.js"
import { answerJson } from "./http-answer.js"
import { readLimits, type LimitsDependencies } from "./limits.js"
import { reportNote } from "./output.js"
import { readActiveProviderLeases } from "./provider-lease-store.js"
import { QUOTA_ANALYTICS_LOOKBACK_DAYS } from "./quota-analytics.js"
import { readQuotaHistoryForAnalytics } from "./quota-store.js"
import { summarizeCalibration } from "./task-estimator.js"
import {
  DEFAULT_OBSERVATION_RETENTION_DAYS,
  MAX_OBSERVATION_BODY_BYTES,
  parseSessionUsageInput,
  parseTaskObservationInput,
  readTaskObservations,
  recordSessionUsage,
  recordTaskObservation,
} from "./task-observation-store.js"

/** Handle `POST /v1/usage/sessions` (SRQ-QTP-034). */
export async function answerSessionUsageRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  if (request.method !== "POST") {
    answerJson(response, 405, {
      error: { kind: "method_not_allowed", message: `${request.method ?? "UNKNOWN"} not allowed on /v1/usage/sessions` },
    })
    return
  }
  const stateDir = dependencies.stateDir?.()
  if (!stateDir) {
    answerJson(response, 503, {
      error: { kind: "state_unavailable", message: "quotapus server has no stateDir configured" },
    })
    return
  }
  const body = await readJsonBody(request, MAX_OBSERVATION_BODY_BYTES)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const now = dependencies.now ? dependencies.now() : new Date()
  const parsed = parseSessionUsageInput(body.value, now.toISOString())
  if (!parsed.ok) {
    answerJson(response, 400, { error: { kind: "invalid_request", message: parsed.reason } })
    return
  }
  const stored = recordSessionUsage(stateDir, parsed.value)
  answerJson(response, 200, { ok: true, session: stored })
}

/** Handle `POST /v1/estimates/observations` (SRQ-QTP-034). */
export async function answerTaskObservationRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  if (request.method !== "POST") {
    answerJson(response, 405, {
      error: {
        kind: "method_not_allowed",
        message: `${request.method ?? "UNKNOWN"} not allowed on /v1/estimates/observations`,
      },
    })
    return
  }
  const stateDir = dependencies.stateDir?.()
  if (!stateDir) {
    answerJson(response, 503, {
      error: { kind: "state_unavailable", message: "quotapus server has no stateDir configured" },
    })
    return
  }
  const body = await readJsonBody(request, MAX_OBSERVATION_BODY_BYTES)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const parsed = parseTaskObservationInput(body.value)
  if (!parsed.ok) {
    answerJson(response, 400, { error: { kind: "invalid_request", message: parsed.reason } })
    return
  }
  const now = dependencies.now ? dependencies.now() : new Date()
  const retentionDays =
    dependencies.config().taskEstimation?.retentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS
  const stored = recordTaskObservation(stateDir, parsed.value, { now, retentionDays })
  reportNote("quotapus recorded a completed task cost observation", "quotapus.estimate.observed", {
    taskClass: stored.taskClass,
    subscription: stored.subscription ?? null,
    joinedFromSession: stored.joinedFromSession === true,
  })
  answerJson(response, 200, { ok: true, observation: stored })
}

/** Handle `GET /v1/estimates/calibration` (SRQ-QTP-034). */
export async function answerCalibrationRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  if (request.method !== "GET") {
    answerJson(response, 405, {
      error: {
        kind: "method_not_allowed",
        message: `${request.method ?? "UNKNOWN"} not allowed on /v1/estimates/calibration`,
      },
    })
    return
  }
  const now = dependencies.now ? dependencies.now() : new Date()
  const config = dependencies.config()
  const stateDir = dependencies.stateDir?.()
  const retentionDays = config.taskEstimation?.retentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS
  const observations = stateDir ? readTaskObservations(stateDir, { now, retentionDays }) : []
  const history = stateDir
    ? readQuotaHistoryForAnalytics(stateDir, {
        sinceMs: now.getTime() - QUOTA_ANALYTICS_LOOKBACK_DAYS * 86_400_000,
        untilMs: now.getTime(),
      })
    : []
  answerJson(response, 200, summarizeCalibration(observations, history, config.taskEstimation, now))
}

/** Handle `POST /v1/fit` (SRQ-QTP-036). */
export async function answerFitRoute(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: LimitsDependencies,
): Promise<void> {
  if (request.method !== "POST") {
    answerJson(response, 405, {
      error: { kind: "method_not_allowed", message: `${request.method ?? "UNKNOWN"} not allowed on /v1/fit` },
    })
    return
  }
  const body = await readJsonBody(request, MAX_OBSERVATION_BODY_BYTES)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const parsed = parseFitRequestBody(body.value)
  if (!parsed.ok) {
    answerJson(response, 400, { error: { kind: "invalid_request", message: parsed.reason } })
    return
  }

  const now = dependencies.now ? dependencies.now() : new Date()
  const config = dependencies.config()
  const stateDir = dependencies.stateDir?.()
  const limits = await readLimits(dependencies)
  const retentionDays = config.taskEstimation?.retentionDays ?? DEFAULT_OBSERVATION_RETENTION_DAYS
  const observations = stateDir ? readTaskObservations(stateDir, { now, retentionDays }) : []
  const history = stateDir
    ? readQuotaHistoryForAnalytics(stateDir, {
        sinceMs: now.getTime() - QUOTA_ANALYTICS_LOOKBACK_DAYS * 86_400_000,
        untilMs: now.getTime(),
      })
    : []
  const activeLeases = stateDir ? readActiveProviderLeases(stateDir, now) : []
  const dismissals = stateDir ? readActiveDismissals(stateDir, now) : undefined
  const drainLatches = stateDir ? readActiveDrainLatches(stateDir, now) : undefined

  const answer = evaluateTaskFit(limits, {
    query: parsed.value.query,
    ...(parsed.value.provider ? { provider: parsed.value.provider } : {}),
    ...(parsed.value.subscriptions ? { subscriptions: parsed.value.subscriptions } : {}),
    includeAllPools: parsed.value.includeAllPools,
    ...(parsed.value.safetyFactor !== undefined ? { safetyFactor: parsed.value.safetyFactor } : {}),
    ...(parsed.value.reservedShares ? { reservedShares: parsed.value.reservedShares } : {}),
    ...(parsed.value.ignoreLeaseForHolder
      ? { ignoreLeaseForHolder: parsed.value.ignoreLeaseForHolder }
      : {}),
    activeLeases,
    observations,
    history,
    ...(dismissals ? { dismissals } : {}),
    ...(drainLatches ? { drainLatches } : {}),
    resolveFiveHourMax: (subId, pool) => resolveFiveHourMax(config, subId, pool),
    ...(config.taskEstimation ? { estimationConfig: config.taskEstimation } : {}),
    now,
  })
  answerJson(response, 200, answer)
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; reason: string }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      return { ok: false, status: 413, reason: `request body exceeds maximum size of ${maxBytes} bytes` }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text.length === 0) {
    return { ok: false, status: 400, reason: "request body is empty; expected JSON object" }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    return {
      ok: false,
      status: 400,
      reason: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
