/**
 * The `quotapus fit` CLI command (SRQ-QTP-036).
 *
 * Queries `POST /v1/fit` on the local or remote quotapus gateway to check whether a task
 * can finish within live 5h and weekly quota on a preferred provider and recommends fitting
 * alternative providers when it cannot.
 */

import type { LevelNode } from "./cli-levels.js"
import { configRefusal } from "./cli-refusals.js"
import { renderFitReport, type FitAnswer } from "./fit.js"
import { defaultQuotapusConfigPath } from "./lifecycle-commands.js"
import { printResult, reportRefusal } from "./output.js"
import { isValidSubscriptionId } from "./quota-store.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { TASK_SIZES, type TaskSize } from "./task-estimator.js"

const FIT_TIMEOUT_MS = 10_000

/** CLI level descriptor for `quotapus fit`. */
export const QUOTAPUS_FIT_LEVEL: LevelNode = {
  name: "fit",
  summary: "check whether a task fits available quota and recommend fitting providers",
  usage:
    "[--provider <subId>] [--subscriptions <id>...] [--task-class <class>] [--project <name>] [--size <S|M|L|XL>] [--tokens <n>] [--room-estimate <share>] [--safety-factor <n>] [--all-pools] [--config <path>] [--json]",
  flags: [
    "--provider",
    "--subscriptions",
    "--task-class",
    "--project",
    "--size",
    "--tokens",
    "--room-estimate",
    "--safety-factor",
    "--all-pools",
    "--config",
    "--json",
  ],
  children: [],
}

interface ParsedFitArgs {
  readonly provider?: string
  readonly subscriptions: readonly string[]
  readonly taskClass?: string
  readonly project?: string
  readonly size?: TaskSize
  readonly estimatedTokens?: number
  readonly roomEstimate?: number
  readonly safetyFactor?: number
  readonly includeAllPools: boolean
  readonly json: boolean
}

