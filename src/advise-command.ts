/**
 * The `advise` command: asks the running quotapus server which subscription pool to use
 * right now for manual tasks (SRQ-QTP-024).
 */

import { renderAdvice } from "./advise-report.js"
import type { LevelNode } from "./cli-levels.js"
import { asOneLine, configRefusal } from "./cli-refusals.js"
import { defaultQuotapusConfigPath } from "./lifecycle-commands.js"
import { getLogger } from "./logger.js"
import { printResult, reportNote, reportRefusal } from "./output.js"
import { isValidSubscriptionId } from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"

/** How long `quotapus advise` waits for the server before giving up. */
const ADVISE_TIMEOUT_MS = 10_000

/** Outcome fields logged for `quotapus advise`. */
const ADVISE_FIELDS = ["status", "reason"] as const

/** CLI level descriptor for `quotapus advise`. */
export const QUOTAPUS_ADVISE_LEVEL: LevelNode = {
  name: "advise",
  summary: "recommend which subscription pool to use for manual tasks right now",
  usage: "[--config <path>] [--subscription <id>] [--all-pools] [--json]",
  flags: ["--config", "--subscription", "--all-pools", "--json"],
  children: [],
}

/** Parsed options for `quotapus advise`. */
interface ParsedAdviseArgs {
  readonly subscription?: string
  readonly allPools: boolean
  readonly json: boolean
}

/**
 * Ask the local or remote quotapus server (`GET /v1/advise`) which subscription pool to use
 * for manual tasks right now.
 */
export async function runAdviseCommand(
  argv: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  const parsed = parseAdviseArgs(argv)
  if (!parsed.ok) {
    reportRefusal(parsed.refusal, "quotapus.command.refused")
    return 2
  }

  const target = resolveRemoteTarget({
    ...(explicitConfigPath ? { explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(
      configRefusal(target.configPath ?? explicitConfigPath ?? defaultQuotapusConfigPath(process.env), target.reason),
      "quotapus.config.refused",
    )
    return 1
  }

  using outcome = getLogger().outcomeLine("advise", ADVISE_FIELDS)
  const port = portOfUrl(target.baseUrl)
  const path = buildAdvisePath(parsed.value)

  reportNote("quotapus asks the running server for manual subscription advice", "quotapus.server.called", {
    endpoint: target.baseUrl,
    port,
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

  outcome.set({ status: 200, reason: null })
  outcome.end("answered", { level: "INFO", message: "quotapus advises which subscription pool to use" })
  if (parsed.value.json) {
    printResult(JSON.stringify(reply.body, null, 2))
    return 0
  }
  printResult(renderAdvice(reply.body))
  return 0
}

/** Parse and strictly validate CLI arguments after `quotapus advise`. */
function parseAdviseArgs(
  argv: readonly string[],
): { readonly ok: true; readonly value: ParsedAdviseArgs } | { readonly ok: false; readonly refusal: string } {
  let subscription: string | undefined
  let allPools = false
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === "--all-pools") {
      allPools = true
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--config") {
      i += 1
      continue
    }
    if (arg.startsWith("--config=")) {
      continue
    }
    if (arg === "--subscription" || arg.startsWith("--subscription=")) {
      const value = arg.startsWith("--subscription=") ? arg.slice("--subscription=".length) : argv[++i]
      if (value === undefined || value.trim().length === 0 || value.startsWith("-")) {
        return {
          ok: false,
          refusal: [
            "REFUSED: --subscription requires a subscription id.",
            "The way out:",
            "  1. Pass a valid id, for example: quotapus advise --subscription google",
          ].join("\n"),
        }
      }
      const trimmed = value.trim()
      if (!isValidSubscriptionId(trimmed)) {
        return {
          ok: false,
          refusal: [
            `REFUSED: invalid subscription id ${JSON.stringify(trimmed)}.`,
            "The cause: subscription ids must start with a lowercase letter or digit and contain only [a-z0-9._-].",
            "The way out:",
            "  1. Check active ids with: quotapus limits",
          ].join("\n"),
        }
      }
      subscription = trimmed
      continue
    }
    return {
      ok: false,
      refusal: [
        `REFUSED: unexpected argument for quotapus advise: ${asOneLine(arg)}.`,
        "The way out:",
        "  1. See supported options with: quotapus advise --help",
      ].join("\n"),
    }
  }

  return {
    ok: true,
    value: {
      ...(subscription !== undefined ? { subscription } : {}),
      allPools,
      json,
    },
  }
}

function buildAdvisePath(args: ParsedAdviseArgs): string {
  const params = new URLSearchParams()
  if (args.subscription !== undefined) params.set("subscription", args.subscription)
  if (args.allPools) params.set("allPools", "1")
  const qs = params.toString()
  return qs.length > 0 ? `/v1/advise?${qs}` : "/v1/advise"
}

function adviseServerRefusal(baseUrl: string, reason: string): string {
  return [
    "ERROR: quotapus cannot compute subscription advice from the running server.",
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
