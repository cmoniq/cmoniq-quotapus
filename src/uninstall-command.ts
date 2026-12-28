/**
 * The `uninstall` command of quotapus.
 *
 * Unregisters `tools.quotapus` from the machine's Cmoniq tools registry while leaving every
 * other tool untouched. The user's configuration file stays on disk unless `--purge` is passed.
 */

import { existsSync, rmSync } from "node:fs"
import { cmoniqToolsPath } from "@cmoniq/cmoniq-config"
import { asOneLine } from "./cli-refusals.js"
import { printResult, reportError, reportNote } from "./output.js"
import { QUOTAPUS_TOOL, unregisterQuotapus } from "./registry.js"
import { removeQuotapusSkills } from "./skills.js"
import { uninstallSyncQuotaSchedule, type ScheduleCommandRunner } from "./sync-quota-install.js"
import {
  clearQuotapusInstallIdIfLastPurged,
  maybeDispatchQuotapusUninstallPulse,
} from "./telemetry.js"

/** Inputs for uninstalling quotapus from the machine. */
export interface UninstallOptions {
  /** Path to the quotapus configuration file to keep or purge. */
  readonly configPath: string
  /** Whether to also delete the configuration file on disk. */
  readonly purge?: boolean
  /** Environment used to locate `cmoniq-tools.json`. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional schedule command runner override for testing without invoking host systemctl/launchctl. */
  readonly runCmd?: ScheduleCommandRunner
}

/** Structured outcome of `quotapus uninstall`. */
export interface UninstallResult {
  readonly ok: true
  readonly tool: typeof QUOTAPUS_TOOL
  readonly registryPath: string
  readonly registryRemoved: boolean
  readonly skillsRemoved: readonly string[]
  readonly scheduleRemoved: readonly string[]
  readonly claudeStatusLineRemoved: boolean
  readonly kept: readonly string[]
  readonly purged: readonly string[]
}

/**
 * Unregister quotapus from `cmoniq-tools.json` and optionally purge its config file.
 *
 * Every other entry in `cmoniq-tools.json` and all `cmon-logging` archives stay untouched.
 */
export function runUninstall(options: UninstallOptions): UninstallResult {
  const env = options.env ?? process.env
  const registryPath = cmoniqToolsPath(env)
  const skillsRemoved = removeQuotapusSkills({ env }).removed
  const syncCleanup = uninstallSyncQuotaSchedule({
    includeClaudeStatusLine: true,
    env,
    ...(options.runCmd ? { runCmd: options.runCmd } : {}),
  })
  const registryRemoved = unregisterQuotapus(env)
  const kept: string[] = []
  const purged: string[] = []

  if (existsSync(options.configPath)) {
    if (options.purge === true) {
      rmSync(options.configPath)
      purged.push(options.configPath)
    } else {
      kept.push(options.configPath)
    }
  }
  if (options.purge === true) {
    clearQuotapusInstallIdIfLastPurged(env)
  }

  return {
    ok: true,
    tool: QUOTAPUS_TOOL,
    registryPath,
    registryRemoved,
    skillsRemoved,
    scheduleRemoved: syncCleanup.filesRemoved,
    claudeStatusLineRemoved: syncCleanup.claudeStatusLineRemoved,
    kept,
    purged,
  }
}

/** Render a human-readable summary of `quotapus uninstall`. */
export function renderUninstall(result: UninstallResult): string {
  const removedAny =
    result.registryRemoved ||
    result.skillsRemoved.length > 0 ||
    result.scheduleRemoved.length > 0 ||
    result.claudeStatusLineRemoved ||
    result.purged.length > 0
  const lines: string[] = [
    removedAny
      ? "quotapus was uninstalled from the machine."
      : "quotapus had nothing registered on the machine.",
    result.registryRemoved
      ? `  registry: removed quotapus from ${result.registryPath}`
      : `  registry: quotapus was not registered in ${result.registryPath}`,
    `  skills: ${result.skillsRemoved.length} removed`,
  ]
  for (const file of result.scheduleRemoved) {
    lines.push(`  schedule removed: ${file}`)
  }
  if (result.claudeStatusLineRemoved) {
    lines.push("  claude statusLine: removed quotapus command")
  }
  for (const file of result.purged) {
    lines.push(`  purged: ${file}`)
  }
  for (const file of result.kept) {
    lines.push(`  kept: ${file} (pass --purge to remove it)`)
  }
  lines.push('  package: run "npm uninstall -g @cmoniq/cmoniq-quotapus" to remove the CLI itself')
  return lines.join("\n")
}

/** Execute the `quotapus uninstall` CLI subcommand. */
export async function uninstallCommand(
  configPath: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const purge = argv.includes("--purge")
  const json = argv.includes("--json")
  reportNote("quotapus starts the command of the command line", "quotapus.run.started", {
    command: "uninstall",
    purge,
  })
  try {
    await maybeDispatchQuotapusUninstallPulse({ env })
    const result = runUninstall({ configPath, purge, env })
    reportNote("quotapus was uninstalled from the machine", "quotapus.uninstall.completed", {
      registryRemoved: result.registryRemoved,
      purged: result.purged.length,
    })
    printResult(json ? JSON.stringify(result, null, 2) : renderUninstall(result))
    return 0
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const message = [
      "ERROR: quotapus could not complete uninstall.",
      `The cause: ${asOneLine(reason)}`,
      "The way out:",
      `  1. Fix permissions or JSON syntax on ${cmoniqToolsPath(env)} and ${configPath}.`,
      "  2. Run: quotapus uninstall",
    ].join("\n")
    reportError(message, "quotapus.uninstall.failed", err instanceof Error ? err : undefined)
    return 1
  }
}
