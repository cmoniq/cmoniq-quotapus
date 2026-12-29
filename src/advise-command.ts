/**
 * The `advise` and `advise dismiss` commands (SRQ-QTP-024, SRQ-QTP-025).
 *
 * - `quotapus advise` queries `GET /v1/advise` and mirrors fresh advice to local rizzstructions.
 * - `quotapus advise dismiss` snoozes or clears in-chat subscription-switch nudges via
 *   `POST/DELETE /v1/advise/dismiss` and immediately refreshes local rizzstructions.
 */

import type { AdviceAnswer } from "./advise.js"
import {
  DEFAULT_DISMISS_HOURS,
  DISMISS_ALL_TARGET,
  MAX_DISMISS_HOURS,
  MIN_DISMISS_HOURS,
  parseDismissDurationHours,
  type AdviceDismissal,
} from "./advise-dismiss-store.js"
import { renderAdvice } from "./advise-report.js"
import type { LevelNode } from "./cli-levels.js"
import { asOneLine, configRefusal } from "./cli-refusals.js"
import { defaultQuotapusConfigPath } from "./lifecycle-commands.js"
import { getLogger } from "./logger.js"
import { printResult, reportNote, reportRefusal } from "./output.js"
import { isValidSubscriptionId } from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"

/** How long `quotapus advise` waits for the server before giving up. */
const ADVISE_TIMEOUT_MS = 10_000

/** Outcome fields logged for `quotapus advise`. */
const ADVISE_FIELDS = ["status", "reason"] as const

/** CLI level descriptor for `quotapus advise` and `quotapus advise dismiss`. */
export const QUOTAPUS_ADVISE_LEVEL: LevelNode = {
  name: "advise",
  summary: "recommend which subscription pool to use for manual tasks right now",
  usage: "[dismiss] [--config <path>] [--subscription <id>...] [--all-pools] [--json]",
  flags: ["--config", "--subscription", "--all-pools", "--json"],
  children: [
    {
      name: "dismiss",
      summary: "snooze or clear in-chat subscription-switch nudges",
      usage:
        "[--subscription <id|*>] [--pool <name>] [--for <duration>] [--until <iso>] [--clear] [--config <path>] [--json]",
      flags: ["--subscription", "--pool", "--for", "--until", "--clear", "--config", "--json"],
      children: [],
    },
  ],
}

interface ParsedAdviseArgs {
  readonly subscriptions: readonly string[]
  readonly allPools: boolean
  readonly json: boolean
}

interface ParsedDismissArgs {
  readonly subscription?: string
  readonly pool?: string
  readonly forHours?: number
  readonly until?: string
  readonly clear: boolean
  readonly json: boolean
}

/** Run `quotapus advise` or `quotapus advise dismiss`. */
export async function runAdviseCommand(
  subcommand: string | undefined,
  argv: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  if (subcommand === "dismiss") {
    return await runAdviseDismissCommand(argv, explicitConfigPath)
  }
  const parsed = parseAdviseArgs(argv)
  if (!parsed.ok) {
    reportRefusal(parsed.refusal, "quotapus.command.refused")
    return 2
  }
  const target = resolveAdviseTarget(explicitConfigPath)
  if (!target) return 1

  using outcome = getLogger().outcomeLine("advise", ADVISE_FIELDS)
  const path = buildAdvisePath(parsed.value)
  reportNote("quotapus asks the running server for manual subscription advice", "quotapus.server.called", {
    endpoint: target.baseUrl,
    port: portOfUrl(target.baseUrl),
  })
  const reply = await requestQuotapusJson({
    baseUrl: target.baseUrl,
    path,
    method: "GET",
    timeoutMs: ADVISE_TIMEOUT_MS,
    ...(target.apiToken ? { apiToken: target.apiToken } : {}),
  })
  if (!reply.ok) {
    outcome.set({ status: reply.status ?? null, reason: reply.reason })
    outcome.end("failed", { level: "ERROR", message: adviseServerRefusal(target.baseUrl, reply.reason) })
    return 1
  }
  if (parsed.value.subscriptions.length === 0 && !parsed.value.allPools) {
    await publishQuotaAdviceToRizzstructions(reply.body as AdviceAnswer)
  }
  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus advises which subscription pool to use" })
  printResult(parsed.value.json ? JSON.stringify(reply.body, null, 2) : renderAdvice(reply.body))
  return 0
}

