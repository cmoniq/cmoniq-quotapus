/**
 * Workstation quota freshness and local rizzstructions reachability checks for `quotapus doctor` (SRQ-QTP-026).
 *
 * Purely local and synchronous (no network round-trips): inspects persisted quota snapshots
 * under `<stateDir>/quota-snapshots/`, installed collector CLIs / periodic schedule, and
 * PID-verified `rizzstructions` loopback `service.json`.
 */

import { readCmoniqToolsRegistry, readConnectionData, readMapExtension } from "@cmoniq/cmoniq-config"
import {
  formatDoctorConnectionLines,
  inspectDoctorConnections,
  type DoctorConnectionsReport,
} from "@cmoniq/cmoniq-map"
import { QUOTAPUS_TOOL } from "./registry.js"
import { readAllQuotaSnapshots } from "./quota-store.js"
import { rizzstructionsServiceUrl } from "./rizzstructions-publish.js"
import {
  SYSTEMD_SYNC_UNIT_NAME,
  detectConfiguredRemoteUrl,
  inspectSyncQuotaSetup,
  type ScheduleCommandRunner,
  type SystemdTimerState,
} from "./sync-quota-install.js"
import type { DoctorCheck, DoctorResult } from "./lifecycle-commands.js"

/** Check map connections owned by `quotapus doctor` without affecting its exit code (SRQ-HRN-147). */
export function inspectQuotapusDoctorConnections(env: NodeJS.ProcessEnv): DoctorConnectionsReport {
  return inspectDoctorConnections(
    QUOTAPUS_TOOL,
    () => readConnectionData(env),
    () => readMapExtension(env),
  )
}

/** Render `quotapus doctor` checks and any map connection results for human output. */
export function formatQuotapusDoctorText(result: DoctorResult): string {
  const lines = result.checks.map(
    (check) => `${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}${check.remediation ? ` -> ${check.remediation}` : ""}`,
  )
  for (const line of formatDoctorConnectionLines(result.connections)) lines.push(`map  ${line}`)
  return lines.join("\n")
}

/** Freshness threshold matching rizzstructions' `quota-advice` staleness guard (30 minutes). */
export const QUOTA_FRESHNESS_MAX_AGE_MS = 30 * 60 * 1000

function formatAgeMinutes(ageMs: number): string {
  const mins = Math.max(0, Math.round(ageMs / 60_000))
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  return rem === 0 ? `${hours}h ago` : `${hours}h ${rem}m ago`
}

function describeScheduleStatus(
  scheduleInstalled: boolean,
  timerState: SystemdTimerState | undefined,
): { readonly summary: string; readonly remediation?: string } {
  if (!scheduleInstalled) return { summary: "no periodic sync timer" }
  const timerUnit = `${SYSTEMD_SYNC_UNIT_NAME}.timer`
  switch (timerState) {
    case "active":
      return { summary: "periodic sync timer active" }
    case "elapsed":
      return {
        summary: "periodic sync timer active (elapsed) with no next trigger",
        remediation: `quotapus sync-quota install --yes && systemctl --user start ${SYSTEMD_SYNC_UNIT_NAME}.service`,
      }
    case "inactive-disabled":
      return {
        summary: "periodic sync timer installed but inactive and disabled",
        remediation: `systemctl --user enable --now ${timerUnit} && quotapus sync-quota`,
      }
    case "inactive":
      return {
        summary: "periodic sync timer installed but inactive",
        remediation: `systemctl --user start ${timerUnit} && quotapus sync-quota`,
      }
    case "disabled":
      return {
        summary: "periodic sync timer active but disabled (will not start on boot)",
        remediation: `systemctl --user enable ${timerUnit}`,
      }
    default:
      return { summary: "periodic sync installed" }
  }
}

