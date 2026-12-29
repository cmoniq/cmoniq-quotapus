#!/usr/bin/env node
/**
 * The command line of quotapus.
 *
 * Seven commands:
 *
 * - `quotapus serve` — the process: it listens on the loopback interface and serves the
 *   calls of the tools.
 * - `quotapus check` — it reads the configuration and the key of the subscription and says
 *   whether the process could start. The install script uses it before it starts the unit.
 * - `quotapus limits` — it asks the running server how much room is left in the
 *   subscriptions. The command never reads a key: the server holds them.
 * - `quotapus init` — it writes the starter configuration, registers quotapus in the
 *   registry of the tools of the machine, and installs the bundled skills. Without `--yes`
 *   it refuses and names the command that would do the work.
 * - `quotapus update` — it refreshes the entry of quotapus in the registry and the bundled
 *   skills from the configuration that serves now. It never overwrites the configuration.
 * - `quotapus doctor` — it checks the configuration, the secret reference, the entry in the
 *   registry, and the installed skills, and it names the way out of every problem it finds.
 * - `quotapus uninstall` — it removes the bundled skills and unregisters quotapus from the
 *   machine. The configuration and the archives stay unless `--purge` is passed.
 *
 * The run creates its logger when it starts and closes it when it ends: the archive of the
 * run holds the line of its start, the lines of its work and the line of its end with the
 * exit code.
 *
 * A refusal carries its verdict on the first line, its cause with the values that caused
 * it and the way out; it is logged as ERROR and ends the run with an exit code that is not
 * 0 (SRQ-QTP-007).
 */

import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { QUOTAPUS_SYNC_ACTIVITY_LEVEL, runSyncActivityCommand } from "./activity-command.js"
import { QUOTAPUS_ADVISE_LEVEL, runAdviseCommand } from "./advise-command.js"
import { QUOTAPUS_SYNC_QUOTA_LEVEL, runSyncQuotaCommand } from "./sync-quota-command.js"
import {
  asksForUsage,
  levelUsage,
  resolveLevel,
  unknownFlagOf,
  type LevelNode,
} from "./cli-levels.js"
import { configRefusal, keyRefusal, startRefusal, unknownWordRefusal } from "./cli-refusals.js"
import { DEFAULT_CONFIG_PATH, loadConfig } from "./config.js"
import { closeLogger, startLogger } from "./logger.js"
import { defaultQuotapusConfigPath, runLifecycleCommand } from "./lifecycle-commands.js"
import { showLimits } from "./limits-command.js"
import { printResult, reportError, reportNote, reportRefusal } from "./output.js"
import { resolveRemoteTarget } from "./remote-client.js"
import { serve } from "./serve-command.js"
import { createSecretReader, type SecretReader } from "./secrets.js"
import { resolveServerBind } from "./server-auth.js"
import { readKey } from "./subscription-keys.js"
import {
  QUOTAPUS_FEEDBACK_LEVEL,
  QUOTAPUS_TELEMETRY_LEVEL,
  finalizeQuotapusCliTelemetry,
  runQuotapusFeedbackCommand,
  runQuotapusTelemetryCommand,
} from "./telemetry.js"
import { QUOTAPUS_UNRESERVED_LEVEL, runUnreservedCommand } from "./unreserved-command.js"
import { uninstallCommand } from "./uninstall-command.js"
import { VERSION } from "./version.js"

