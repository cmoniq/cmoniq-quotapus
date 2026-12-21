/**
 * The failures of a call to the provider.
 *
 * A call ends with one of the four errors of the terms. The message of an error names what
 * the provider says about the failure: only the provider knows why a call failed
 * (SRQ-QTP-006).
 */

import type { UpstreamFailure } from "./upstream.js"
import { isRecord, readField } from "./upstream-fields.js"

/** The code with which MiniMax reports a reached limit. */
const LIMIT_CODE = 2056

/** How many characters of the text of the provider an error message carries. */
const PROVIDER_REASON_MAX_CHARS = 200

/**
 * The failure of a status of the provider.
 *
 * The message names the status and the reason of the provider: the tool has to learn why
 * the call failed, and only the provider knows why (SRQ-QTP-006).
 */
export function failureOfStatus(status: number, body: unknown): UpstreamFailure {
  if (status === 429) {
    return {
      kind: "limit_reached",
      message: "the limit of the subscription is reached",
      resetAt: findResetAt(body),
    }
  }
  if (status === 401 || status === 403) {
    return {
      kind: "upstream_refused",
      message: withProviderReason("the provider refused the subscription key", body),
    }
  }
  if (status >= 500) {
    return {
      kind: "upstream_unreachable",
      message: withProviderReason(`the provider answered with ${status}`, body),
    }
  }
  return {
    kind: "bad_upstream_answer",
    message: withProviderReason(`the provider answered with ${status}`, body),
  }
}

/**
 * The message of a call that ended without an answer.
 *
 * A call that the time limit of the configuration cut says so and names the limit: the
 * terms define `upstream_unreachable` as the absence of an answer within that limit.
 */
export function unreachableMessage(err: unknown, aborted: boolean, timeoutSeconds: number): string {
  if (aborted) {
    return `the provider did not answer within the time limit of ${timeoutSeconds} seconds`
  }
  return `the provider could not be reached: ${transportReason(err)}`
}

/**
 * Whether the answer of the provider carries the code of a reached limit.
 *
 * MiniMax puts the code into `base_resp.status_code` of an answer that came with HTTP
 * 200; other shapes of the same answer are read as well, because the caller must learn
 * about the limit whatever the provider sends.
 */
export function carriesLimitCode(body: unknown): boolean {
  if (!isRecord(body)) return false
  const candidates: unknown[] = [
    body.code,
    body.status_code,
    body.error_code,
    readField(body.base_resp, "status_code"),
    readField(body.base_resp, "code"),
    readField(body.error, "code"),
    readField(body.error, "status_code"),
  ]
  return candidates.some((value) => value === LIMIT_CODE || value === String(LIMIT_CODE))
}

/** The time of the next reset, when the provider names one. */
export function findResetAt(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  const candidates: unknown[] = [
    body.reset_at,
    body.resetAt,
    body.retry_after,
    readField(body.base_resp, "reset_at"),
    readField(body.base_resp, "retry_after"),
    readField(body.error, "reset_at"),
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return new Date(candidate * 1000).toISOString()
    }
  }
  return undefined
}

/**
 * The reason of the provider in the message of an error.
 *
 * The message says what was unusable, never why.
 */
export function withProviderReason(message: string, body: unknown): string {
  const reason = providerReason(body)
  return reason ? `${message}: the provider says ${reason}` : message
}

/** The code and the text of a refusal of the provider, when it names them. */
function providerReason(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  const sources = [body.base_resp, body.error, body]
  for (const source of sources) {
    if (!isRecord(source)) continue
    const code = source.status_code ?? source.code
    const text = source.status_msg ?? source.message
    if (code === 0 || code === "0") continue
    const parts = [code, text].filter((v) => (typeof v === "string" && v.length > 0) || typeof v === "number")
    if (parts.length > 0) return parts.join(" ").slice(0, PROVIDER_REASON_MAX_CHARS)
  }
  return undefined
}

/**
 * The reason of a broken connection.
 *
 * The runtime hides the cause of a broken connection behind "fetch failed": the cause
 * names what the connection did - a socket that was closed, a name that does not resolve.
 */
function transportReason(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as { cause?: unknown }).cause
  if (cause instanceof Error && cause.message.length > 0) return `${err.message}: ${cause.message}`
  return err.message
}
