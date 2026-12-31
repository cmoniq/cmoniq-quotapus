/**
 * Turnkey workstation quota-freshness installer (`quotapus sync-quota install|uninstall`, SRQ-QTP-026).
 *
 * Writes opt-in reversible periodic schedules (`systemd --user` timer on Linux/WSL, `launchd`
 * LaunchAgent on macOS). IDE-specific passive hooks (such as Claude Code `statusLine`) belong
 * in `ide-adapter quota wire`.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_SYNC_INTERVAL_MINUTES,
  LAUNCHD_SYNC_LABEL,
  MAX_SYNC_INTERVAL_MINUTES,
  MIN_SYNC_INTERVAL_MINUTES,
  SYSTEMD_SYNC_UNIT_NAME,
  SYSTEMD_TIMER_ON_ACTIVE_MINUTES,
  SYSTEMD_TIMER_ON_BOOT_MINUTES,
  defaultRemoteEnvPath,
  detectConfiguredRemoteUrl,
  detectQuotaCollectorBinaries,
  inspectSyncQuotaSetup,
  inspectSystemdSyncTimer,
  isExecutableAvailable,
  launchdSyncPlistPath,
  renderLaunchdSyncPlist,
  renderSystemdSyncService,
  renderSystemdSyncTimer,
  resolveUserHome,
  runScheduleCommand,
  systemdSyncPaths,
  type ConfiguredRemoteGateway,
  type DetectedCollectorBinary,
  type ScheduleCommandResult,
  type ScheduleCommandRunner,
  type SyncQuotaSetupInspection,
  type SystemdTimerState,
} from "./sync-quota-schedule.js"

export {
  DEFAULT_SYNC_INTERVAL_MINUTES,
  LAUNCHD_SYNC_LABEL,
  MAX_SYNC_INTERVAL_MINUTES,
  MIN_SYNC_INTERVAL_MINUTES,
  SYSTEMD_SYNC_UNIT_NAME,
  SYSTEMD_TIMER_ON_ACTIVE_MINUTES,
  SYSTEMD_TIMER_ON_BOOT_MINUTES,
  defaultRemoteEnvPath,
  detectConfiguredRemoteUrl,
  detectQuotaCollectorBinaries,
  inspectSyncQuotaSetup,
  inspectSystemdSyncTimer,
  isExecutableAvailable,
  renderLaunchdSyncPlist,
  renderSystemdSyncService,
  renderSystemdSyncTimer,
  runScheduleCommand,
}
export type {
  ConfiguredRemoteGateway,
  DetectedCollectorBinary,
  ScheduleCommandResult,
  ScheduleCommandRunner,
  SyncQuotaSetupInspection,
  SystemdTimerState,
}

/** Inputs for `installSyncQuotaSchedule`. */
export interface InstallSyncQuotaOptions {
  readonly yes?: boolean
  readonly intervalMinutes?: number
  readonly envFile?: string
  readonly configPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly nodePath?: string
  readonly entryPath?: string
  readonly runCmd?: ScheduleCommandRunner
}

/** Structured result of `installSyncQuotaSchedule`. */
export interface SyncQuotaInstallResult {
  readonly command: "sync-quota install"
  readonly ok: true
  readonly platform: "linux" | "darwin"
  readonly intervalMinutes: number
  readonly filesWritten: readonly string[]
  readonly activated: boolean
  readonly activationNote?: string
  readonly envFile?: string
}

/** Outcome of `installSyncQuotaSchedule`. */
export type SyncQuotaInstallOutcome =
  | { readonly ok: true; readonly result: SyncQuotaInstallResult }
  | { readonly ok: false; readonly exitCode: 1 | 2; readonly message: string; readonly wayOut: string }

/** Structured result of `uninstallSyncQuotaSchedule`. */
export interface SyncQuotaUninstallResult {
  readonly command: "sync-quota uninstall"
  readonly ok: true
  readonly filesRemoved: readonly string[]
}