/** The commands of the tool. */
const USAGE = [
  `quotapus ${VERSION} - the gateway of the model calls of the tools`,
  "",
  "usage:",
  "  quotapus serve [--config <path>]   serve the calls of the tools",
  "  quotapus check [--config <path>]   tell whether the process could start",
  "  quotapus limits [--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]",
  "                                     tell the room left, recorded history, or burn-rate summary in the subscriptions",
  "  quotapus advise [dismiss] [--config <path>] [--subscription <id>...] [--all-pools] [--json]",
  "                                     recommend which subscription pool to use (or dismiss switch nudges)",
  "  quotapus unreserved <add|list|remove> [options]",
  "                                     manage one-off unreserved calendar windows",
  "  quotapus sync-activity [--machine <id>] [--subscription <id>] [--dry-run] [--json]",
  "                                     push hour-truncated local activity timestamps",
  "  quotapus sync-quota [install|uninstall] [--provider <google|openai>...] [--from-claude-statusline] [--from-claude-stream-json] [--print-status] [--dry-run] [--json]",
  "                                     collect local CLI/Claude quotas or install periodic workstation sync",
  "  quotapus init [--config <path>] [--yes] [--force] [--json]",
  "                                     write starter config, register quotapus, and install bundled skills",
  "  quotapus update [--config <path>] [--json]",
  "                                     refresh quotapus registry entry and bundled skills from the active config",
  "  quotapus doctor [--config <path>] [--json]",
  "                                     check config, secret reference, tools registry, and bundled skills",
  "  quotapus uninstall [--config <path>] [--purge] [--json]",
  "                                     remove bundled skills and unregister quotapus from the machine",
  "  quotapus telemetry [status|preview|enable|mute|disable|reset-id] [--json]",
  "                                     inspect, preview, enable, mute, disable, or rotate optional anonymous telemetry",
  "  quotapus feedback [--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--dry-run|--send] [--json]",
  "                                     preview (default) or send redacted voluntary product feedback",
  "  quotapus help | --help | -h        print this usage",
  "  quotapus version | --version | -V  print the version",
  "",
  "the configuration of the process:",
  `  ${DEFAULT_CONFIG_PATH} (or the path of --config, or $QUOTAPUS_CONFIG)`,
].join("\n")

/** The levels of the command line of the tool. */
const LEVELS: LevelNode = {
  name: "quotapus",
  summary: "the gateway of the model calls of the tools",
  usage: USAGE,
  flags: [],
  children: [
    {
      name: "serve",
      summary: "serve the calls of the tools",
      usage: "[--config <path>]",
      flags: ["--config"],
      children: [],
    },
    {
      name: "check",
      summary: "tell whether the process could start",
      usage: "[--config <path>]",
      flags: ["--config"],
      children: [],
    },
    {
      name: "limits",
      summary: "tell the room left, recorded history, or burn-rate summary in the subscriptions",
      usage: "[--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]",
      flags: ["--config", "--history", "--summary", "--subscription", "--since", "--until", "--limit", "--json"],
      children: [],
    },
    QUOTAPUS_ADVISE_LEVEL,
    QUOTAPUS_UNRESERVED_LEVEL,
    QUOTAPUS_SYNC_ACTIVITY_LEVEL,
    QUOTAPUS_SYNC_QUOTA_LEVEL,
    {
      name: "init",
      summary: "write starter config, register quotapus, and install bundled skills",
      usage: "[--config <path>] [--yes] [--force] [--json]",
      flags: ["--config", "--yes", "--force", "--json"],
      children: [],
    },
    {
      name: "update",
      summary: "refresh quotapus registry entry and bundled skills from the active config",
      usage: "[--config <path>] [--json]",
      flags: ["--config", "--json"],
      children: [],
    },
    {
      name: "doctor",
      summary: "check config, secret reference, tools registry, and bundled skills",
      usage: "[--config <path>] [--json]",
      flags: ["--config", "--json"],
      children: [],
    },
    {
      name: "uninstall",
      summary: "remove bundled skills and unregister quotapus from the machine",
      usage: "[--config <path>] [--purge] [--json]",
      flags: ["--config", "--purge", "--json"],
      children: [],
    },
    QUOTAPUS_TELEMETRY_LEVEL,
    QUOTAPUS_FEEDBACK_LEVEL,
    {
      name: "help",
      summary: "print the usage of the tool",
      usage: "",
      flags: [],
      children: [],
    },
    {
      name: "version",
      summary: "print the version",
      usage: "",
      flags: [],
      children: [],
    },
  ],
}

/** Run the tool and tell the code it ends with. */
async function main(argv: string[]): Promise<number> {
  startLogger()
  const code = await run(argv)
  finalizeQuotapusCliTelemetry(argv, code)
  closeLogger(code)
  return code
}

