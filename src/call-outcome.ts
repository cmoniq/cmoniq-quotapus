/**
 * The outcome line of a call of a tool (SRQ-QTP-006).
 *
 * The row of the requirement names the fields of the line: the caller, the model, the model
 * tokens of the request and of the answer, the status of the answer and the reason of a
 * refusal or of a failed call. The library measures the duration of the work itself and adds
 * it to the line.
 *
 * The list lives in a file of its own: the test that ties it to the row reads the code and
 * the row, and the server reads the list.
 */

import type { OutcomeLine } from "@cmoniq/cmoniq-logging"

/** The fields of the outcome line of a call — the fields that SRQ-QTP-006 names. */
export const CALL_FIELDS = [
  "caller",
  "model",
  "prompt_tokens",
  "completion_tokens",
  "status",
  "reason",
] as const

/** The outcome line of a call. */
export type CallOutcome = OutcomeLine<(typeof CALL_FIELDS)[number]>