/** Run `quotapus fit`. */
export async function runFitCommand(
  argv: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  const parsed = parseFitArgs(argv)
  if (!parsed.ok) {
    reportRefusal(parsed.refusal, "quotapus.command.refused")
    return 2
  }
  const target = resolveRemoteTarget({
    ...(explicitConfigPath ? { explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(
      configRefusal(target.configPath ?? defaultQuotapusConfigPath(process.env), target.reason),
      "quotapus.config.refused",
    )
    return 1
  }

  const body: Record<string, unknown> = {
    includeAllPools: parsed.value.includeAllPools,
    ...(parsed.value.provider ? { provider: parsed.value.provider } : {}),
    ...(parsed.value.subscriptions.length > 0 ? { subscriptions: parsed.value.subscriptions } : {}),
    ...(parsed.value.taskClass ? { taskClass: parsed.value.taskClass } : {}),
    ...(parsed.value.project ? { project: parsed.value.project } : {}),
    ...(parsed.value.size ? { size: parsed.value.size } : {}),
    ...(parsed.value.estimatedTokens !== undefined ? { estimatedTokens: parsed.value.estimatedTokens } : {}),
    ...(parsed.value.roomEstimate !== undefined ? { roomEstimate: parsed.value.roomEstimate } : {}),
    ...(parsed.value.safetyFactor !== undefined ? { safetyFactor: parsed.value.safetyFactor } : {}),
  }

  const reply = await requestQuotapusJson({
    baseUrl: target.baseUrl,
    path: "/v1/fit",
    method: "POST",
    body,
    timeoutMs: FIT_TIMEOUT_MS,
    ...(target.apiToken ? { apiToken: target.apiToken } : {}),
  })
  if (!reply.ok) {
    reportRefusal(
      `ERROR: failed to check task fit against ${target.baseUrl}: ${reply.reason}`,
      "quotapus.fit.failed",
    )
    return 1
  }

  const answer = reply.body as FitAnswer
  printResult(parsed.value.json ? JSON.stringify(answer, null, 2) : renderFitReport(answer))
  return 0
}

function parseFitArgs(
  argv: readonly string[],
): { readonly ok: true; readonly value: ParsedFitArgs } | { readonly ok: false; readonly refusal: string } {
  let provider: string | undefined
  const subscriptions: string[] = []
  let taskClass: string | undefined
  let project: string | undefined
  let size: TaskSize | undefined
  let estimatedTokens: number | undefined
  let roomEstimate: number | undefined
  let safetyFactor: number | undefined
  let includeAllPools = false
  let json = false

  const readValue = (index: number, flag: string): { value: string; nextIndex: number } | undefined => {
    const arg = argv[index]!
    if (arg.startsWith(`${flag}=`)) {
      return { value: arg.slice(flag.length + 1), nextIndex: index }
    }
    const next = argv[index + 1]
    if (next === undefined) return undefined
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--all-pools") {
      includeAllPools = true
      continue
    }
    if (arg === "--config" || arg.startsWith("--config=")) {
      const read = readValue(i, "--config")
      if (!read) return { ok: false, refusal: "REFUSED: --config requires a path.\nRun: quotapus fit --help" }
      i = read.nextIndex
      continue
    }
    if (arg === "--provider" || arg.startsWith("--provider=")) {
      const read = readValue(i, "--provider")
      if (!read || !isValidSubscriptionId(read.value)) {
        return {
          ok: false,
          refusal: `REFUSED: invalid --provider value ${JSON.stringify(read?.value)}; pass a valid lowercase subscription id.\nRun: quotapus fit --help`,
        }
      }
      provider = read.value
      i = read.nextIndex
      continue
    }
    if (arg === "--subscriptions" || arg.startsWith("--subscriptions=")) {
      const read = readValue(i, "--subscriptions")
      if (!read || read.value.trim().length === 0) {
        return {
          ok: false,
          refusal: "REFUSED: --subscriptions requires one or more comma-separated subscription ids.\nRun: quotapus fit --help",
        }
      }
      for (const rawPart of read.value.split(",")) {
        const part = rawPart.trim()
        if (!isValidSubscriptionId(part)) {
          return {
            ok: false,
            refusal: `REFUSED: invalid subscription id ${JSON.stringify(part)} in --subscriptions.\nRun: quotapus fit --help`,
          }
        }
        if (!subscriptions.includes(part)) subscriptions.push(part)
      }
      i = read.nextIndex
      continue
    }
    if (arg === "--task-class" || arg.startsWith("--task-class=")) {
      const read = readValue(i, "--task-class")
      if (!read || read.value.trim().length === 0) {
        return { ok: false, refusal: "REFUSED: --task-class requires a non-empty class name.\nRun: quotapus fit --help" }
      }
      taskClass = read.value.trim().toLowerCase()
      i = read.nextIndex
      continue
    }
    if (arg === "--project" || arg.startsWith("--project=")) {
      const read = readValue(i, "--project")
      if (!read || read.value.trim().length === 0) {
        return { ok: false, refusal: "REFUSED: --project requires a non-empty project name.\nRun: quotapus fit --help" }
      }
      project = read.value.trim()
      i = read.nextIndex
      continue
    }
    if (arg === "--size" || arg.startsWith("--size=")) {
      const read = readValue(i, "--size")
      const normalized = read?.value.trim().toUpperCase()
      if (!normalized || !(TASK_SIZES as readonly string[]).includes(normalized)) {
        return {
          ok: false,
          refusal: `REFUSED: --size must be one of ${TASK_SIZES.join(", ")}, got ${JSON.stringify(read?.value)}.\nRun: quotapus fit --help`,
        }
      }
      size = normalized as TaskSize
      i = read!.nextIndex
      continue
    }
    if (arg === "--tokens" || arg.startsWith("--tokens=")) {
      const read = readValue(i, "--tokens")
      const parsed = read ? Number(read.value) : Number.NaN
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return {
          ok: false,
          refusal: `REFUSED: --tokens must be a positive number, got ${JSON.stringify(read?.value)}.\nRun: quotapus fit --help`,
        }
      }
      estimatedTokens = parsed
      i = read!.nextIndex
      continue
    }
    if (arg === "--room-estimate" || arg.startsWith("--room-estimate=")) {
      const read = readValue(i, "--room-estimate")
      const parsed = read ? Number(read.value) : Number.NaN
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        return {
          ok: false,
          refusal: `REFUSED: --room-estimate must be in (0, 1], got ${JSON.stringify(read?.value)}.\nRun: quotapus fit --help`,
        }
      }
      roomEstimate = parsed
      i = read!.nextIndex
      continue
    }
    if (arg === "--safety-factor" || arg.startsWith("--safety-factor=")) {
      const read = readValue(i, "--safety-factor")
      const parsed = read ? Number(read.value) : Number.NaN
      if (!Number.isFinite(parsed) || parsed < 1) {
        return {
          ok: false,
          refusal: `REFUSED: --safety-factor must be >= 1, got ${JSON.stringify(read?.value)}.\nRun: quotapus fit --help`,
        }
      }
      safetyFactor = parsed
      i = read!.nextIndex
      continue
    }
    return {
      ok: false,
      refusal: `REFUSED: unexpected argument ${JSON.stringify(arg)} for "quotapus fit".\nRun: quotapus fit --help`,
    }
  }

  if (
    taskClass === undefined &&
    size === undefined &&
    estimatedTokens === undefined &&
    roomEstimate === undefined
  ) {
    return {
      ok: false,
      refusal:
        "REFUSED: quotapus fit requires at least one of --task-class, --size, --tokens, or --room-estimate.\nRun: quotapus fit --help",
    }
  }

  return {
    ok: true,
    value: {
      ...(provider ? { provider } : {}),
      subscriptions,
      ...(taskClass ? { taskClass } : {}),
      ...(project ? { project } : {}),
      ...(size ? { size } : {}),
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      ...(roomEstimate !== undefined ? { roomEstimate } : {}),
      ...(safetyFactor !== undefined ? { safetyFactor } : {}),
      includeAllPools,
      json,
    },
  }
}