/** Do what the command line asks and tell the code the run ends with. */
async function run(argv: string[]): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-V") {
    if (argv.length > 1) {
      reportRefusal(
        `REFUSED: "${argv[0]}" does not accept extra arguments ("${argv[1]}").\nRun: quotapus --version`,
        "quotapus.command.refused",
      )
      return 2
    }
    printResult(VERSION)
    return 0
  }
  const resolved = resolveLevel(LEVELS, argv)
  if (resolved.unknownCommand !== undefined) {
    reportRefusal(
      unknownWordRefusal("quotapus", resolved.path, resolved.level, resolved.unknownCommand, "command"),
      "quotapus.command.refused",
    )
    return 2
  }
  const rest = argv.slice(resolved.path.length)
  if (asksForUsage(rest)) {
    printResult(levelUsage("quotapus", resolved.path, resolved.level))
    return 0
  }
  const unknownFlag = unknownFlagOf(resolved.level, rest)
  if (unknownFlag !== undefined) {
    reportRefusal(
      unknownWordRefusal("quotapus", resolved.path, resolved.level, unknownFlag, "flag"),
      "quotapus.command.refused",
    )
    return 2
  }
  const command = resolved.path[0]
  if (command === undefined || command === "help") {
    printResult(USAGE)
    return 0
  }
  if (command === "version") {
    printResult(VERSION)
    return 0
  }
  if (command === "telemetry") return runQuotapusTelemetryCommand(argv.slice(1))
  if (command === "feedback") return await runQuotapusFeedbackCommand(argv.slice(1))
  if (command === "init" || command === "update" || command === "doctor") {
    return runLifecycleCommand(command, configPathOf(argv), rest)
  }
  if (command === "uninstall") {
    return await uninstallCommand(configPathOf(argv), rest)
  }
  if (command === "unreserved") {
    return await runUnreservedCommand(resolved.path[1], rest, explicitConfigPathOf(argv))
  }
  if (command === "sync-activity") {
    return await runSyncActivityCommand(rest, explicitConfigPathOf(argv))
  }
  if (command === "sync-quota") {
    return await runSyncQuotaCommand(resolved.path[1], rest, explicitConfigPathOf(argv))
  }
  if (command === "advise") {
    return await runAdviseCommand(resolved.path[1], rest, explicitConfigPathOf(argv))
  }

  reportNote("quotapus starts the command of the command line", "quotapus.run.started", { command })

  if (command === "limits") {
    const target = resolveRemoteTarget({
      ...(explicitConfigPathOf(argv) ? { explicitConfigPath: explicitConfigPathOf(argv) } : {}),
    })
    if (!target.ok) {
      reportRefusal(
        configRefusal(target.configPath ?? configPathOf(argv), target.reason),
        "quotapus.config.refused",
      )
      return 1
    }
    return await showLimits(target, argv)
  }

  const configPath = configPathOf(argv)
  const loaded = loadConfig(configPath)
  if (!loaded.ok) {
    reportRefusal(configRefusal(configPath, loaded.reason), "quotapus.config.refused")
    return 1
  }
  const config = loaded.config
  reportNote("quotapus read the configuration of the file", "quotapus.config.read", { config: configPath })

  const bind = resolveServerBind(config, process.env)
  if (!bind.ok) {
    reportRefusal(configRefusal(configPath, bind.reason), "quotapus.config.refused")
    return 1
  }

  let reader: SecretReader
  try {
    reader = createSecretReader()
  } catch (err) {
    reportRefusal(configRefusal(configPath, reasonOf(err)), "quotapus.config.refused")
    return 1
  }

  let providerKey: string
  try {
    providerKey = readKey(reader, config)
  } catch (err) {
    reportRefusal(keyRefusal(configPath, reasonOf(err)), "quotapus.key.refused")
    return 1
  }
  reportNote("quotapus read the key of the subscription", "quotapus.key.read", {
    provider: config.upstream.provider,
  })

  if (command === "check") {
    printResult(
      `the configuration ${configPath} is valid: quotapus would serve on ${bind.host}:${config.port}`,
    )
    return 0
  }

  await serve({ configPath, config, reader, providerKey })
  return 0
}

/** Explicit `--config` argument if passed on the command line, otherwise undefined. */
function explicitConfigPathOf(argv: string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--config" && argv[index + 1]) return argv[index + 1] as string
    if (argument?.startsWith("--config=")) return argument.slice("--config=".length)
  }
  return undefined
}

/** The path of the configuration: the argument, the environment or the default. */
function configPathOf(argv: string[]): string {
  return explicitConfigPathOf(argv) ?? defaultQuotapusConfigPath(process.env)
}

/** The reason of a failure, as a text. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function runCli(argv: string[]): Promise<number> {
  return await main(argv)
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
}

/** Start the tool. */
if (isDirectEntrypoint()) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code
    },
    (err: unknown) => {
      reportError(startRefusal(reasonOf(err)), "quotapus.start.failed")
      closeLogger(1)
      process.exitCode = 1
    },
  )
}
