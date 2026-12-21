/**
 * The refusals of the calls of the tools.
 *
 * A call that quotapus refuses is one line in the archive (SRQ-QTP-006) and a text on the
 * error output. The text carries the same parts as every refusal of the program: the
 * verdict on the first line, the cause with the values that were given, the nearest match
 * when quotapus knows one, and the way out.
 */

import { asOneLine } from "./cli-refusals.js"

/**
 * The refusal of a call whose model is not one of the models that quotapus serves.
 *
 * The refusal names the models that quotapus serves: they are the nearest match of the
 * model that was asked for.
 */
export function modelRefusal(model: string, allowedModels: readonly string[]): string {
  return [
    "REFUSED: the call was not answered.",
    `The cause: the model "${asOneLine(model)}" is not a model that quotapus serves`,
    `The models that quotapus serves: ${allowedModels.join(", ")}`,
    "The way out:",
    "  1. Ask for one of the models above.",
  ].join("\n")
}

/**
 * The refusal of a call that names no model.
 *
 * The refusal names the models that quotapus serves: they are the nearest match of the
 * model that the call left out.
 */
export function missingModelRefusal(allowedModels: readonly string[]): string {
  return [
    "REFUSED: the call was not answered.",
    "The cause: the call names no model",
    `The models that quotapus serves: ${allowedModels.join(", ")}`,
    "The way out:",
    "  1. Name one of the models above in the field model of the call.",
  ].join("\n")
}

/**
 * The refusal of a call that carries a field that quotapus does not pass on to the provider.
 *
 * The refusal names the field that was given: the tool that sent it sees which field
 * quotapus does not forward.
 */
export function fieldRefusal(field: string): string {
  return [
    "REFUSED: the call was not answered.",
    `The cause: the call carries the field "${asOneLine(field)}", and quotapus passes no such field to the provider`,
    "The fields that quotapus passes on: messages, temperature, max_tokens, top_p, stop, seed",
    "The way out:",
    "  1. Leave the field out of the call, or send it in the messages of the call.",
  ].join("\n")
}

/**
 * The refusal of a call whose body quotapus did not read.
 *
 * The refusal names the cause of the failure and the size that quotapus accepts.
 */
export function bodyRefusal(reason: string, limitBytes: number): string {
  return [
    "REFUSED: the body of the call was not read.",
    `The cause: ${asOneLine(reason)}`,
    `The size that quotapus accepts: ${limitBytes} bytes`,
    "The way out:",
    "  1. Send a smaller body: cut the context of the call before it is sent.",
  ].join("\n")
}

/**
 * The refusal of a call that carries no messages.
 *
 * The refusal names the field that the call left empty.
 */
export function missingMessagesRefusal(): string {
  return [
    "REFUSED: the call was not answered.",
    "The cause: the call carries no messages",
    "The way out:",
    "  1. Send the question of the call in the field messages of the call.",
  ].join("\n")
}

/** The way out of each failure of the provider. */
const WAY_OUT_OF_FAILURE: Readonly<Record<string, string>> = {
  limit_reached: "1. Wait for the reset of the window; the answer names the moment of the reset.",
  upstream_unreachable: "1. Check the network and the address of the provider, then ask again.",
  upstream_refused: "1. Check the key of the subscription, then ask again.",
  bad_upstream_answer: "1. Ask again; the provider answered with a body that quotapus cannot read.",
}

/**
 * The error of a call that the provider did not answer.
 *
 * The error names the failure of the provider and the way out of that failure.
 */
export function providerFailureRefusal(kind: string, reason: string): string {
  return [
    "ERROR: the call was not answered.",
    `The cause: ${asOneLine(reason)}`,
    `The failure of the provider: ${asOneLine(kind)}`,
    "The way out:",
    `  ${WAY_OUT_OF_FAILURE[kind] ?? "1. Ask again in a moment."}`,
  ].join("\n")
}
