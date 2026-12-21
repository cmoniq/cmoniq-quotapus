/**
 * The answer of the provider.
 *
 * A provider that streams sends its answer as events, one that does not sends one body.
 * Both end in the same answer of the OpenAI protocol, so the tools read the answer as they
 * read it today.
 */

import { carriesLimitCode } from "./upstream-failure.js"
import { isRecord, parseBody } from "./upstream-fields.js"

/** The answer of the provider: the one of a stream, or the one of a plain body. */
export type ProviderAnswer =
  | { readonly kind: "answer"; readonly body: unknown }
  | { readonly kind: "limit"; readonly body: unknown }

/**
 * Read the answer of the provider.
 *
 * A provider that streams sends its answer as events; one that does not sends one body.
 * Both end in the same answer of the OpenAI protocol.
 */
export async function readAnswer(response: Response, model: string): Promise<ProviderAnswer> {
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("text/event-stream")) {
    const text = await response.text()
    return { kind: "answer", body: parseBody(text) }
  }
  return readStream(response, model)
}

/**
 * Read the events of a stream and put them back into one answer.
 *
 * The limit of the subscription may be named in one of the events - an answer that comes
 * with HTTP 200 can carry the code of a reached limit - and the caller must learn about
 * it whatever shape the provider sends.
 */
async function readStream(response: Response, model: string): Promise<ProviderAnswer> {
  const stream = response.body
  if (!stream) return { kind: "answer", body: undefined }
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const chunks: unknown[] = []
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let split = buffer.indexOf("\n\n")
      while (split >= 0) {
        const block = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        const chunk = parseEvent(block)
        if (chunk !== undefined) chunks.push(chunk)
        split = buffer.indexOf("\n\n")
      }
    }
  } finally {
    reader.releaseLock()
  }

  for (const chunk of chunks) {
    if (carriesLimitCode(chunk)) return { kind: "limit", body: chunk }
  }
  return { kind: "answer", body: assembleAnswer(chunks, model) }
}

/** The answer of one block of events, or undefined when the block holds no answer. */
function parseEvent(block: string): unknown {
  for (const line of block.split("\n")) {
    if (!line.startsWith("data:")) continue
    const data = line.slice("data:".length).trim()
    if (data.length === 0 || data === "[DONE]") continue
    const parsed = parseBody(data)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * Put the events of a stream back into one answer of the OpenAI protocol.
 *
 * The tools read the answer as they read it today: the text of the first choice and the
 * tokens of the request and of the answer. The reasoning of a reasoning model stays in
 * the field the provider gives it, as it does in an answer that waits for the whole
 * text.
 */
function assembleAnswer(chunks: readonly unknown[], model: string): unknown {
  let content = ""
  let reasoning = ""
  let finishReason = "stop"
  let id = ""
  let created = Math.floor(Date.now() / 1000)
  let answerModel = model
  let promptTokens: number | undefined
  let completionTokens: number | undefined

  for (const chunk of chunks) {
    if (!isRecord(chunk)) continue
    if (typeof chunk.id === "string") id = chunk.id
    if (typeof chunk.created === "number") created = chunk.created
    if (typeof chunk.model === "string") answerModel = chunk.model
    const usage = readUsage(chunk)
    if (usage.promptTokens !== undefined) promptTokens = usage.promptTokens
    if (usage.completionTokens !== undefined) completionTokens = usage.completionTokens

    const choices = chunk.choices
    if (!Array.isArray(choices) || choices.length === 0) continue
    const first = choices[0]
    if (!isRecord(first)) continue
    const delta = first.delta
    if (isRecord(delta)) {
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
      if (typeof delta.content === "string") content += delta.content
    }
    if (typeof first.finish_reason === "string") finishReason = first.finish_reason
  }

  const usage =
    promptTokens === undefined && completionTokens === undefined
      ? undefined
      : {
          prompt_tokens: promptTokens ?? 0,
          completion_tokens: completionTokens ?? 0,
          total_tokens: (promptTokens ?? 0) + (completionTokens ?? 0),
        }

  return {
    id,
    object: "chat.completion",
    created,
    model: answerModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  }
}

/** The tokens the provider counted, when it counted them. */
export function readUsage(body: unknown): { promptTokens?: number; completionTokens?: number } {
  if (!isRecord(body)) return {}
  const usage = body.usage
  if (!isRecord(usage)) return {}
  const promptTokens = usage.prompt_tokens
  const completionTokens = usage.completion_tokens
  return {
    ...(typeof promptTokens === "number" ? { promptTokens } : {}),
    ...(typeof completionTokens === "number" ? { completionTokens } : {}),
  }
}

/** Whether the answer of the provider holds a choice with a text. */
export function hasAnswer(body: unknown): boolean {
  if (!isRecord(body)) return false
  const choices = body.choices
  if (!Array.isArray(choices) || choices.length === 0) return false
  const first = choices[0]
  if (!isRecord(first)) return false
  const message = first.message
  if (!isRecord(message)) return false
  return typeof message.content === "string"
}
