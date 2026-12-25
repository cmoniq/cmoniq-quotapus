/**
 * CLI command `quotapus sync-quota` (SRQ-QTP-023).
 *
 * Collects live quota readings on a developer workstation and pushes them to
 * `PUT /v1/limits/:subscription` on the local or remote (`QUOTAPUS_REMOTE_URL`) quotapus
 * server:
 * - Active CLI collectors: Google Antigravity (`agy usage --json`) and OpenAI Codex
 *   (`codex -s read-only -a never app-server` -> `account/rateLimits/read`).
 * - Passive Claude Code statusLine ingest: `--from-claude-statusline [--print-status]`
 *   reads `rate_limits` JSON from stdin without leaking paths or prompt metadata.
 */

import { hostname } from "node:os"
import { isValidMachineId } from "./activity-store.js"
import type { LevelNode } from "./cli-levels.js"
import { printResult, reportRefusal } from "./output.js"
import {
  collectAgyQuota,
  collectCodexQuota,
  formatClaudeStatusLine,
  parseClaudeStatusLineInput,
} from "./quota-collectors.js"
import type { AdviceAnswer } from "./advise.js"
import type { QuotaSnapshotInput } from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"

import {
  QUOTAPUS_SYNC_QUOTA_INSTALL_LEVEL,
  QUOTAPUS_SYNC_QUOTA_UNINSTALL_LEVEL,
  runSyncQuotaInstallCommand,
  runSyncQuotaUninstallCommand,
} from "./sync-quota-install-cli.js"
import { detectQuotaCollectorBinaries } from "./sync-quota-schedule.js"

/** Supported active CLI provider collectors for `quotapus sync-quota`. */
export const CLI_QUOTA_PROVIDERS = ["google", "openai"] as const

/** Timeout for statusLine push requests so Claude Code's TUI is never delayed. */
const STATUSLINE_PUSH_TIMEOUT_MS = 2_500

/** Maximum bytes accepted on stdin for `--from-claude-statusline` (256 KiB). */
const MAX_STDIN_BYTES = 262_144

