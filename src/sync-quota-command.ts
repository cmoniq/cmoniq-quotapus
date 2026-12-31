/**
 * CLI command `quotapus sync-quota` (SRQ-QTP-022, SRQ-QTP-023, SRQ-QTP-026).
 *
 * Collects live quota readings on a developer workstation or board and pushes them to
 * `PUT /v1/limits/:subscription` on the local or remote (`QUOTAPUS_REMOTE_URL`) quotapus
 * server:
 * - Active CLI collectors: Google Antigravity (`agy usage --json`) and OpenAI Codex
 *   (`codex -s read-only -a never app-server` -> `account/rateLimits/read`).
 * - Generic passive stdin snapshot ingest: `--from-stdin [--subscription <id>]` (accepts
 *   allowlisted normalized quota JSON produced by `ide-adapter quota ingest` or any collector).
 */

import { hostname } from "node:os"
import { isValidMachineId } from "./activity-store.js"
import type { LevelNode } from "./cli-levels.js"
import { printResult, reportRefusal } from "./output.js"
import { collectAgyQuota, collectCodexQuota } from "./quota-collectors.js"
import type { QuotaSnapshotInput } from "./quota-store.js"
import { resolveRemoteTarget } from "./remote-client.js"
import {
  pushSnapshot,
  runStdinQuotaSync,
  syncAdviceToLocalRizzstructions,
} from "./sync-quota-stdin.js"
import {
  QUOTAPUS_SYNC_QUOTA_INSTALL_LEVEL,
  QUOTAPUS_SYNC_QUOTA_UNINSTALL_LEVEL,
  runSyncQuotaInstallCommand,
  runSyncQuotaUninstallCommand,
} from "./sync-quota-install-cli.js"
import { detectQuotaCollectorBinaries } from "./sync-quota-schedule.js"

/** Supported active CLI provider collectors for `quotapus sync-quota`. */
export const CLI_QUOTA_PROVIDERS = ["google", "openai"] as const

/** CLI level declaration for `quotapus sync-quota`. */
export const QUOTAPUS_SYNC_QUOTA_LEVEL: LevelNode = {
  name: "sync-quota",
  summary: "collect local CLI quotas or ingest a normalized snapshot from stdin",
  usage:
    "[install|uninstall] [--provider <google|openai>...] [--from-stdin] [--subscription <id>] [--machine <id>] [--config <path>] [--dry-run] [--json]",
  flags: [
    "--provider",
    "--from-stdin",
    "--subscription",
    "--machine",
    "--config",
    "--dry-run",
    "--json",
  ],
  children: [QUOTAPUS_SYNC_QUOTA_INSTALL_LEVEL, QUOTAPUS_SYNC_QUOTA_UNINSTALL_LEVEL],
}

