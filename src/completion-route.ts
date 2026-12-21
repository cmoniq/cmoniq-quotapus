/**
 * The answer of a call of a tool.
 *
 * The call of a tool is the one piece of work that quotapus does for another program: it
 * reads the request, it refuses what it may not forward, and it asks the provider of the
 * subscription for the answer.
 *
 * Every call ends in one outcome line (SRQ-QTP-006): the caller, the model, the model
 * tokens of the request and of the answer, the status of the answer and the reason of a
 * refusal or of a failed call. The library measures the duration of the call and adds it to
 * the line.
 *
 * A refused call and a failed call are logged as ERROR: the tool that called did not get
 * the answer it asked for. An answered call is logged as INFO.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { CALL_FIELDS, type CallOutcome } from "./call-outcome.js"
import {
  bodyRefusal,
  fieldRefusal,
  missingMessagesRefusal,
  missingModelRefusal,
  modelRefusal,
  providerFailureRefusal,
} from "./call-refusals.js"
import type { QuotapusConfig } from "./config.js"
import { answerJson } from "./http-answer.js"
import { getLogger } from "./logger.js"
import { callProvider } from "./upstream.js"

/** The fields of the request that go to the provider. */
const FORWARDED_FIELDS = ["messages", "temperature", "max_tokens", "top_p", "stop", "seed"] as const

/** The fields of the request that are refused: a request that could change something. */
const REFUSED_FIELDS = ["tools", "functions", "tool_choice"] as const

/** How much of a request body is read, in bytes. */
const MAX_BODY_BYTES = 2 * 1024 * 1024

/** The status of each failure of the provider. */
const STATUS_OF_ERROR: Readonly<Record<string, number>> = {
  limit_reached: 429,
  upstream_unreachable: 502,
  upstream_refused: 502,
  bad_upstream_answer: 502,
}

/** What the answer of a call needs. */
export interface CompletionDependencies {
  /** The configuration that serves the calls now — it changes with a hot reload. */
  readonly config: () => QuotapusConfig
  /** The key of the subscription. It is read when the process starts and kept in memory. */
  readonly providerKey: () => string
  /** The call to the provider — the tests give their own. */
  readonly fetchImpl?: typeof fetch
}

/** Answer the call of a tool. */
export async function answerCompletion(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: CompletionDependencies,
): Promise<void> {
  using call = getLogger().outcomeLine("call", CALL_FIELDS)
  const config = dependencies.config()
  const body = await readJsonBody(request)
  if (!body.ok) {
    refuse(call, response, null, null, "bad_request", bodyRefusal(body.reason, MAX_BODY_BYTES))
    return
  }

  const caller = readCaller(body.value)
  const model = typeof body.value.model === "string" ? body.value.model.trim() : ""
  call.set({ caller, model: model || null })
  if (!model || !config.allowedModels.includes(model)) {
    refuse(
      call,
      response,
      caller,
      model || null,
      "model_not_allowed",
      model ? modelRefusal(model, config.allowedModels) : missingModelRefusal(config.allowedModels),
    )
    return
  }

  for (const field of REFUSED_FIELDS) {
    if (body.value[field] !== undefined) {
      refuse(call, response, caller, model, "tools_not_supported", fieldRefusal(field))
      return
    }
  }

  const messages = body.value.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    refuse(call, response, caller, model, "bad_request", missingMessagesRefusal())
    return
  }

  const payload: Record<string, unknown> = {}
  for (const field of FORWARDED_FIELDS) {
    if (body.value[field] !== undefined) payload[field] = body.value[field]
  }

  const result = await callProvider({
    baseUrl: config.upstream.baseUrl,
    providerKey: dependencies.providerKey(),
    model,
    timeoutSeconds: config.upstream.timeoutSeconds,
    payload,
    ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
  })

  if (result.kind !== "ok") {
    const status = STATUS_OF_ERROR[result.kind] ?? 502
    const failure = providerFailureRefusal(result.kind, result.message)
    call.set({ prompt_tokens: null, completion_tokens: null, status, reason: result.message })
    call.end("failed", { level: "ERROR", message: failure })
    answerJson(response, status, {
      error: {
        kind: result.kind,
        message: result.message,
        ...(result.resetAt ? { resetAt: result.resetAt } : {}),
      },
    })
    return
  }

  call.set({
    prompt_tokens: result.promptTokens ?? null,
    completion_tokens: result.completionTokens ?? null,
    status: 200,
    reason: null,
  })
  call.end("answered", { level: "INFO", message: "quotapus answers the call" })
  answerJson(response, 200, result.body)
}

/**
 * Refuse a request without calling the provider and end the outcome line (SRQ-QTP-006).
 *
 * The refusal is an ERROR: the tool that called did not get an answer. The line keeps every
 * field of the list — the caller and the model are `null` when the request never named them.
 * The message of the line is the refusal itself, so that the error output shows the verdict,
 * the cause and the way out.
 */
function refuse(
  call: CallOutcome,
  response: ServerResponse,
  caller: string | null,
  model: string | null,
  reason: string,
  refusal: string,
): void {
  call.set({ caller, model, prompt_tokens: null, completion_tokens: null, status: 400, reason })
  call.end("refused", { level: "ERROR", message: refusal })
  answerJson(response, 400, { error: { kind: "refused", reason, message: refusal } })
}

/** Extract the optional caller label from `caller` or legacy `tool` field. */
function readCaller(body: Record<string, unknown>): string {
  if (typeof body.caller === "string" && body.caller.trim().length > 0) return body.caller.trim()
  if (typeof body.tool === "string" && body.tool.trim().length > 0) return body.tool.trim()
  return "unknown"
}

/** The body of a request, read as JSON. */
type BodyResult = { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly reason: string }

/** Read the body of a request and read it as JSON. */
async function readJsonBody(request: IncomingMessage): Promise<BodyResult> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      return { ok: false, reason: "the request is too big" }
    }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  if (text.trim().length === 0) return { ok: false, reason: "the request carries no body" }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: "the body of the request is not an object" }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `the body of the request is not valid JSON: ${reason}` }
  }
}