async function runAdviseDismissCommand(
  argv: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  const parsed = parseDismissArgs(argv)
  if (!parsed.ok) {
    reportRefusal(parsed.refusal, "quotapus.command.refused")
    return 2
  }
  const target = resolveAdviseTarget(explicitConfigPath)
  if (!target) return 1

  using outcome = getLogger().outcomeLine("advise_dismiss", ADVISE_FIELDS)
  const opts = parsed.value
  const reply = opts.clear
    ? await requestQuotapusJson({
        baseUrl: target.baseUrl,
        path: buildClearDismissPath(opts),
        method: "DELETE",
        timeoutMs: ADVISE_TIMEOUT_MS,
        ...(target.apiToken ? { apiToken: target.apiToken } : {}),
      })
    : await requestQuotapusJson({
        baseUrl: target.baseUrl,
        path: "/v1/advise/dismiss",
        method: "POST",
        body: {
          ...(opts.subscription !== undefined ? { subscription: opts.subscription } : {}),
          ...(opts.pool !== undefined ? { pool: opts.pool } : {}),
          ...(opts.until !== undefined ? { until: opts.until } : {}),
          ...(opts.forHours !== undefined ? { forHours: opts.forHours } : {}),
        },
        timeoutMs: ADVISE_TIMEOUT_MS,
        ...(target.apiToken ? { apiToken: target.apiToken } : {}),
      })

  if (!reply.ok) {
    outcome.set({ status: reply.status ?? null, reason: reply.reason })
    outcome.end("failed", { level: "ERROR", message: adviseServerRefusal(target.baseUrl, reply.reason) })
    return 1
  }

  const body = reply.body as {
    readonly dismissal?: AdviceDismissal
    readonly removed?: number
    readonly advice?: AdviceAnswer
  }
  if (body.advice) {
    await publishQuotaAdviceToRizzstructions(body.advice)
  }
  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus updated subscription advice dismissals" })
  if (opts.json) {
    printResult(JSON.stringify(reply.body, null, 2))
    return 0
  }
  if (opts.clear) {
    printResult(`Cleared ${body.removed ?? 0} subscription-advice nudge dismissal(s).`)
    return 0
  }
  const d = body.dismissal
  const scope =
    d?.subscription === DISMISS_ALL_TARGET
      ? "all subscription nudges"
      : d?.pool
        ? `${d.subscription} / ${d.pool}`
        : d?.subscription ?? "all subscription nudges"
  printResult(`Dismissed ${scope} until ${d?.until ?? "unknown"} (run quotapus advise dismiss --clear to resume).`)
  return 0
}