/** Check persisted multi-provider quota snapshot freshness and workstation sync wiring. */
export function checkQuotaFreshnessDoctor(options: {
  readonly stateDir: string
  readonly env: NodeJS.ProcessEnv
  readonly now?: Date
  readonly platform?: NodeJS.Platform
  readonly runCmd?: ScheduleCommandRunner
}): DoctorCheck {
  const nowMs = (options.now ?? new Date()).getTime()
  const snapshots = readAllQuotaSnapshots(options.stateDir)
  const setup = inspectSyncQuotaSetup(options.env, options.platform, options.runCmd)

  const detectedClis: string[] = []
  if (setup.collectors.google.available) detectedClis.push(setup.collectors.google.bin)
  if (setup.collectors.openai.available) detectedClis.push(setup.collectors.openai.bin)
  const cliSummary = detectedClis.length > 0 ? `CLIs: ${detectedClis.join(", ")}` : "no optional CLI collectors on PATH"
  const schedule = describeScheduleStatus(setup.scheduleInstalled, setup.scheduleTimerState)
  const scheduleSummary = schedule.summary
  const timerBroken = schedule.remediation !== undefined
  const claudeSummary =
    setup.claudeStatusLine === "quotapus"
      ? "claude statusLine wired"
      : setup.claudeStatusLine === "custom"
        ? "custom claude statusLine"
        : "claude statusLine not wired"

  const remoteGateway = detectConfiguredRemoteUrl(options.env)
  if (remoteGateway) {
    const needsSetup = detectedClis.length > 0 && !setup.scheduleInstalled
    return {
      name: "quota-freshness",
      ok: !timerBroken,
      detail: `remote gateway configured at ${remoteGateway.url} (via ${remoteGateway.source}); snapshots are stored on the remote server (${cliSummary}; ${scheduleSummary}; ${claudeSummary})`,
      ...(schedule.remediation
        ? { remediation: schedule.remediation }
        : needsSetup
          ? { remediation: "quotapus sync-quota install --yes" }
          : {}),
    }
  }

  if (snapshots.length === 0) {
    const needsSetup = detectedClis.length > 0 && !setup.scheduleInstalled
    return {
      name: "quota-freshness",
      ok: !timerBroken,
      detail: `no reported provider snapshots in ${options.stateDir} yet (${cliSummary}; ${scheduleSummary}; ${claudeSummary})`,
      ...(schedule.remediation
        ? { remediation: schedule.remediation }
        : needsSetup
          ? { remediation: "quotapus sync-quota install --yes" }
          : {}),
    }
  }

  const fresh: string[] = []
  const stale: string[] = []
  for (const snapshot of snapshots) {
    const readMs = Date.parse(snapshot.readAt)
    const ageMs = Number.isNaN(readMs) ? Number.POSITIVE_INFINITY : Math.max(0, nowMs - readMs)
    const entry = `${snapshot.subscription} (${Number.isFinite(ageMs) ? formatAgeMinutes(ageMs) : "invalid readAt"})`
    if (ageMs <= QUOTA_FRESHNESS_MAX_AGE_MS) {
      fresh.push(entry)
    } else {
      stale.push(entry)
    }
  }

  if (fresh.length === 0) {
    return {
      name: "quota-freshness",
      ok: false,
      detail: `all reported quota snapshots are stale (>30m): ${stale.join(", ")} (${scheduleSummary})`,
      remediation:
        schedule.remediation ??
        (setup.scheduleInstalled
          ? "quotapus sync-quota"
          : "quotapus sync-quota && quotapus sync-quota install --yes"),
    }
  }

  const staleSuffix = stale.length > 0 ? `; stale: ${stale.join(", ")}` : ""
  return {
    name: "quota-freshness",
    ok: !timerBroken,
    detail: `fresh snapshots: ${fresh.join(", ")}${staleSuffix} (${scheduleSummary}; ${claudeSummary})`,
    ...(schedule.remediation
      ? { remediation: schedule.remediation }
      : !setup.scheduleInstalled && detectedClis.length > 0
        ? { remediation: "quotapus sync-quota install --yes" }
        : {}),
  }
}

/** Check whether the local rizzstructions service is reachable for in-chat quota-advice nudges. */
export function checkRizzstructionsDoctor(options: {
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
}): DoctorCheck {
  const url = rizzstructionsServiceUrl(options.env)
  if (url) {
    return {
      name: "rizzstructions",
      ok: true,
      detail: `local rizzstructions service reachable at ${url} (in-chat quota-advice nudges active)`,
    }
  }

  try {
    const rizz = readCmoniqToolsRegistry(options.registryPath).tools.rizzstructions
    if (rizz !== undefined && rizz.enabled !== false) {
      return {
        name: "rizzstructions",
        ok: true,
        detail: `rizzstructions is registered in ${options.registryPath} but not running (in-chat quota-advice nudges paused)`,
        remediation: "rizzstructions doctor",
      }
    }
  } catch {
    // Registry readability is already reported by the primary registry check.
  }

  return {
    name: "rizzstructions",
    ok: true,
    detail: "rizzstructions not installed (optional; install @cmoniq/cmoniq-rizzstructions for in-chat nudges)",
  }
}
