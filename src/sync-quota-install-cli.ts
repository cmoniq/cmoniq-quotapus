/**
 * CLI subcommand handlers for `quotapus sync-quota install|uninstall` (SRQ-QTP-026).
 */

import type { LevelNode } from "./cli-levels.js"
import { printResult, reportNote, reportRefusal } from "./output.js"
import {
  DEFAULT_SYNC_INTERVAL_MINUTES,
  MAX_SYNC_INTERVAL_MINUTES,
  MIN_SYNC_INTERVAL_MINUTES,
  installSyncQuotaSchedule,
  uninstallSyncQuotaSchedule,
} from "./sync-quota-install.js"

/** CLI level declaration for `quotapus sync-quota install`. */
export const QUOTAPUS_SYNC_QUOTA_INSTALL_LEVEL: LevelNode = {
  name: "install",
  summary: "install periodic workstation quota sync timer (and optional Claude statusLine)",
  usage:
    "[--yes] [--interval <minutes>] [--claude-statusline] [--env-file <path>] [--config <path>] [--json]",
  flags: ["--yes", "--interval", "--claude-statusline", "--env-file", "--config", "--json"],
  children: [],
}

/** CLI level declaration for `quotapus sync-quota uninstall`. */
export const QUOTAPUS_SYNC_QUOTA_UNINSTALL_LEVEL: LevelNode = {
  name: "uninstall",
  summary: "remove quotapus-managed sync-quota schedule (and managed Claude statusLine)",
  usage: "[--json]",
  flags: ["--json"],
  children: [],
}

function readFlagValue(
  args: readonly string[],
  name: string,
): { readonly present: boolean; readonly value?: string } {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === name) {
      const next = args[i + 1]
      return next !== undefined ? { present: true, value: next } : { present: true }
    }
    if (arg.startsWith(`${name}=`)) {
      return { present: true, value: arg.slice(name.length + 1) }
    }
  }
  return { present: false }
}

/** CLI handler for `quotapus sync-quota install`. */
export function runSyncQuotaInstallCommand(
  rest: readonly string[],
  explicitConfigPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const wantJson = rest.includes("--json")
  const intervalFlag = readFlagValue(rest, "--interval")
  let intervalMinutes = DEFAULT_SYNC_INTERVAL_MINUTES
  if (intervalFlag.present) {
    const raw = intervalFlag.value?.trim() ?? ""
    if (!/^\d+$/.test(raw)) {
      reportRefusal(
        `REFUSED: invalid --interval ${JSON.stringify(intervalFlag.value ?? "")}; expected integer ${MIN_SYNC_INTERVAL_MINUTES}..${MAX_SYNC_INTERVAL_MINUTES}`,
        "quotapus.command.refused",
      )
      return 2
    }
    intervalMinutes = Number.parseInt(raw, 10)
  }

  const envFileFlag = readFlagValue(rest, "--env-file")
  if (envFileFlag.present && !envFileFlag.value?.trim()) {
    reportRefusal("REFUSED: --env-file requires a non-empty file path", "quotapus.command.refused")
    return 2
  }
  const envFile = envFileFlag.value?.trim()

  const outcome = installSyncQuotaSchedule({
    yes: rest.includes("--yes"),
    intervalMinutes,
    claudeStatusLine: rest.includes("--claude-statusline"),
    ...(envFile ? { envFile } : {}),
    ...(explicitConfigPath ? { configPath: explicitConfigPath } : {}),
    env,
  })
  if (!outcome.ok) {
    reportRefusal(
      `REFUSED: ${outcome.message}\n  Run: ${outcome.wayOut}`,
      "quotapus.sync_quota_install.refused",
    )
    if (wantJson) {
      printResult(
        JSON.stringify(
          {
            command: "sync-quota install",
            ok: false,
            message: outcome.message,
            wayOut: outcome.wayOut,
          },
          null,
          2,
        ),
      )
    }
    return outcome.exitCode
  }
  const res = outcome.result
  reportNote(
    "quotapus installed workstation quota sync schedule",
    "quotapus.sync_quota_install.completed",
    {
      platform: res.platform,
      interval_minutes: res.intervalMinutes,
      activated: res.activated,
      claude_statusline: res.claudeStatusLine,
    },
  )
  if (wantJson) {
    printResult(JSON.stringify(res, null, 2))
  } else {
    const lines = [
      `Installed periodic quotapus sync-quota schedule (${res.platform}, every ${res.intervalMinutes}m).`,
      ...res.filesWritten.map((f) => `  file: ${f}`),
      `  active: ${res.activated ? "yes" : "no"}`,
      ...(res.activationNote ? [`  note: ${res.activationNote}`] : []),
      ...(res.claudeStatusLine !== "skipped"
        ? [`  claude statusLine: ${res.claudeStatusLine} (${res.claudeSettingsPath})`]
        : []),
    ]
    printResult(lines.join("\n"))
  }
  return 0
}

/** CLI handler for `quotapus sync-quota uninstall`. */
export function runSyncQuotaUninstallCommand(
  rest: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const wantJson = rest.includes("--json")
  const res = uninstallSyncQuotaSchedule({ includeClaudeStatusLine: true, env })
  reportNote(
    "quotapus removed workstation quota sync schedule",
    "quotapus.sync_quota_uninstall.completed",
    {
      files_removed: res.filesRemoved.length,
      claude_statusline_removed: res.claudeStatusLineRemoved,
    },
  )
  if (wantJson) {
    printResult(JSON.stringify(res, null, 2))
  } else {
    const lines = [
      res.filesRemoved.length > 0 || res.claudeStatusLineRemoved
        ? "Removed quotapus workstation quota sync wiring."
        : "No quotapus-managed quota sync schedule was installed.",
      ...res.filesRemoved.map((f) => `  removed: ${f}`),
      ...(res.claudeStatusLineRemoved ? ["  claude statusLine: removed quotapus command"] : []),
      ...(res.claudeStatusLinePreserved
        ? ["  claude statusLine: preserved custom user statusLine"]
        : []),
    ]
    printResult(lines.join("\n"))
  }
  return 0
}
