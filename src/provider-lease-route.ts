/**
 * HTTP routes for exclusive per-subscription provider run leases (SRQ-QTP-033).
 *
 * Mounted behind `QuotapusServer`'s fail-closed bearer auth:
 * - `GET /v1/leases` — list active unexpired leases (tokens redacted)
 * - `GET /v1/leases/:subscription` — inspect active lease for one subscription (token redacted)
 * - `POST /v1/leases/:subscription` (or `/acquire`) — atomically acquire lease
 * - `POST /v1/leases/:subscription/renew` — extend lease with matching `leaseToken`
 * - `POST /v1/leases/:subscription/release` (or `DELETE /v1/leases/:subscription`) — release with matching `leaseToken`
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { answerJson } from "./http-answer.js"
import { reportNote } from "./output.js"
import {
  acquireProviderLease,
  readActiveProviderLease,
  readActiveProviderLeases,
  releaseProviderLease,
  renewProviderLease,
  type ProviderLeaseBounds,
} from "./provider-lease-store.js"
import { isValidSubscriptionId } from "./quota-store.js"

/** Maximum JSON body size accepted by `/v1/leases/*` routes (16 KiB). */
const MAX_LEASE_BODY_BYTES = 16_384

const ALLOWED_ACQUIRE_KEYS = new Set(["holder", "ttlSeconds"])
const ALLOWED_RENEW_KEYS = new Set(["leaseToken", "ttlSeconds"])
const ALLOWED_RELEASE_KEYS = new Set(["leaseToken"])

/** Dependencies passed from `QuotapusServer` to handle `/v1/leases*`. */
export interface ProviderLeaseRouteOptions {
  readonly stateDir?: () => string
  readonly bounds?: () => ProviderLeaseBounds | undefined
  readonly now?: () => Date
}

/** Handle `/v1/leases` and `/v1/leases/*` behind bearer auth. */
export async function answerProviderLeaseRoute(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  options: ProviderLeaseRouteOptions,
): Promise<void> {
  const method = request.method ?? "GET"
  const stateDir = options.stateDir?.()
  if (!stateDir) {
    answerJson(response, 503, {
      error: {
        kind: "state_unavailable",
        message: "quotapus server has no stateDir configured for persisting provider run leases",
      },
    })
    return
  }
  const now = options.now ? options.now() : new Date()
  const bounds = options.bounds?.()

  if (path === "/v1/leases") {
    if (method !== "GET") {
      answerJson(response, 405, {
        error: { kind: "method_not_allowed", message: `${method} not allowed on /v1/leases` },
      })
      return
    }
    answerJson(response, 200, { leases: readActiveProviderLeases(stateDir, now) })
    return
  }

  const segments = path
    .slice("/v1/leases/".length)
    .split("/")
    .map((part) => decodeURIComponent(part))
  if (segments.length === 0 || segments.length > 2) {
    answerJson(response, 404, { error: { kind: "not_found", message: `there is no route ${path}` } })
    return
  }

  const subscription = segments[0] ?? ""
  const action = segments[1]
  if (!isValidSubscriptionId(subscription)) {
    answerJson(response, 400, {
      error: { kind: "invalid_request", message: `invalid subscription id: ${JSON.stringify(subscription)}` },
    })
    return
  }

  if (action === undefined) {
    if (method === "GET") {
      const lease = readActiveProviderLease(stateDir, subscription, now)
      if (!lease) {
        answerJson(response, 404, {
          error: { kind: "lease_not_found", message: `no active lease for subscription "${subscription}"` },
        })
        return
      }
      answerJson(response, 200, { lease })
      return
    }
    if (method === "POST") {
      await handleAcquire(request, response, stateDir, subscription, now, bounds)
      return
    }
    if (method === "DELETE") {
      await handleRelease(request, response, stateDir, subscription, now, true)
      return
    }
    answerJson(response, 405, {
      error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` },
    })
    return
  }

  if (method !== "POST") {
    answerJson(response, 405, {
      error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` },
    })
    return
  }
  if (action === "acquire") {
    await handleAcquire(request, response, stateDir, subscription, now, bounds)
    return
  }
  if (action === "renew") {
    await handleRenew(request, response, stateDir, subscription, now, bounds)
    return
  }
  if (action === "release") {
    await handleRelease(request, response, stateDir, subscription, now, false)
    return
  }
  answerJson(response, 404, { error: { kind: "not_found", message: `there is no route ${path}` } })
}

