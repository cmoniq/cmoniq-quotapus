/**
 * The output of quotapus: the result on stdout and the lines in the archive.
 *
 * A result is what the caller of a command asked for: it travels to stdout and nowhere
 * else. A line is what the run has to say about its work: it travels to the archive of the
 * run and to the error output.
 *
 * The helpers live in a file of their own, and the logger skips them as the caller: the
 * caller column of the archive names the place that refused and not the helper that wrote
 * the line.
 */

import { getLogger } from "./logger.js"

/** Write the result of a command to stdout. */
export function printResult(text: string): void {
  getLogger().cprint("INFO", text)
}

/**
 * Report a refusal: quotapus did not do what it was asked, and the line names the step.
 *
 * The message is the text that the reader sees (it carries the verdict on its first line),
 * the event names the step in the archive, and the cause travels as the error of the line.
 * A refusal is logged as ERROR and ends the run with an exit code that is not 0.
 */
export function reportRefusal(
  message: string,
  event: string,
  cause?: Error,
  fields?: Record<string, unknown>,
): void {
  getLogger().error(message, cause === undefined ? { event, ...fields } : { event, err: cause, ...fields })
}

/**
 * Report an error: something broke, and the run did not do what it was asked.
 *
 * The error is logged as ERROR and ends the run with an exit code that is not 0.
 */
export function reportError(
  message: string,
  event: string,
  cause?: Error,
  fields?: Record<string, unknown>,
): void {
  getLogger().error(message, cause === undefined ? { event, ...fields } : { event, err: cause, ...fields })
}

/**
 * Report a warning: quotapus did what it was asked, but something is off.
 *
 * A warning says what continues anyway — the reader sees the message, the archive keeps
 * the step and the cause.
 */
export function reportWarning(
  message: string,
  event: string,
  cause?: Error,
  fields?: Record<string, unknown>,
): void {
  getLogger().warn(message, cause === undefined ? { event, ...fields } : { event, err: cause, ...fields })
}

/**
 * Report a note of the run: quotapus did what it was asked, and the note says more.
 *
 * A note travels to the error output, because the stdout of the command belongs to the
 * command it wraps. The archive keeps the note as an ordinary line.
 */
export function reportNote(message: string, event: string, fields?: Record<string, unknown>): void {
  getLogger().info(message, { event, ...fields })
}
