/**
 * Workstation quota collector detection, inspection, and OS schedule templates (SRQ-QTP-026).
 *
 * Pure helpers and template renderers shared by `sync-quota-install.ts` and `doctor-freshness.ts`:
 * detects installed `agy` / `codex` binaries, inspects Claude Code `statusLine` ownership,
 * and renders Linux `systemd --user` units and macOS `launchd` LaunchAgent plists.
 */

import { accessSync, constants, existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { xdgConfigHome } from "@cmoniq/cmoniq-config"
import { REMOTE_ENV_FILENAME, readRemoteEnvConfig } from "./remote-client.js"
import {
  SYSTEMD_SYNC_UNIT_NAME,
  inspectSystemdSyncTimer,
  runScheduleCommand,
  type ScheduleCommandResult,
  type ScheduleCommandRunner,
  type SystemdTimerState,
} from "./sync-quota-timer.js"

export { SYSTEMD_SYNC_UNIT_NAME, inspectSystemdSyncTimer, runScheduleCommand }
export type { ScheduleCommandResult, ScheduleCommandRunner, SystemdTimerState }

/** Default interval between periodic workstation `quotapus sync-quota` runs (minutes). */
export const DEFAULT_SYNC_INTERVAL_MINUTES = 10

/** Allowed bounds for `--interval` in minutes (`1..60`). */
export const MIN_SYNC_INTERVAL_MINUTES = 1
export const MAX_SYNC_INTERVAL_MINUTES = 60

/** Delay after boot before the first `systemd --user` quota sync fires (minutes). */
export const SYSTEMD_TIMER_ON_BOOT_MINUTES = 2

/** Delay after timer activation so post-boot installs and restarts arm a trigger instead of entering `active (elapsed)`. */
export const SYSTEMD_TIMER_ON_ACTIVE_MINUTES = 1

/** Managed macOS `launchd` LaunchAgent label. */
export const LAUNCHD_SYNC_LABEL = "eu.cmoniq.quotapus.sync-quota"

/** Canonical Claude Code `statusLine` command managed by quotapus when `--claude-statusline` is opted in. */
export const QUOTAPUS_CLAUDE_STATUSLINE_COMMAND =
  "quotapus sync-quota --from-claude-statusline --print-status"

/** Detected presence of a local quota collector CLI binary on PATH. */
export interface DetectedCollectorBinary {
  readonly bin: string
  readonly available: boolean
}

/** Summary of local quota collector binaries and installed freshness hooks. */
export interface SyncQuotaSetupInspection {
  readonly collectors: {
    readonly google: DetectedCollectorBinary
    readonly openai: DetectedCollectorBinary
  }
  readonly scheduleInstalled: boolean
  readonly schedulePaths: readonly string[]
  readonly scheduleTimerState?: SystemdTimerState
  readonly claudeStatusLine: "quotapus" | "custom" | "absent"
  readonly claudeSettingsPath: string
}

/** Sanitized non-loopback remote quotapus gateway discovered from env or `remote.env`. */
export interface ConfiguredRemoteGateway {
  readonly url: string
  readonly source: "env" | "remote.env"
}

/** Resolve the user's home directory from `env.HOME` or OS fallback. */
export function resolveUserHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || homedir()
}

/** Resolve the Claude Code `settings.json` path for an environment. */
export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDir = env.CLAUDE_CONFIG_DIR?.trim()
  if (explicitDir) return join(explicitDir, "settings.json")
  return join(resolveUserHome(env), ".claude", "settings.json")
}

/** Resolve Linux `systemd --user` service and timer unit paths for `quotapus sync-quota`. */
export function systemdSyncPaths(env: NodeJS.ProcessEnv): {
  readonly service: string
  readonly timer: string
} {
  const dir = join(xdgConfigHome(env), "systemd", "user")
  return {
    service: join(dir, `${SYSTEMD_SYNC_UNIT_NAME}.service`),
    timer: join(dir, `${SYSTEMD_SYNC_UNIT_NAME}.timer`),
  }
}

