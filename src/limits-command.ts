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
import { requestQuotapusJson } from "./remote-client.js"

/** How long the command waits for the server before it gives up. */
const LIMITS_TIMEOUT_MS = 10_000

/** The fields of the outcome line of the command. */
const LIMITS_FIELDS = ["status", "reason"] as const

/**
 * Show the room left in the subscriptions.
 *
 * Supports both local loopback (`config.port`) and remote servers configured via
 * `QUOTAPUS_REMOTE_URL` + `QUOTAPUS_API_TOKEN` (SRQ-QTP-018).
 */
export async function showLimits(
  target: { readonly baseUrl: string; readonly apiToken?: string } | QuotapusConfig,
  argv: readonly string[],
): Promise<number> {
  using outcome = getLogger().outcomeLine("limits", LIMITS_FIELDS)
  const baseUrl = "baseUrl" in target ? target.baseUrl : `http://127.0.0.1:${target.port}`
  const apiToken = "baseUrl" in target ? target.apiToken : process.env.QUOTAPUS_API_TOKEN?.trim() || undefined
  const port = portOfUrl(baseUrl)

  reportNote("quotapus asks the running server for the room left", "quotapus.server.called", {
    endpoint: baseUrl,
    port,
  })
  const reply = await requestQuotapusJson({
    baseUrl,
    path: "/limits",
    method: "GET",
    timeoutMs: LIMITS_TIMEOUT_MS,
    ...(apiToken ? { apiToken } : {}),
  })
  if (!reply.ok) {
    outcome.set({ status: reply.status ?? null, reason: reply.reason })
    outcome.end("failed", { level: "ERROR", message: limitsRefusal(port, reply.reason) })
    return 1
  }
  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus reads the room left in the subscriptions" })
  if (argv.includes("--json")) {
    printResult(JSON.stringify(reply.body, null, 2))
    return 0
  }
  printResult(renderLimits(reply.body))
  return 0
}

function portOfUrl(baseUrl: string): number {
  try {
    const parsed = new URL(baseUrl)
    if (parsed.port) return Number.parseInt(parsed.port, 10)
    return parsed.protocol === "https:" ? 443 : 80
  } catch {
    return 8791
  }
}
