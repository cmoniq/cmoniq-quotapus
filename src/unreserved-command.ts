/**
 * CLI command `quotapus unreserved add|list|remove` (SRQ-QTP-019).
 *
 * Talks to the running quotapus server (local loopback or `QUOTAPUS_REMOTE_URL` with
 * `QUOTAPUS_API_TOKEN`) so operators can schedule one-off unreserved calendar windows
 * with an explicit ordered priority list from any machine over WireGuard.
 */

import type { LevelNode } from "./cli-levels.js"
import { printResult, reportRefusal } from "./output.js"
import { requestQuotapusJson, resolveRemoteTarget } from "./remote-client.js"
import { parseTaskPriorityList, parseTaskSelector, type TaskSelector } from "./task-selector.js"
import type { UnreservedWindow } from "./unreserved-store.js"

/** CLI level declaration for `quotapus unreserved`. */
export const QUOTAPUS_UNRESERVED_LEVEL: LevelNode = {
  name: "unreserved",
  summary: "manage one-off unreserved calendar windows for batch tasks",
  usage: "<add|list|remove> [options]",
  flags: [],
  children: [
    {
      name: "add",
      summary: "add a one-off unreserved calendar window with an explicit ordered priority list",
      usage:
        "--start <iso> --end <iso> --reason <text> (--priority <spec>... | --priorities-json <json> | --chain <c> | --project <p> | --model <m> | --task <id> | --all) [--id <id>] [--config <path>] [--json]",
      flags: [
        "--start",
        "--end",
        "--reason",
        "--id",
        "--priority",
        "--priorities-json",
        "--chain",
        "--project",
        "--model",
        "--task",
        "--all",
        "--config",
        "--json",
      ],
      children: [],
    },
    {
      name: "list",
      summary: "list active (or all) one-off unreserved calendar windows",
      usage: "[--all] [--config <path>] [--json]",
      flags: ["--all", "--config", "--json"],
      children: [],
    },
    {
      name: "remove",
      summary: "remove a one-off unreserved calendar window by id",
      usage: "<id> [--config <path>] [--json]",
      flags: ["--config", "--json"],
      children: [],
    },
  ],
}

/** Execute `quotapus unreserved <subcommand> ...`. */
export async function runUnreservedCommand(
  subcommand: string | undefined,
  rest: readonly string[],
  explicitConfigPath?: string,
): Promise<number> {
  if (!subcommand) {
    reportRefusal(
      "REFUSED: quotapus unreserved needs a subcommand (add, list, or remove).\nThe way out:\n  1. Run: quotapus unreserved --help",
      "quotapus.command.refused",
    )
    return 2
  }
  const target = resolveRemoteTarget({
    ...(explicitConfigPath ? { explicitConfigPath } : {}),
  })
  if (!target.ok) {
    reportRefusal(`REFUSED: cannot locate quotapus server: ${target.reason}`, "quotapus.config.refused")
    return 1
  }
  const wantJson = rest.includes("--json")

  if (subcommand === "list") {
    const includeAll = rest.includes("--all")
    const reply = await requestQuotapusJson({
      baseUrl: target.baseUrl,
      path: includeAll ? "/v1/unreserved-windows?all=1" : "/v1/unreserved-windows",
      method: "GET",
      ...(target.apiToken ? { apiToken: target.apiToken } : {}),
    })
    if (!reply.ok) {
      reportRefusal(`ERROR: failed to list unreserved windows: ${reply.reason}`, "quotapus.unreserved.failed")
      return 1
    }
    if (wantJson) {
      printResult(JSON.stringify(reply.body, null, 2))
      return 0
    }
    const windows = ((reply.body as { windows?: readonly UnreservedWindow[] })?.windows ?? [])
    if (windows.length === 0) {
      printResult("no unreserved calendar windows configured")
      return 0
    }
    const lines = windows.map(
      (w) =>
        `${w.id}  ${w.start} -> ${w.end}  priorities=${JSON.stringify(w.priorities)}  reason=${w.reason}`,
    )
    printResult(lines.join("\n"))
    return 0
  }

  if (subcommand === "remove") {
    const id = firstPositional(rest, new Set(["--config"]))
    if (!id) {
      reportRefusal(
        "REFUSED: quotapus unreserved remove requires a window <id>.\nThe way out:\n  1. List ids: quotapus unreserved list",
        "quotapus.command.refused",
      )
      return 2
    }
    const reply = await requestQuotapusJson({
      baseUrl: target.baseUrl,
      path: `/v1/unreserved-windows/${encodeURIComponent(id)}`,
      method: "DELETE",
      ...(target.apiToken ? { apiToken: target.apiToken } : {}),
    })
    if (!reply.ok) {
      reportRefusal(`ERROR: failed to remove unreserved window "${id}": ${reply.reason}`, "quotapus.unreserved.failed")
      return 1
    }
    printResult(wantJson ? JSON.stringify(reply.body, null, 2) : `removed unreserved window ${id}`)
    return 0
  }

  if (subcommand === "add") {
    const parsed = parseAddArgs(rest)
    if (!parsed.ok) {
      reportRefusal(`REFUSED: ${parsed.reason}`, "quotapus.command.refused")
      return 2
    }
    const reply = await requestQuotapusJson({
      baseUrl: target.baseUrl,
      path: "/v1/unreserved-windows",
      method: "POST",
      body: parsed.payload,
      ...(target.apiToken ? { apiToken: target.apiToken } : {}),
    })
    if (!reply.ok) {
      reportRefusal(`ERROR: failed to add unreserved window: ${reply.reason}`, "quotapus.unreserved.failed")
      return 1
    }
    if (wantJson) {
      printResult(JSON.stringify(reply.body, null, 2))
      return 0
    }
    const w = (reply.body as { window?: UnreservedWindow })?.window
    printResult(
      w
        ? `added unreserved window ${w.id} (${w.start} -> ${w.end}) with ${w.priorities.length} priority rule(s)`
        : "added unreserved window",
    )
    return 0
  }

  reportRefusal(`REFUSED: unknown unreserved subcommand "${subcommand}"`, "quotapus.command.refused")
  return 2
}

