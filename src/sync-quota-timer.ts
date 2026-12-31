/**
 * Live schedule command execution and Linux `systemd --user` timer inspection (SRQ-QTP-026).
 *
 * Isolates `systemctl` / `launchctl` invocations to the caller-supplied environment so tests
 * never leak onto the host's live `systemd --user` bus, and checks whether an installed
 * `quotapus-sync-quota.timer` unit is actually enabled and active.
 */

import { spawnSync } from "node:child_process"

/** Managed Linux `systemd --user` unit stem (`quotapus-sync-quota.{service,timer}`). */
export const SYSTEMD_SYNC_UNIT_NAME = "quotapus-sync-quota"

/** Outcome of a schedule management command (`systemctl` / `launchctl`). */
export interface ScheduleCommandResult {
  readonly status: number | null
  readonly stderr: string
  readonly stdout?: string
}

/** Injectable command runner for testing `systemctl` / `launchctl` without touching the host. */
export type ScheduleCommandRunner = (
  command: string,
  args: readonly string[],
) => ScheduleCommandResult

/** Live activation/enablement state of the Linux `systemd --user` sync timer. */
export type SystemdTimerState =
  | "active"
  | "elapsed"
  | "inactive"
  | "disabled"
  | "inactive-disabled"
  | "unverified"

const SYSTEMD_UNAVAILABLE_PATTERN =
  /failed to connect to bus|system has not been booted with systemd|transport endpoint is not connected|cannot find the d-bus session|no medium found/i

const SYSTEMD_ACTIVE_STATES = new Set(["active", "activating", "reloading"])
const SYSTEMD_ENABLED_STATES = new Set(["enabled", "enabled-runtime", "static"])

/** Execute a schedule command using the provided environment (never leaking host env). */
export function runScheduleCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ScheduleCommandResult {
  // connection: outside — the scheduler of the operating system
  const res = spawnSync(command, args, { encoding: "utf8", env })
  return {
    status: res.status,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  }
}

function isSystemdUnavailable(result: ScheduleCommandResult): boolean {
  if (result.status === null) return true
  if (result.status === 0) return false
  const stdout = (result.stdout ?? "").trim()
  const stderr = result.stderr.trim()
  if (SYSTEMD_UNAVAILABLE_PATTERN.test(stderr)) return true
  if (stdout.length === 0 && stderr.length > 0) return true
  return false
}

function parseSystemdProperties(stdout: string): {
  readonly activeState?: string
  readonly subState?: string
} {
  let activeState: string | undefined
  let subState: string | undefined
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const eqIndex = line.indexOf("=")
    if (eqIndex === -1) continue
    const key = line.slice(0, eqIndex)
    const value = line.slice(eqIndex + 1).trim().toLowerCase()
    if (key === "ActiveState") activeState = value
    else if (key === "SubState") subState = value
  }
  return { activeState, subState }
}

/**
 * Query `systemd --user` for the live activation, sub-state, and enablement of `quotapus-sync-quota.timer`.
 *
 * Distinguishes `ActiveState=active` + `SubState=elapsed` (no next trigger scheduled) from a healthy
 * waiting/running timer, and returns `"unverified"` when `systemctl` is absent or no user systemd
 * session bus is reachable.
 */
export function inspectSystemdSyncTimer(
  env: NodeJS.ProcessEnv = process.env,
  runCmd?: ScheduleCommandRunner,
): SystemdTimerState {
  const execCmd: ScheduleCommandRunner =
    runCmd ?? ((command, args) => runScheduleCommand(command, args, env))
  const unitName = `${SYSTEMD_SYNC_UNIT_NAME}.timer`
  const showRes = execCmd("systemctl", [
    "--user",
    "show",
    "-p",
    "ActiveState",
    "-p",
    "SubState",
    unitName,
  ])
  if (isSystemdUnavailable(showRes) || showRes.status !== 0) return "unverified"

  const { activeState, subState } = parseSystemdProperties(showRes.stdout ?? "")
  if (!activeState) return "unverified"
  if (activeState === "active" && subState === "elapsed") return "elapsed"

  const enabledRes = execCmd("systemctl", ["--user", "is-enabled", unitName])
  if (isSystemdUnavailable(enabledRes)) return "unverified"

  const enabledOut = (enabledRes.stdout ?? "").trim().toLowerCase()
  const isActive = SYSTEMD_ACTIVE_STATES.has(activeState)
  const isEnabled = enabledRes.status === 0 || SYSTEMD_ENABLED_STATES.has(enabledOut)

  if (isActive && isEnabled) return "active"
  if (!isActive && !isEnabled) return "inactive-disabled"
  if (!isActive) return "inactive"
  return "disabled"
}
