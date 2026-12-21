/**
 * The `limits` command: it asks the running server how much room is left.
 *
 * The command never reads a key: the server holds them. The call to the server is a piece
 * of work that the caller waits for, so it ends in one outcome line.
 */

import { limitsRefusal } from "./cli-refusals.js"
import type { QuotapusConfig } from "./config.js"
import { getLogger } from "./logger.js"
import { renderLimits } from "./limits-report.js"
import { printResult, reportNote } from "./output.js"

/** How long the command waits for the server before it gives up. */
const LIMITS_TIMEOUT_MS = 10_000

/** The fields of the outcome line of the command. */
const LIMITS_FIELDS = ["status", "reason"] as const

/**
 * Show the room left in the subscriptions.
 *
 * The command asks the running server: the keys stay in the server, and the command never
 * reads them. A server that does not answer is a failure of the command — the tool cannot
 * do its work without the process that holds the keys.
 */
export async function showLimits(config: QuotapusConfig, argv: readonly string[]): Promise<number> {
  using outcome = getLogger().outcomeLine("limits", LIMITS_FIELDS)
  const port = config.port
  let answer: unknown
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIMITS_TIMEOUT_MS)
  try {
    reportNote("quotapus asks the running server for the room left", "quotapus.server.called", { port })
    const response = await fetch(`http://127.0.0.1:${port}/limits`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      const reason = `the server answered with the status ${response.status}`
      outcome.set({ status: response.status, reason })
      outcome.end("failed", { level: "ERROR", message: limitsRefusal(port, reason) })
      return 1
    }
    answer = JSON.parse(text) as unknown
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    outcome.set({ status: null, reason })
    outcome.end("failed", { level: "ERROR", message: limitsRefusal(port, reason) })
    return 1
  } finally {
    clearTimeout(timer)
  }
  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus reads the room left in the subscriptions" })
  if (argv.includes("--json")) {
    printResult(JSON.stringify(answer, null, 2))
    return 0
  }
  printResult(renderLimits(answer))
  return 0
}
