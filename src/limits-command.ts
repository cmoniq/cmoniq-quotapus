/**
 * The `limits` command: it asks the running server how much room is left.
 *
 * The command never reads a key: the server holds them. The call to the server is a piece
 * of work that the caller waits for, so it ends in one outcome line.
 */

import { limitsRefusal } from "./cli-refusals.js"
import type { QuotapusConfig } from "./config.js"
import { getLogger } from "./logger.js"
import { renderLimits, renderLimitsHistory, validateLimitsAnswer } from "./limits-report.js"
import { printResult, reportNote, reportRefusal } from "./output.js"
import { renderLimitsHistorySummary } from "./quota-analytics-report.js"
import { serviceStartCommand } from "./registry.js"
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

  const wantHistory = argv.includes("--history")
  const wantSummary = argv.includes("--summary")
  const historyOnlyFlags = ["--summary", "--subscription", "--since", "--until", "--limit"]
  if (!wantHistory && historyOnlyFlags.some((flag) => hasFlag(argv, flag))) {
    reportRefusal(
      "REFUSED: --summary, --subscription, --since, --until, and --limit require --history.\nThe way out:\n  1. Pass --history alongside those filter flags.",
      "quotapus.command.refused",
    )
    return 2
  }
  const path = wantHistory ? buildHistoryPath(argv, wantSummary) : "/limits"

  reportNote("quotapus asks the running server for the room left", "quotapus.server.called", {
    endpoint: baseUrl,
    port,
  })
  const reply = await requestQuotapusJson({
    baseUrl,
    path,
    method: "GET",
    timeoutMs: LIMITS_TIMEOUT_MS,
    ...(apiToken ? { apiToken } : {}),
  })
  if (!reply.ok) {
    outcome.set({ status: reply.status ?? null, reason: reply.reason })
    outcome.end("failed", { level: "ERROR", message: limitsRefusal(port, reply.reason, serviceStartCommand()) })
    return 1
  }
  if (!wantHistory) {
    try {
      validateLimitsAnswer(reply.body)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      outcome.set({ status: 200, reason })
      outcome.end("failed", { level: "ERROR", message: limitsRefusal(port, reason, serviceStartCommand()) })
      return 1
    }
  }
  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus reads the room left in the subscriptions" })
  if (argv.includes("--json")) {
    printResult(JSON.stringify(reply.body, null, 2))
    return 0
  }
  printResult(
    wantHistory
      ? wantSummary
        ? renderLimitsHistorySummary(reply.body)
        : renderLimitsHistory(reply.body)
      : renderLimits(reply.body),
  )
  return 0
}

function buildHistoryPath(argv: readonly string[], wantSummary: boolean): string {
  const params = new URLSearchParams()
  const subscription = flagValue(argv, "--subscription")
  const since = flagValue(argv, "--since")
  const until = flagValue(argv, "--until")
  const limit = flagValue(argv, "--limit")
  if (wantSummary) params.set("summary", "1")
  if (subscription) params.set("subscription", subscription)
  if (since) params.set("since", since)
  if (until) params.set("until", until)
  if (limit) params.set("limit", limit)
  const qs = params.toString()
  return qs.length > 0 ? `/v1/limits/history?${qs}` : "/v1/limits/history"
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.some((arg) => arg === name || arg.startsWith(`${name}=`))
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === name && argv[i + 1] !== undefined) return argv[i + 1]
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
  }
  return undefined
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