/** Resolve the default optional `remote.env` file for `quotapus sync-quota`. */
export function defaultRemoteEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgConfigHome(env), "quotapus", REMOTE_ENV_FILENAME)
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return bare === "localhost" || bare === "::1" || bare === "0.0.0.0" || bare.startsWith("127.")
}

function parseNonLoopbackOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (isLoopbackHost(parsed.hostname)) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

/**
 * Detect a non-loopback remote quotapus gateway from `QUOTAPUS_REMOTE_URL` or `remote.env`.
 *
 * Returns only the sanitized origin (`scheme://host[:port]`) and never reads or returns secrets.
 */
export function detectConfiguredRemoteUrl(
  env: NodeJS.ProcessEnv = process.env,
): ConfiguredRemoteGateway | undefined {
  if (Object.prototype.hasOwnProperty.call(env, "QUOTAPUS_REMOTE_URL") && env.QUOTAPUS_REMOTE_URL !== undefined) {
    const fromEnv = env.QUOTAPUS_REMOTE_URL.trim()
    if (!fromEnv) return undefined
    const origin = parseNonLoopbackOrigin(fromEnv)
    return origin ? { url: origin, source: "env" } : undefined
  }
  const fromFile = readRemoteEnvConfig(env)
  if (!fromFile?.remoteUrl) return undefined
  const origin = parseNonLoopbackOrigin(fromFile.remoteUrl)
  return origin ? { url: origin, source: "remote.env" } : undefined
}

/** Resolve macOS `launchd` LaunchAgent plist path for `quotapus sync-quota`. */
export function launchdSyncPlistPath(env: NodeJS.ProcessEnv): string {
  return join(resolveUserHome(env), "Library", "LaunchAgents", `${LAUNCHD_SYNC_LABEL}.plist`)
}