/** Install a periodic workstation `quotapus sync-quota` schedule. */
export function installSyncQuotaSchedule(
  options: InstallSyncQuotaOptions,
): SyncQuotaInstallOutcome {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const intervalMinutes = options.intervalMinutes ?? DEFAULT_SYNC_INTERVAL_MINUTES
  if (
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < MIN_SYNC_INTERVAL_MINUTES ||
    intervalMinutes > MAX_SYNC_INTERVAL_MINUTES
  ) {
    return {
      ok: false,
      exitCode: 2,
      message: `invalid --interval ${JSON.stringify(intervalMinutes)}; expected integer ${MIN_SYNC_INTERVAL_MINUTES}..${MAX_SYNC_INTERVAL_MINUTES} minutes`,
      wayOut: "quotapus sync-quota install --yes --interval 10",
    }
  }
  if (platform !== "linux" && platform !== "darwin") {
    return {
      ok: false,
      exitCode: 1,
      message: `automatic schedule install is supported on Linux/WSL (systemd --user) and macOS (launchd), not ${platform}`,
      wayOut: `schedule "quotapus sync-quota" every ${intervalMinutes} minutes in your OS task scheduler`,
    }
  }

  const defaultEnvFile = defaultRemoteEnvPath(env)
  const envFile =
    options.envFile?.trim() || (existsSync(defaultEnvFile) ? defaultEnvFile : undefined)

  if (options.yes !== true) {
    const targets =
      platform === "linux"
        ? `${systemdSyncPaths(env).service} and ${systemdSyncPaths(env).timer}`
        : launchdSyncPlistPath(env)
    const wayOut = [
      "quotapus sync-quota install --yes",
      intervalMinutes !== DEFAULT_SYNC_INTERVAL_MINUTES ? ` --interval ${intervalMinutes}` : "",
      options.envFile ? ` --env-file ${options.envFile}` : "",
      options.configPath ? ` --config ${options.configPath}` : "",
    ].join("")
    return {
      ok: false,
      exitCode: 1,
      message: `sync-quota install would write ${targets} (every ${intervalMinutes}m).`,
      wayOut,
    }
  }

  const nodePath = options.nodePath ?? process.execPath
  const entryPath = options.entryPath ?? resolve(dirname(fileURLToPath(import.meta.url)), "cli.js")
  const home = resolveUserHome(env)
  const servicePath = env.PATH?.trim() || `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`
  const runCmd: ScheduleCommandRunner =
    options.runCmd ?? ((command, args) => runScheduleCommand(command, args, env))

  const filesWritten: string[] = []
  let activated = false
  let activationNote: string | undefined

  if (platform === "linux") {
    const unit = systemdSyncPaths(env)
    mkdirSync(dirname(unit.service), { recursive: true })
    writeFileSync(
      unit.service,
      renderSystemdSyncService({
        nodePath,
        entryPath,
        servicePath,
        ...(options.configPath ? { configPath: options.configPath } : {}),
        ...(envFile ? { envFile } : {}),
      }),
      "utf8",
    )
    writeFileSync(unit.timer, renderSystemdSyncTimer(intervalMinutes), "utf8")
    filesWritten.push(unit.service, unit.timer)
    const reload = runCmd("systemctl", ["--user", "daemon-reload"])
    const enable =
      reload.status === 0
        ? runCmd("systemctl", ["--user", "enable", "--now", `${SYSTEMD_SYNC_UNIT_NAME}.timer`])
        : reload
    const restart =
      enable.status === 0
        ? runCmd("systemctl", ["--user", "restart", `${SYSTEMD_SYNC_UNIT_NAME}.timer`])
        : enable
    activated = restart.status === 0
    if (!activated) {
      activationNote = `units written, but systemctl --user could not activate them (${restart.stderr || "unavailable"}); run: systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_SYNC_UNIT_NAME}.timer && systemctl --user restart ${SYSTEMD_SYNC_UNIT_NAME}.timer`
    }
  } else {
    const plist = launchdSyncPlistPath(env)
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(
      plist,
      renderLaunchdSyncPlist({
        nodePath,
        entryPath,
        servicePath,
        intervalMinutes,
        ...(options.configPath ? { configPath: options.configPath } : {}),
        ...(envFile ? { envFile } : {}),
      }),
      "utf8",
    )
    filesWritten.push(plist)
    runCmd("launchctl", ["unload", plist])
    const load = runCmd("launchctl", ["load", "-w", plist])
    activated = load.status === 0
    if (!activated) {
      activationNote = `LaunchAgent written, but launchctl load failed (${load.stderr || "unavailable"}); run: launchctl load -w ${plist}`
    }
  }

  return {
    ok: true,
    result: {
      command: "sync-quota install",
      ok: true,
      platform,
      intervalMinutes,
      filesWritten,
      activated,
      ...(activationNote ? { activationNote } : {}),
      ...(envFile ? { envFile } : {}),
    },
  }
}

/** Remove quotapus-managed periodic sync schedule. */
export function uninstallSyncQuotaSchedule(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly runCmd?: ScheduleCommandRunner
} = {}): SyncQuotaUninstallResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const runCmd: ScheduleCommandRunner =
    options.runCmd ?? ((command, args) => runScheduleCommand(command, args, env))
  const filesRemoved: string[] = []

  if (platform === "linux") {
    const unit = systemdSyncPaths(env)
    if (existsSync(unit.timer) || existsSync(unit.service)) {
      runCmd("systemctl", ["--user", "disable", "--now", `${SYSTEMD_SYNC_UNIT_NAME}.timer`])
      for (const file of [unit.timer, unit.service]) {
        if (existsSync(file)) {
          rmSync(file)
          filesRemoved.push(file)
        }
      }
      runCmd("systemctl", ["--user", "daemon-reload"])
    }
  } else if (platform === "darwin") {
    const plist = launchdSyncPlistPath(env)
    if (existsSync(plist)) {
      runCmd("launchctl", ["unload", plist])
      rmSync(plist)
      filesRemoved.push(plist)
    }
  }

  return {
    command: "sync-quota uninstall",
    ok: true,
    filesRemoved,
  }
}
