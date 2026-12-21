/**
 * The call to the provider of the subscription.
 *
 * quotapus speaks the OpenAI protocol to the provider and speaks one answer to its
 * callers: the answer of the provider, or one of the four errors of the terms
 * (`limit_reached`, `upstream_unreachable`, `upstream_refused`, `bad_upstream_answer`).
 *
 * The provider of MiniMax reports a reached limit with the code 2056, and it may come as
 * an HTTP 429 or inside an HTTP 200. Both are the same error for the callers.
 *
 * The call to the provider asks for a stream: the provider closes a call that waits for
 * the whole answer after 60 seconds, and a stream keeps the connection alive while the
 * model writes. The answer that the tool gets is the same either way - the chunks of the
 * stream are put back into one answer of the OpenAI protocol.
 *
 * The answer itself is read in `upstream-answer.ts`, the failures in
 * `upstream-failure.ts` and the fields of the body of the provider in
 * `upstream-fields.ts`.
 */

import { outgoingHeaders } from "@cmoniq/cmoniq-logging"
import { hasAnswer, readAnswer, readUsage } from "./upstream-answer.js"
import { carriesLimitCode, failureOfStatus, findResetAt, unreachableMessage, withProviderReason } from "./upstream-failure.js"
import { parseBody } from "./upstream-fields.js"
import { getLogger } from "./logger.js"
import { reportNote } from "./output.js"

/** The kinds of failure that a call to the provider can end with. */
export type UpstreamErrorKind =
  | "limit_reached"
  | "upstream_unreachable"
  | "upstream_refused"
  | "bad_upstream_answer"

/** The answer of the provider, with the tokens it counted. */
export interface UpstreamOk {
  readonly kind: "ok"
  readonly body: unknown
  readonly promptTokens?: number
  readonly completionTokens?: number
}

/** The failure of a call to the provider, in the words of the terms. */
export interface UpstreamFailure {
  readonly kind: UpstreamErrorKind
  readonly message: string
  readonly resetAt?: string
}

/** What a call to the provider ends with. */
export type UpstreamResult = UpstreamOk | UpstreamFailure

/** The call to make. */
export interface UpstreamCall {
  readonly baseUrl: string
  readonly providerKey: string
  readonly model: string
  readonly timeoutSeconds: number
  readonly payload: Record<string, unknown>
  readonly fetchImpl?: typeof fetch
}

/**
 * Make the call and tell what it ended with.
 *
 * The key of the subscription goes into the header of the call and into nothing else: it is
 * not part of the payload, not part of the answer and not part of a message.
 *
 * The trace of the run travels with the call: the archive of the provider names the trace
 * of the caller that quotapus carries.
 *
 * The time limit of the configuration covers the whole call - the waiting for the
 * provider and the reading of its answer. A provider that answers later than the limit
 * ends with `upstream_unreachable`, and the message names the limit.
 */
export async function callProvider(call: UpstreamCall): Promise<UpstreamResult> {
  const fetchImpl = call.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), call.timeoutSeconds * 1000)
  const endpoint = `${trimSlashes(call.baseUrl)}/chat/completions`
  reportNote("quotapus calls the provider of the subscription", "quotapus.provider.called", {
    model: call.model,
    endpoint,
    timeout_seconds: call.timeoutSeconds,
  })
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${call.providerKey}`,
        ...outgoingHeaders({ trace: getLogger().traceId }),
      },
      body: JSON.stringify({
        ...call.payload,
        model: call.model,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      const text = await response.text()
      return failureOfStatus(response.status, parseBody(text))
    }

    const answer = await readAnswer(response, call.model)
    if (answer.kind === "limit") {
      return {
        kind: "limit_reached",
        message: "the limit of the subscription is reached",
        resetAt: findResetAt(answer.body),
      }
    }

    const body = answer.body
    if (carriesLimitCode(body)) {
      return {
        kind: "limit_reached",
        message: "the limit of the subscription is reached",
        resetAt: findResetAt(body),
      }
    }

    const usage = readUsage(body)
    if (!hasAnswer(body)) {
      return {
        kind: "bad_upstream_answer",
        message: withProviderReason("the answer of the provider follows no protocol", body),
      }
    }
    return {
      kind: "ok",
      body,
      ...(usage.promptTokens === undefined ? {} : { promptTokens: usage.promptTokens }),
      ...(usage.completionTokens === undefined ? {} : { completionTokens: usage.completionTokens }),
    }
  } catch (err) {
    return {
      kind: "upstream_unreachable",
      message: unreachableMessage(err, controller.signal.aborted, call.timeoutSeconds),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** The address of the provider without a slash at its end. */
function trimSlashes(url: string): string {
  return url.replace(/\/+$/, "")
}