async function handleAcquire(
  request: IncomingMessage,
  response: ServerResponse,
  stateDir: string,
  subscription: string,
  now: Date,
  bounds: ProviderLeaseBounds | undefined,
): Promise<void> {
  const body = await readLeaseJsonObject(request, ALLOWED_ACQUIRE_KEYS, false)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const result = acquireProviderLease(
    stateDir,
    { subscription, holder: body.value.holder, ttlSeconds: body.value.ttlSeconds },
    { now, ...(bounds ? { bounds } : {}) },
  )
  if (!result.ok) {
    if (result.kind === "conflict") {
      answerJson(response, 409, {
        error: {
          kind: "lease_conflict",
          message: result.reason,
          holder: result.holder,
          expiresAt: result.expiresAt,
        },
      })
      return
    }
    answerJson(response, 400, { error: { kind: "invalid_request", message: result.reason } })
    return
  }
  reportNote("quotapus granted exclusive provider run lease", "quotapus.lease.acquired", {
    subscription: result.lease.subscription,
    holder: result.lease.holder,
    expires_at: result.lease.expiresAt,
  })
  answerJson(response, 201, { lease: result.lease })
}

async function handleRenew(
  request: IncomingMessage,
  response: ServerResponse,
  stateDir: string,
  subscription: string,
  now: Date,
  bounds: ProviderLeaseBounds | undefined,
): Promise<void> {
  const body = await readLeaseJsonObject(request, ALLOWED_RENEW_KEYS, false)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const result = renewProviderLease(
    stateDir,
    { subscription, leaseToken: body.value.leaseToken, ttlSeconds: body.value.ttlSeconds },
    { now, ...(bounds ? { bounds } : {}) },
  )
  if (!result.ok) {
    const status =
      result.kind === "token_mismatch" ? 403 : result.kind === "not_found" ? 404 : 400
    answerJson(response, status, { error: { kind: `lease_${result.kind}`, message: result.reason } })
    return
  }
  reportNote("quotapus renewed exclusive provider run lease", "quotapus.lease.renewed", {
    subscription: result.lease.subscription,
    holder: result.lease.holder,
    expires_at: result.lease.expiresAt,
  })
  answerJson(response, 200, { lease: result.lease })
}

async function handleRelease(
  request: IncomingMessage,
  response: ServerResponse,
  stateDir: string,
  subscription: string,
  now: Date,
  allowHeaderToken: boolean,
): Promise<void> {
  const headerToken = allowHeaderToken ? firstHeader(request.headers["x-lease-token"]) : undefined
  const body = await readLeaseJsonObject(request, ALLOWED_RELEASE_KEYS, headerToken !== undefined)
  if (!body.ok) {
    answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
    return
  }
  const leaseToken = body.value.leaseToken ?? headerToken
  const result = releaseProviderLease(stateDir, { subscription, leaseToken }, { now })
  if (!result.ok) {
    const status =
      result.kind === "token_mismatch" ? 403 : result.kind === "not_found" ? 404 : 400
    answerJson(response, status, { error: { kind: `lease_${result.kind}`, message: result.reason } })
    return
  }
  reportNote("quotapus released exclusive provider run lease", "quotapus.lease.released", {
    subscription: result.subscription,
    holder: result.holder,
  })
  answerJson(response, 200, { released: true, subscription: result.subscription, holder: result.holder })
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  const trimmed = raw?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

async function readLeaseJsonObject(
  request: IncomingMessage,
  allowedKeys: ReadonlySet<string>,
  allowEmpty: boolean,
): Promise<
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly reason: string }
> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_LEASE_BODY_BYTES) {
      return { ok: false, status: 413, reason: `request body exceeds ${MAX_LEASE_BODY_BYTES} bytes` }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text.length === 0) {
    return allowEmpty
      ? { ok: true, value: {} }
      : { ok: false, status: 400, reason: "request body is empty; expected JSON object" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (err) {
    return { ok: false, status: 400, reason: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: "request body must be a JSON object" }
  }
  const obj = parsed as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        status: 400,
        reason: `unknown field ${JSON.stringify(key)}; allowed: ${[...allowedKeys].join(", ")}`,
      }
    }
  }
  return { ok: true, value: obj }
}
