/**
 * CLI command `quotapus sync-activity` (SRQ-QTP-020, PRQ-BRD-003).
 *
 * Collects ONLY hour-truncated UTC timestamps from this machine's local OpenCode and
 * Claude Code histories (zero prompt text, file paths, or secrets) and pushes them to
 * `PUT /v1/activity/:machineId` so the remote server's `quotapus-pro` combines developer activity
 * globally across all machines sharing a subscription.
 */

import { hostname } from "node:os"
import { isValidMachineId } from "./activity-store.js"
import type { LevelNode } from "./cli-levels.js"
import { collectLocalActiveHours } from "./local-activity.js"
import { printResult, reportRefusal } from "./output.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"

/** Default subscription list when `--subscription` is omitted on `sync-activity`. */
const DEFAULT_SYNC_SUBSCRIPTIONS = ["minimax", "claude", "google"] as const

/** CLI level declaration for `quotapus sync-activity`. */
export const QUOTAPUS_SYNC_ACTIVITY_LEVEL: LevelNode = {
  name: "sync-activity",
  summary: "push hour-truncated local developer activity timestamps to quotapus",
  usage:
    "[--machine <id>] [--subscription <name>...] [--opencode-db <path>] [--claude-dir <path>] [--config <path>] [--dry-run] [--json]",
  flags: [
    "--machine",
    "--subscription",
    "--opencode-db",
    "--claude-dir",
    "--config",
    "--dry-run",
    "--json",
  ],
  children: [],
}

/** Run `quotapus sync-activity`. */
export async function runSyncActivityCommand(
  rest: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  const machineId = (flagValue(rest, "--machine") ?? hostname()).trim()
  if (!isValidMachineId(machineId)) {
    reportRefusal(
      `REFUSED: invalid machine id ${JSON.stringify(machineId)}; pass --machine <alphanumeric-id>`,
      "quotapus.command.refused",
    )
    return 2
  }
  const subscriptions = flagValues(rest, "--subscription")
  const effectiveSubscriptions =
    subscriptions.length > 0 ? subscriptions : [...DEFAULT_SYNC_SUBSCRIPTIONS]
  const openCodeDatabasePath = flagValue(rest, "--opencode-db")
  const claudeProjectsPath = flagValue(rest, "--claude-dir")
  const dryRun = rest.includes("--dry-run")
  const wantJson = rest.includes("--json")

  const now = new Date()
  const activeHours = collectLocalActiveHours({
    ...(openCodeDatabasePath ? { openCodeDatabasePath } : {}),
    ...(claudeProjectsPath ? { claudeProjectsPath } : {}),
    now,
  })
  const payload = {
    subscriptions: effectiveSubscriptions,
    activeHours,
    updatedAt: now.toISOString(),
  }

  if (dryRun) {
    printResult(
      wantJson
        ? JSON.stringify({ dryRun: true, machineId, ...payload }, null, 2)
        : `dry-run: would push ${activeHours.length} active hour(s) for machine "${machineId}" (${effectiveSubscriptions.join(", ")})`,
    )
    return 0
  }

  const target = resolveRemoteTarget({
    ...(explicitConfigPath ? { explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }

  const reply = await requestQuotapusJson({
    baseUrl: target.baseUrl,
    path: `/v1/activity/${encodeURIComponent(machineId)}`,
    method: "PUT",
    body: payload,
    ...(target.apiToken ? { apiToken: target.apiToken } : {}),
  })
  if (!reply.ok) {
    reportRefusal(`ERROR: failed to sync activity for "${machineId}": ${reply.reason}`, "quotapus.activity.failed")
    return 1
  }

  printResult(
    wantJson
      ? JSON.stringify(reply.body, null, 2)
      : `synced ${activeHours.length} active hour(s) for machine "${machineId}" to ${target.baseUrl}`,
  )
  return 0
}

function flagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (a === name && args[i + 1] !== undefined) return args[i + 1]
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1)
  }
  return undefined
}

function flagValues(args: readonly string[], name: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (a === name && args[i + 1] !== undefined) {
      out.push(args[i + 1]!)
      i += 1
    } else if (a.startsWith(`${name}=`)) {
      out.push(a.slice(name.length + 1))
    }
  }
  return out
}