function resolveAdviseTarget(
  explicitConfigPath?: string,
): { readonly baseUrl: string; readonly apiToken?: string } | undefined {
  const target = resolveRemoteTarget({
    ...(explicitConfigPath ? { explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(
      configRefusal(target.configPath ?? explicitConfigPath ?? defaultQuotapusConfigPath(process.env), target.reason),
      "quotapus.config.refused",
    )
    return undefined
  }
  return target
}

function parseAdviseArgs(
  argv: readonly string[],
): { readonly ok: true; readonly value: ParsedAdviseArgs } | { readonly ok: false; readonly refusal: string } {
  const subscriptions: string[] = []
  let allPools = false
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === "--all-pools") { allPools = true; continue }
    if (arg === "--json") { json = true; continue }
    if (arg === "--config") { i += 1; continue }
    if (arg.startsWith("--config=")) continue
    if (arg === "--subscription" || arg.startsWith("--subscription=")) {
      const value = arg.startsWith("--subscription=") ? arg.slice("--subscription=".length) : argv[++i]
      if (value === undefined || value.trim().length === 0 || value.startsWith("-")) {
        return {
          ok: false,
          refusal: "REFUSED: --subscription requires a subscription id.\nThe way out:\n  1. Pass a valid id, for example: quotapus advise --subscription google",
        }
      }
      const trimmed = value.trim()
      if (!isValidSubscriptionId(trimmed)) {
        return {
          ok: false,
          refusal: `REFUSED: invalid subscription id ${JSON.stringify(trimmed)}.\nThe cause: subscription ids must start with a lowercase letter or digit and contain only [a-z0-9._-].\nThe way out:\n  1. Check active ids with: quotapus limits`,
        }
      }
      if (!subscriptions.includes(trimmed)) subscriptions.push(trimmed)
      continue
    }
    return {
      ok: false,
      refusal: `REFUSED: unexpected argument for quotapus advise: ${asOneLine(arg)}.\nThe way out:\n  1. See supported options with: quotapus advise --help`,
    }
  }
  return { ok: true, value: { subscriptions, allPools, json } }
}

function parseDismissArgs(
  argv: readonly string[],
): { readonly ok: true; readonly value: ParsedDismissArgs } | { readonly ok: false; readonly refusal: string } {
  let subscription: string | undefined
  let pool: string | undefined
  let forHours: number | undefined
  let until: string | undefined
  let clear = false
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === "--clear") { clear = true; continue }
    if (arg === "--json") { json = true; continue }
    if (arg === "--config") { i += 1; continue }
    if (arg.startsWith("--config=")) continue
    if (arg === "--subscription" || arg.startsWith("--subscription=")) {
      const value = readArgValue(argv, i, "--subscription")
      if (value === undefined) return refuseDismiss("--subscription requires a subscription id or \"*\".")
      if (!arg.startsWith("--subscription=")) i += 1
      if (value !== DISMISS_ALL_TARGET && !isValidSubscriptionId(value)) {
        return refuseDismiss(`invalid subscription id ${JSON.stringify(value)}; expected "*" or [a-z0-9._-].`)
      }
      subscription = value
      continue
    }
    if (arg === "--pool" || arg.startsWith("--pool=")) {
      const value = readArgValue(argv, i, "--pool")
      if (value === undefined) return refuseDismiss("--pool requires a model pool name (for example: general, gemini).")
      if (!arg.startsWith("--pool=")) i += 1
      pool = value
      continue
    }
    if (arg === "--for" || arg.startsWith("--for=")) {
      const value = readArgValue(argv, i, "--for")
      if (value === undefined) return refuseDismiss("--for requires a duration such as 4h, 12h, or 1d.")
      if (!arg.startsWith("--for=")) i += 1
      const parsedHours = parseDismissDurationHours(value)
      if (parsedHours === undefined) {
        return refuseDismiss(
          `invalid --for duration ${JSON.stringify(value)}; expected ${MIN_DISMISS_HOURS}h..${MAX_DISMISS_HOURS}h (default ${DEFAULT_DISMISS_HOURS}h), e.g. 30m, 4h, 1d.`,
        )
      }
      forHours = parsedHours
      continue
    }
    if (arg === "--until" || arg.startsWith("--until=")) {
      const value = readArgValue(argv, i, "--until")
      if (value === undefined) return refuseDismiss("--until requires an ISO-8601 timestamp with timezone.")
      if (!arg.startsWith("--until=")) i += 1
      if (Number.isNaN(Date.parse(value))) return refuseDismiss(`invalid --until timestamp ${JSON.stringify(value)}.`)
      until = value
      continue
    }
    return refuseDismiss(`unexpected argument for quotapus advise dismiss: ${asOneLine(arg)}.`)
  }
  if (clear && (forHours !== undefined || until !== undefined)) {
    return refuseDismiss("--clear cannot be combined with --for or --until.")
  }
  if (forHours !== undefined && until !== undefined) {
    return refuseDismiss("pass either --for or --until, not both.")
  }
  if (pool !== undefined && (subscription === undefined || subscription === DISMISS_ALL_TARGET)) {
    return refuseDismiss("--pool requires an explicit --subscription <id>.")
  }
  return {
    ok: true,
    value: {
      ...(subscription !== undefined ? { subscription } : {}),
      ...(pool !== undefined ? { pool } : {}),
      ...(forHours !== undefined ? { forHours } : {}),
      ...(until !== undefined ? { until } : {}),
      clear,
      json,
    },
  }
}

function readArgValue(argv: readonly string[], index: number, flag: string): string | undefined {
  const arg = argv[index]!
  const raw = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : argv[index + 1]
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || trimmed.startsWith("-") ? undefined : trimmed
}

function refuseDismiss(cause: string): { readonly ok: false; readonly refusal: string } {
  return {
    ok: false,
    refusal: `REFUSED: ${cause}\nThe way out:\n  1. See supported options with: quotapus advise dismiss --help`,
  }
}

function buildAdvisePath(args: ParsedAdviseArgs): string {
  const params = new URLSearchParams()
  if (args.subscriptions.length === 1) {
    params.set("subscription", args.subscriptions[0]!)
  } else if (args.subscriptions.length > 1) {
    params.set("subscriptions", args.subscriptions.join(","))
  }
  if (args.allPools) params.set("allPools", "1")
  const qs = params.toString()
  return qs.length > 0 ? `/v1/advise?${qs}` : "/v1/advise"
}

function buildClearDismissPath(args: ParsedDismissArgs): string {
  const params = new URLSearchParams()
  if (args.subscription !== undefined) params.set("subscription", args.subscription)
  if (args.pool !== undefined) params.set("pool", args.pool)
  const qs = params.toString()
  return qs.length > 0 ? `/v1/advise/dismiss?${qs}` : "/v1/advise/dismiss"
}

function adviseServerRefusal(baseUrl: string, reason: string): string {
  return [
    "ERROR: quotapus cannot update or read subscription advice from the running server.",
    `The cause: ${asOneLine(reason)}`,
    `The server that was asked: ${baseUrl}`,
    "The way out:",
    "  1. Verify the server is running and up to date: quotapus limits",
    `  2. Check server health: curl ${baseUrl.replace(/\/+$/, "")}/health`,
  ].join("\n")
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