/** Check whether a CLI binary name or explicit path is executable in `env.PATH`. */
export function isExecutableAvailable(bin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const trimmed = bin.trim()
  if (!trimmed) return false
  if (trimmed.includes("/")) {
    try {
      accessSync(trimmed, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  const pathValue = env.PATH ?? ""
  for (const dir of pathValue.split(":")) {
    if (!dir) continue
    try {
      accessSync(join(dir, trimmed), constants.X_OK)
      return true
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return false
}

/** Detect installed local CLI quota collectors (`agy` for Google, `codex` for OpenAI). */
export function detectQuotaCollectorBinaries(env: NodeJS.ProcessEnv = process.env): {
  readonly google: DetectedCollectorBinary
  readonly openai: DetectedCollectorBinary
} {
  const googleBin = env.QUOTAPUS_AGY_BIN?.trim() || "agy"
  const openaiBin = env.QUOTAPUS_CODEX_BIN?.trim() || "codex"
  return {
    google: { bin: googleBin, available: isExecutableAvailable(googleBin, env) },
    openai: { bin: openaiBin, available: isExecutableAvailable(openaiBin, env) },
  }
}

/** Read the current Claude Code `statusLine` ownership state without mutating anything. */
export function readClaudeStatusLineState(
  settingsFile: string,
): "quotapus" | "custom" | "absent" {
  if (!existsSync(settingsFile)) return "absent"
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>
    const statusLine = parsed?.statusLine
    if (statusLine === undefined || statusLine === null) return "absent"
    if (
      typeof statusLine === "object" &&
      !Array.isArray(statusLine) &&
      (statusLine as { command?: unknown }).command === QUOTAPUS_CLAUDE_STATUSLINE_COMMAND
    ) {
      return "quotapus"
    }
    return "custom"
  } catch {
    return "custom"
  }
}

/** Inspect local collector availability, periodic schedule files, and Claude `statusLine`. */
export function inspectSyncQuotaSetup(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  runCmd?: ScheduleCommandRunner,
): SyncQuotaSetupInspection {
  const collectors = detectQuotaCollectorBinaries(env)
  const settingsFile = claudeSettingsPath(env)
  const schedulePaths: string[] = []
  if (platform === "linux") {
    const unit = systemdSyncPaths(env)
    if (existsSync(unit.service)) schedulePaths.push(unit.service)
    if (existsSync(unit.timer)) schedulePaths.push(unit.timer)
  } else if (platform === "darwin") {
    const plist = launchdSyncPlistPath(env)
    if (existsSync(plist)) schedulePaths.push(plist)
  }
  const scheduleInstalled =
    platform === "linux" ? schedulePaths.length === 2 : schedulePaths.length === 1
  const scheduleTimerState =
    platform === "linux" && scheduleInstalled ? inspectSystemdSyncTimer(env, runCmd) : undefined
  return {
    collectors,
    scheduleInstalled,
    schedulePaths,
    ...(scheduleTimerState !== undefined ? { scheduleTimerState } : {}),
    claudeStatusLine: readClaudeStatusLineState(settingsFile),
    claudeSettingsPath: settingsFile,
  }
}

function quoteSystemdArg(value: string): string {
  if (!/[\s"'\\]/.test(value)) return value
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

/** Render the Linux `systemd --user` oneshot service unit for `quotapus sync-quota`. */
export function renderSystemdSyncService(options: {
  readonly nodePath: string
  readonly entryPath: string
  readonly servicePath: string
  readonly configPath?: string
  readonly envFile?: string
}): string {
  const execParts = [options.nodePath, options.entryPath, "sync-quota"]
  if (options.configPath) execParts.push("--config", options.configPath)
  const escapedPath = options.servicePath.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
  const lines = [
    "[Unit]",
    "Description=quotapus - refresh workstation multi-provider quota snapshots",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${execParts.map(quoteSystemdArg).join(" ")}`,
    `Environment="PATH=${escapedPath}"`,
  ]
  if (options.envFile) {
    lines.push(`EnvironmentFile=-${quoteSystemdArg(options.envFile)}`)
  }
  return `${lines.join("\n")}\n`
}

/** Render the Linux `systemd --user` timer unit for `quotapus sync-quota`. */
export function renderSystemdSyncTimer(intervalMinutes: number): string {
  return [
    "[Unit]",
    "Description=quotapus - periodic workstation quota sync timer",
    "",
    "[Timer]",
    `OnBootSec=${SYSTEMD_TIMER_ON_BOOT_MINUTES}min`,
    `OnActiveSec=${SYSTEMD_TIMER_ON_ACTIVE_MINUTES}min`,
    `OnUnitActiveSec=${intervalMinutes}min`,
    "Persistent=true",
    `Unit=${SYSTEMD_SYNC_UNIT_NAME}.service`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n")
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

/** Render the macOS `launchd` LaunchAgent plist for `quotapus sync-quota`. */
export function renderLaunchdSyncPlist(options: {
  readonly nodePath: string
  readonly entryPath: string
  readonly servicePath: string
  readonly intervalMinutes: number
  readonly configPath?: string
  readonly envFile?: string
}): string {
  const args = options.envFile
    ? [
        "/bin/sh",
        "-c",
        options.configPath
          ? 'set -a; [ -f "$1" ] && . "$1"; set +a; exec "$2" "$3" sync-quota --config "$4"'
          : 'set -a; [ -f "$1" ] && . "$1"; set +a; exec "$2" "$3" sync-quota',
        "--",
        options.envFile,
        options.nodePath,
        options.entryPath,
        ...(options.configPath ? [options.configPath] : []),
      ]
    : [
        options.nodePath,
        options.entryPath,
        "sync-quota",
        ...(options.configPath ? ["--config", options.configPath] : []),
      ]
  const argXml = args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LAUNCHD_SYNC_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argXml,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    `    <key>PATH</key><string>${escapeXml(options.servicePath)}</string>`,
    "  </dict>",
    `  <key>StartInterval</key><integer>${options.intervalMinutes * 60}</integer>`,
    "  <key>RunAtLoad</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}
