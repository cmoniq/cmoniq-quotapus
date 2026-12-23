/**
 * Telemetry and feedback CLI handlers and fail-open lifecycle telemetry wiring for quotapus (SRQ-QTP-017).
 */
import { join } from "node:path"
import {
  clearInstallIdIfLastToolPurged,
  finalizeToolCliTelemetry,
  maybeDispatchToolDailyPulse,
  maybeDispatchToolUninstallPulse,
  readTelemetryDoctorStatus,
  recordToolUsageActivity,
  runFeedbackCliCommand,
  runTelemetryCliCommand,
  xdgConfigHome,
  type PulseSendResult,
  type TelemetryDoctorStatus,
  type TelemetryFetch,
  type ToolTelemetryIdentity,
} from "@cmoniq/cmoniq-config"
import { collectProblemEventCounts, redactText } from "@cmoniq/cmoniq-logging"
import type { LevelNode } from "./cli-levels.js"
import { printResult, reportRefusal } from "./output.js"
import { QUOTAPUS_TOOL } from "./registry.js"
import { VERSION } from "./version.js"

const SKIP_CLI_TELEMETRY = new Set(["serve", "telemetry", "feedback", "uninstall", "help", "--help", "-h", "version", "--version", "-V"])

export const QUOTAPUS_TELEMETRY_LEVEL: LevelNode = {
  name: "telemetry",
  summary: "inspect, preview, enable, mute, disable, or rotate optional anonymous telemetry",
  usage: "[status|preview|enable|mute|disable|reset-id] [--json]",
  flags: ["--json"],
  children: [
    { name: "status", summary: "show current telemetry state", usage: "[--json]", flags: ["--json"], children: [] },
    { name: "preview", summary: "preview the exact daily_pulse JSON without sending", usage: "[--json]", flags: ["--json"], children: [] },
    { name: "enable", summary: "opt in to anonymous daily_pulse telemetry", usage: "[--json]", flags: ["--json"], children: [] },
    { name: "mute", summary: "mute local check-in prompts without changing daily_pulse", usage: "[--json]", flags: ["--json"], children: [] },
    { name: "disable", summary: "disable telemetry and clear installId", usage: "[--json]", flags: ["--json"], children: [] },
    { name: "reset-id", summary: "rotate the random anonymous installId", usage: "[--json]", flags: ["--json"], children: [] },
  ],
}

export const QUOTAPUS_FEEDBACK_LEVEL: LevelNode = {
  name: "feedback",
  summary: "preview or send redacted voluntary product feedback",
  usage: "[--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--dry-run|--send] [--json]",
  flags: ["--rating", "--category", "--summary", "--origin", "--dry-run", "--send", "--json"],
  children: [],
}

export const quotapusTelemetryIdentity: ToolTelemetryIdentity = {
  tool: QUOTAPUS_TOOL,
  version: VERSION,
  configFilePath: (env) => env.QUOTAPUS_CONFIG?.trim() || join(xdgConfigHome(env), "quotapus", "config.json"),
  collectProblemStats: ({ env, now }) => collectProblemEventCounts({ env, now }),
}

export interface QuotapusTelemetryCliOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly baseUrl?: string
  readonly now?: Date | string
  readonly fetchImpl?: TelemetryFetch
  readonly generateId?: () => string
}

export function readQuotapusTelemetryStatus(env: NodeJS.ProcessEnv = process.env): TelemetryDoctorStatus {
  return readTelemetryDoctorStatus(env)
}

export function runQuotapusTelemetryCommand(
  args: readonly string[],
  options: QuotapusTelemetryCliOptions = {},
): number {
  const env = options.env ?? process.env
  try {
    const problemSummary = collectProblemEventCounts({ env, now: options.now })
    const result = runTelemetryCliCommand(args, {
      tool: QUOTAPUS_TOOL,
      version: VERSION,
      env,
      baseUrl: options.baseUrl,
      now: options.now,
      topProblemEvents: problemSummary.topProblemEvents,
      generateId: options.generateId,
    })
    printResult(result.text)
    return 0
  } catch (err) {
    reportRefusal(err instanceof Error ? err.message : String(err), "quotapus.telemetry.refused")
    return 2
  }
}

export async function runQuotapusFeedbackCommand(
  args: readonly string[],
  options: QuotapusTelemetryCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env
  try {
    const result = await runFeedbackCliCommand(args, {
      tool: QUOTAPUS_TOOL,
      version: VERSION,
      redact: redactText,
      env,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    })
    printResult(result.text)
    return 0
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    reportRefusal(message, "quotapus.feedback.refused")
    return message.startsWith("ERROR:") ? 1 : 2
  }
}

export async function maybeDispatchQuotapusDailyPulse(
  options: QuotapusTelemetryCliOptions = {},
): Promise<PulseSendResult> {
  return maybeDispatchToolDailyPulse(quotapusTelemetryIdentity, options)
}

export async function maybeDispatchQuotapusUninstallPulse(
  options: QuotapusTelemetryCliOptions = {},
): Promise<PulseSendResult> {
  return maybeDispatchToolUninstallPulse(quotapusTelemetryIdentity, options)
}

export function clearQuotapusInstallIdIfLastPurged(env: NodeJS.ProcessEnv = process.env): void {
  clearInstallIdIfLastToolPurged(env)
}

export function recordQuotapusUsage(input: {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: Date | string
  readonly runs?: number
  readonly errors?: number
  readonly refusals?: number
}): void {
  recordToolUsageActivity({ tool: QUOTAPUS_TOOL, version: VERSION, ...input })
}

export function finalizeQuotapusCliTelemetry(
  argv: readonly string[],
  exitCode: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const cmd = argv[0] ?? ""
  if (cmd === "" || SKIP_CLI_TELEMETRY.has(cmd)) return
  finalizeToolCliTelemetry(quotapusTelemetryIdentity, argv, exitCode, env)
}