/** CLI level declaration for `quotapus sync-quota`. */
export const QUOTAPUS_SYNC_QUOTA_LEVEL: LevelNode = {
  name: "sync-quota",
  summary: "collect local CLI or Claude statusLine quotas and push to quotapus",
  usage:
    "[install|uninstall] [--provider <google|openai>...] [--from-claude-statusline] [--print-status] [--machine <id>] [--config <path>] [--dry-run] [--json]",
  flags: [
    "--provider",
    "--from-claude-statusline",
    "--print-status",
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

  const fromClaude = rest.includes("--from-claude-statusline")
  const printStatus = rest.includes("--print-status")
  const dryRun = rest.includes("--dry-run")
  const wantJson = rest.includes("--json")
  const requestedProviders = flagValues(rest, "--provider")

  if (fromClaude && requestedProviders.length > 0) {
    reportRefusal(
      "REFUSED: --from-claude-statusline cannot be combined with --provider",
      "quotapus.command.refused",
    )
    return 2
  }
  if (printStatus && !fromClaude) {
    reportRefusal(
      "REFUSED: --print-status is only valid together with --from-claude-statusline",
      "quotapus.command.refused",
    )
    return 2
  }

  if (fromClaude) {
    return await runClaudeStatusLineSync({
      machineId,
      explicitConfigPath,
      printStatus,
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
          ? " For Claude Code, pipe statusLine JSON into `quotapus sync-quota --from-claude-statusline`."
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

async function runClaudeStatusLineSync(options: {
  readonly machineId: string
  readonly explicitConfigPath?: string
  readonly printStatus: boolean
  readonly dryRun: boolean
  readonly wantJson: boolean
}): Promise<number> {
  const stdinResult = await readStdinBounded(MAX_STDIN_BYTES)
  if (!stdinResult.ok) {
    if (options.printStatus) return 0
    reportRefusal(`ERROR: ${stdinResult.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  const readAt = new Date().toISOString()
  const parsed = parseClaudeStatusLineInput(stdinResult.value, readAt, options.machineId)
  if (!parsed.ok) {
    if (options.printStatus) return 0
    reportRefusal(`REFUSED: ${parsed.reason}`, "quotapus.command.refused")
    return 1
  }
  if (parsed.empty) {
    if (options.wantJson) {
      printResult(JSON.stringify({ ok: true, skipped: true, reason: parsed.reason }, null, 2))
    }
    return 0
  }

  const snapshot = parsed.snapshot
  const statusText = formatClaudeStatusLine(snapshot.windows)

  if (options.dryRun) {
    if (options.wantJson) {
      printResult(JSON.stringify({ dryRun: true, snapshot }, null, 2))
    } else {
      printResult(options.printStatus ? statusText : `dry-run: ${statusText}`)
    }
    return 0
  }

  const target = resolveRemoteTarget({
    ...(options.explicitConfigPath ? { explicitConfigPath: options.explicitConfigPath } : {}),
  })
  if (!target.ok) {
    if (options.printStatus) {
      printResult(statusText)
      return 0
    }
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }

  const push = await pushSnapshot(target.baseUrl, target.apiToken, snapshot, STATUSLINE_PUSH_TIMEOUT_MS)
  if (!push.ok) {
    if (options.printStatus) {
      // Fail open for Claude Code's status bar so an unreachable server never breaks the TUI.
      printResult(statusText)
      return 0
    }
    reportRefusal(`ERROR: failed to sync claude quota: ${push.reason}`, "quotapus.quota.sync_failed")
    return 1
  }

  await syncAdviceToLocalRizzstructions(target.baseUrl, target.apiToken, STATUSLINE_PUSH_TIMEOUT_MS)

  if (options.wantJson) {
    printResult(
      JSON.stringify({ ok: true, recordedHistory: push.recordedHistory, snapshot }, null, 2),
    )
  } else {
    printResult(options.printStatus ? statusText : `claude: synced (${statusText})`)
  }
  return 0
}

/** Fetch fresh advice from the quotapus target and best-effort push it to local rizzstructions. */
async function syncAdviceToLocalRizzstructions(
  baseUrl: string,
  apiToken: string | undefined,
  timeoutMs: number,
): Promise<void> {
  try {
    const reply = await requestQuotapusJson({
      baseUrl,
      path: "/v1/advise",
      method: "GET",
      timeoutMs,
      ...(apiToken ? { apiToken } : {}),
    })
    if (reply.ok && reply.body && typeof reply.body === "object") {
      await publishQuotaAdviceToRizzstructions(reply.body as AdviceAnswer)
    }
  } catch {
    // Best-effort fail-open: never disturb quota sync or Claude statusLine output.
  }
}

async function pushSnapshot(
  baseUrl: string,
  apiToken: string | undefined,
  snapshot: QuotaSnapshotInput,
  timeoutMs?: number,
): Promise<
  | { readonly ok: true; readonly recordedHistory: boolean }
  | { readonly ok: false; readonly reason: string }
> {
  const payload = {
    label: snapshot.label,
    source: snapshot.source,
    ...(snapshot.sourceMachine ? { sourceMachine: snapshot.sourceMachine } : {}),
    readAt: snapshot.readAt,
    ...(snapshot.note ? { note: snapshot.note } : {}),
    windows: snapshot.windows,
  }
  const reply = await requestQuotapusJson({
    baseUrl,
    path: `/v1/limits/${encodeURIComponent(snapshot.subscription)}`,
    method: "PUT",
    body: payload,
    ...(apiToken ? { apiToken } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  if (!reply.ok) return { ok: false, reason: reply.reason }
  const recordedHistory =
    typeof reply.body === "object" &&
    reply.body !== null &&
    (reply.body as { recordedHistory?: unknown }).recordedHistory === true
  return { ok: true, recordedHistory }
}

async function readStdinBounded(
  maxBytes: number,
): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buf.length
    if (total > maxBytes) {
      return { ok: false, reason: `stdin payload exceeds maximum size of ${maxBytes} bytes` }
    }
    chunks.push(buf)
  }
  return { ok: true, value: Buffer.concat(chunks).toString("utf8") }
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
