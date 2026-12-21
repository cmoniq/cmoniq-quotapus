import { createLogger, type Logger, type LoggerOptions } from "@cmoniq/cmoniq-logging"

/** The name of the program in the family of the logs. */
const PROGRAM_NAME = "quotapus"

/** The file of the helpers that write the lines of the program (`output.ts`). */
const OUTPUT_HELPERS = new URL("./output.js", import.meta.url).href

let current: Logger | undefined

/**
 * Create a structured cmon-logging logger for quotapus (SRQ-QTP-006).
 *
 * The console shows the message of a line as it was given (`consolePrefix: false`): the
 * refusal texts carry their own verdict on the first line, and the archive keeps the level
 * and the fields.
 *
 * The helpers of `output.ts` write the lines of the program: they are skipped as the
 * caller, so the caller column names the code that called them and not the helper.
 */
export function createQuotapusLogger(options: LoggerOptions = {}): Logger {
  return createLogger({
    name: PROGRAM_NAME,
    consolePrefix: false,
    callerSkipPaths: [OUTPUT_HELPERS],
    ...options,
  })
}

/**
 * Start the logger of the run.
 *
 * The run creates its logger when it starts, so that the archive of the run holds the line
 * of its start and the line of its end. The logger is closed with the exit code of the run,
 * so that the end line carries it.
 */
export function startLogger(options: LoggerOptions = {}): Logger {
  current ??= createQuotapusLogger(options)
  return current
}

/** The logger of the running quotapus process; created lazily on first write. */
export function getLogger(): Logger {
  current ??= createQuotapusLogger()
  return current
}

/** Replace the active logger (used by tests to write to a scratch archive). */
export function setLogger(logger: Logger): void {
  current = logger
}

/** Close the active logger so its archive is finalized cleanly. */
export function closeLogger(exitCode?: number): void {
  current?.close(exitCode)
  current = undefined
}
