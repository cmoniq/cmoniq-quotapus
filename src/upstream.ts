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
 * A connection without any data was cut after 60 seconds. The call to the provider
 * therefore asks for a stream, which keeps data flowing while the model writes, and shows
 * signs of life while the model is silent. The answer that the tool gets is the same either
 * way - the chunks of the stream are put back into one answer of the OpenAI protocol.
 *
 * The answer itself is read in `upstream-answer.ts`, the failures in
 * `upstream-failure.ts` and the fields of the body of the provider in
 * `upstream-fields.ts`.
 */

import { Agent, fetch as undiciFetch } from "undici"
import { connectTo, outgoingHeaders } from "@cmoniq/cmoniq-logging"
import { hasAnswer, readAnswer, readUsage } from "./upstream-answer.js"
import { carriesLimitCode, failureOfStatus, findResetAt, unreachableMessage, withProviderReason } from "./upstream-failure.js"
import { parseBody } from "./upstream-fields.js"
import { getLogger } from "./logger.js"
import { reportNote } from "./output.js"

/**
 * How often quotapus shows that a silent connection to the provider is still in use.
 *
 * Some networks, a router with a VPN for example, cut a connection after 60 silent seconds.
 * HTTP/2 has such a sign of life; a provider that only speaks HTTP/1.1 gets none.
 */
const SIGN_OF_LIFE_MS = 20_000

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
 * Open the connection of one call to the provider.
 *
 * The fetch of node has no setting for the signs of life, so quotapus brings the fetch of
 * undici. The tests add `options` of their own.
 */
export function openProviderConnection(options: Agent.Options = {}): Agent {
  return new Agent({ h2Options: { pingInterval: SIGN_OF_LIFE_MS }, ...options })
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
  // NOTE: The types of the fetch of undici and of the fetch of node are two different types of
  // the same thing, so the call names the type of the fetch of node and the dispatcher on top.
  const send = (call.fetchImpl ?? undiciFetch) as unknown as (
    url: string,
    init: RequestInit & { dispatcher: Agent },
  ) => Promise<Response>
  const connection = openProviderConnection()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), call.timeoutSeconds * 1000)
  const endpoint = `${trimSlashes(call.baseUrl)}/chat/completions`
  reportNote("quotapus calls the provider of the subscription", "quotapus.provider.called", {
    model: call.model,
    endpoint,
    timeout_seconds: call.timeoutSeconds,
  })
  try {
    connectTo("providers", "http")
    const response = await send(endpoint, {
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
      dispatcher: connection,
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
    void connection.close()
  }
}

/** The address of the provider without a slash at its end. */
function trimSlashes(url: string): string {
  return url.replace(/\/+$/, "")
}