/** Run `quotapus sync-quota` (or `sync-quota install|uninstall`). */
export async function runSyncQuotaCommand(
  subcommand: string | undefined,
  rest: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  if (subcommand === "install") {
    return runSyncQuotaInstallCommand(rest, explicitConfigPath)
  }
  if (subcommand === "uninstall") {
    return runSyncQuotaUninstallCommand(rest)
  }
  const machineId = (flagValue(rest, "--machine") ?? hostname()).trim()
  if (!isValidMachineId(machineId)) {
    reportRefusal(
      `REFUSED: invalid machine id ${JSON.stringify(machineId)}; pass --machine <alphanumeric-id>`,
      "quotapus.command.refused",
    )
    return 2
  }

  const fromStdin = rest.includes("--from-stdin")
  const explicitSubscription = flagValue(rest, "--subscription")
  const dryRun = rest.includes("--dry-run")
  const wantJson = rest.includes("--json")
  const requestedProviders = flagValues(rest, "--provider")

  if (fromStdin && requestedProviders.length > 0) {
    reportRefusal(
      "REFUSED: --from-stdin cannot be combined with --provider",
      "quotapus.command.refused",
    )
    return 2
  }
  if (explicitSubscription !== undefined && !fromStdin) {
    reportRefusal(
      "REFUSED: --subscription is only valid together with --from-stdin",
      "quotapus.command.refused",
    )
    return 2
  }

  if (fromStdin) {
    return await runStdinQuotaSync({
      machineId,
      ...(explicitSubscription !== undefined ? { explicitSubscription } : {}),
      ...(explicitConfigPath ? { explicitConfigPath } : {}),
      dryRun,
      wantJson,
    })
  }

  const providers =
    requestedProviders.length > 0
      ? requestedProviders.map((p) => p.trim().toLowerCase())
      : [...CLI_QUOTA_PROVIDERS]

  for (const provider of providers) {
    if (!(CLI_QUOTA_PROVIDERS as readonly string[]).includes(provider)) {
      const hint =
        provider === "claude"
          ? " For passive streams, pipe normalized snapshot JSON into `quotapus sync-quota --from-stdin` or `PUT /v1/limits/claude` (for IDE-specific streams, use `ide-adapter quota ingest`)."
          : ""
      reportRefusal(
        `REFUSED: unsupported --provider ${JSON.stringify(provider)}; allowed: ${CLI_QUOTA_PROVIDERS.join(", ")}.${hint}`,
        "quotapus.command.refused",
      )
      return 2
    }
  }

  const uniqueProviders = [...new Set(providers)]
  const target = dryRun
    ? undefined
    : resolveRemoteTarget({
        ...(explicitConfigPath ? { explicitConfigPath } : {}),
      })
  if (target && !target.ok) {
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }

  const explicitProviders = requestedProviders.length > 0
  const detected = explicitProviders ? undefined : detectQuotaCollectorBinaries(process.env)

  const results: Array<{
    readonly provider: string
    readonly ok: boolean
    readonly skipped?: boolean
    readonly recordedHistory?: boolean
    readonly snapshot?: QuotaSnapshotInput
    readonly reason?: string
  }> = []

  for (const provider of uniqueProviders) {
    if (detected) {
      const info = provider === "google" ? detected.google : detected.openai
      if (!info.available) {
        results.push({
          provider,
          ok: true,
          skipped: true,
          reason: `${info.bin} not installed on PATH`,
        })
        continue
      }
    }
    const collected =
      provider === "google"
        ? await collectAgyQuota({ sourceMachine: machineId })
        : await collectCodexQuota({ sourceMachine: machineId })
    if (!collected.ok) {
      results.push({ provider, ok: false, reason: collected.reason })
      continue
    }
    if (dryRun || !target || !target.ok) {
      results.push({ provider, ok: true, snapshot: collected.value })
      continue
    }
    const push = await pushSnapshot(target.baseUrl, target.apiToken, collected.value)
    if (!push.ok) {
      results.push({ provider, ok: false, snapshot: collected.value, reason: push.reason })
      continue
    }
    results.push({
      provider,
      ok: true,
      recordedHistory: push.recordedHistory,
      snapshot: collected.value,
    })
  }

  if (!dryRun && target && target.ok) {
    await syncAdviceToLocalRizzstructions(target.baseUrl, target.apiToken, 3_000)
  }

  const failed = results.filter((entry) => !entry.ok)
  if (wantJson) {
    printResult(JSON.stringify({ dryRun, machineId, results }, null, 2))
  } else {
    const lines = results.map((entry) => {
      if (!entry.ok) return `${entry.provider}: failed — ${entry.reason}`
      if (entry.skipped) return `${entry.provider}: skipped — ${entry.reason}`
      const windows = (entry.snapshot?.windows ?? [])
        .map((w) => `${w.model}:${w.window}=${Math.round(w.shareLeft * 100)}%`)
        .join(", ")
      return dryRun
        ? `${entry.provider}: dry-run (${windows})`
        : `${entry.provider}: synced (${windows})`
    })
    printResult(lines.join("\n"))
  }

  if (failed.length > 0) {
    if (!wantJson) {
      reportRefusal(
        `ERROR: failed to sync quota for ${failed.map((f) => f.provider).join(", ")}`,
        "quotapus.quota.sync_failed",
      )
    }
    return 1
  }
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