/** Parse one `--priority <spec>` value such as `chain=audit-plans,project=reqoncile` or `all`. */
export function parsePrioritySpec(spec: string): { ok: true; selector: TaskSelector } | { ok: false; reason: string } {
  const trimmed = spec.trim()
  if (trimmed === "all") return { ok: true, selector: { all: true } }
  const obj: Record<string, unknown> = {}
  for (const part of trimmed.split(",")) {
    const eq = part.indexOf("=")
    if (eq <= 0) {
      return {
        ok: false,
        reason: `priority spec "${spec}" must use key=value pairs (chain=, project=, model=, taskId=) or "all"`,
      }
    }
    const rawKey = part.slice(0, eq).trim()
    const key = rawKey === "task" ? "taskId" : rawKey
    const value = part.slice(eq + 1).trim()
    obj[key] = key === "all" && value === "true" ? true : value
  }
  const checked = parseTaskSelector(obj, `priority "${spec}"`)
  return checked.ok ? { ok: true, selector: checked.value } : checked
}

function parseAddArgs(
  args: readonly string[],
): { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string } {
  const start = flagValue(args, "--start")
  const end = flagValue(args, "--end")
  const reason = flagValue(args, "--reason")
  const id = flagValue(args, "--id")
  const prioritiesJson = flagValue(args, "--priorities-json")
  const prioritySpecs = flagValues(args, "--priority")

  let priorities: TaskSelector[] = []
  if (prioritiesJson !== undefined) {
    let raw: unknown
    try {
      raw = JSON.parse(prioritiesJson)
    } catch (err) {
      return { ok: false, reason: `--priorities-json is not valid JSON: ${err instanceof Error ? err.message : String(err)}` }
    }
    const parsed = parseTaskPriorityList(raw, "--priorities-json", { allowEmpty: false })
    if (!parsed.ok) return parsed
    priorities = [...parsed.value]
  } else if (prioritySpecs.length > 0) {
    for (const spec of prioritySpecs) {
      const parsed = parsePrioritySpec(spec)
      if (!parsed.ok) return parsed
      priorities.push(parsed.selector)
    }
  } else {
    const shorthand: Record<string, unknown> = {}
    const chain = flagValue(args, "--chain")
    const project = flagValue(args, "--project")
    const model = flagValue(args, "--model")
    const taskId = flagValue(args, "--task")
    if (chain !== undefined) shorthand.chain = chain
    if (project !== undefined) shorthand.project = project
    if (model !== undefined) shorthand.model = model
    if (taskId !== undefined) shorthand.taskId = taskId
    if (args.includes("--all")) shorthand.all = true
    const checked = parseTaskSelector(shorthand, "unreserved window selector")
    if (!checked.ok) {
      return {
        ok: false,
        reason: `${checked.reason}; pass --priority <spec> (repeatable), --priorities-json, or --chain/--project/--model/--task/--all`,
      }
    }
    priorities = [checked.value]
  }

  return {
    ok: true,
    payload: {
      ...(id ? { id } : {}),
      start,
      end,
      reason,
      priorities,
    },
  }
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

function firstPositional(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!
    if (valueFlags.has(a)) {
      i += 1
      continue
    }
    if (a.startsWith("--")) continue
    return a
  }
  return undefined
}
