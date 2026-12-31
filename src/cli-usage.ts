/**
 * Progressive disclosure for the top-level `quotapus --help` usage text.
 *
 * Default solo usage stays focused on local single-machine workflows (`serve`, `check`, `limits`,
 * `advise`, `sync-quota`, `init`, `update`, `doctor`, `uninstall`, `telemetry`, `feedback`).
 * Multi-machine commands (`unreserved`, `sync-activity`) remain 100% functional when invoked
 * directly and are revealed in help when `--all` is passed or when multi-machine/Pro configuration
 * (`QUOTAPUS_REMOTE_URL`, `~/.config/quotapus/remote.env`, or `quotapus-pro`) is present.
 */
import { cmoniqToolsPath, readCmoniqToolEntry } from "@cmoniq/cmoniq-config"
import { DEFAULT_CONFIG_PATH } from "./config.js"
import { resolveRegistryExtensionEntry, resolveXdgProExtensionEntry } from "./extension-resolve.js"
import { readRemoteEnvConfig } from "./remote-client.js"
import { VERSION } from "./version.js"

const PRO_TOOL_KEY = "quotapus-pro"

/** Whether `tools["quotapus-pro"]` is registered and not disabled in `cmoniq-tools.json`. */
function isProToolRegistered(env: NodeJS.ProcessEnv): boolean {
  try {
    const entry = readCmoniqToolEntry(cmoniqToolsPath(env), PRO_TOOL_KEY)
    return entry !== undefined && entry.enabled !== false
  } catch {
    return false
  }
}

/**
 * Determine whether the current environment configures remote multi-machine sync or `quotapus-pro`.
 *
 * Matches the precedence of `resolveRemoteTarget`: an explicit empty `QUOTAPUS_REMOTE_URL=""`
 * opts out of `remote.env`, while a non-empty `QUOTAPUS_REMOTE_URL` or a `remoteUrl` in
 * `remote.env` enables multi-machine disclosure. Any configured `quotapus-pro` installation or
 * `QUOTAPUS_EXTENSION` override also enables full disclosure.
 */
export function hasMultiMachineOrProConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const hasEnvRemoteUrl =
    Object.prototype.hasOwnProperty.call(env, "QUOTAPUS_REMOTE_URL") &&
    env.QUOTAPUS_REMOTE_URL !== undefined
  if (hasEnvRemoteUrl) {
    if ((env.QUOTAPUS_REMOTE_URL ?? "").trim().length > 0) return true
  } else if (readRemoteEnvConfig(env)?.remoteUrl) {
    return true
  }

  if ((env.QUOTAPUS_EXTENSION ?? "").trim().length > 0) return true
  if (isProToolRegistered(env)) return true
  if (resolveRegistryExtensionEntry(env) !== undefined) return true
  if (resolveXdgProExtensionEntry(env) !== undefined) return true
  return false
}

/** Options controlling top-level usage formatting. */
export interface RootUsageOptions {
  /** Explicitly show all commands including multi-machine commands (`--all`). */
  readonly showAll?: boolean
  /** Environment checked for remote/Pro configuration; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv
}

/** Format top-level `quotapus` usage text with quiet progressive disclosure. */
export function formatRootUsage(options: RootUsageOptions = {}): string {
  const includeMultiMachine =
    options.showAll === true || hasMultiMachineOrProConfig(options.env ?? process.env)

  const lines: string[] = [
    `quotapus ${VERSION} - the gateway of the model calls of the tools`,
    "",
    "usage:",
    "  quotapus serve [--config <path>]   serve the calls of the tools",
    "  quotapus check [--config <path>]   tell whether the process could start",
    "  quotapus limits [--config <path>] [--history] [--summary] [--subscription <id>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]",
    "                                     tell the room left, recorded history, or burn-rate summary in the subscriptions",
    "  quotapus advise [dismiss] [--config <path>] [--subscription <id>...] [--all-pools] [--json]",
    "                                     recommend which subscription pool to use (or dismiss switch nudges)",
    "  quotapus fit [--provider <subId>] [--subscriptions <id>...] [--task-class <class>] [--project <name>] [--size <S|M|L|XL>] [--tokens <n>] [--room-estimate <share>] [--safety-factor <n>] [--all-pools] [--config <path>] [--json]",
    "                                     check whether a task fits available quota and recommend fitting providers",
  ]

  if (includeMultiMachine) {
    lines.push(
      "  quotapus unreserved <add|list|remove> [options]",
      "                                     manage one-off unreserved calendar windows",
      "  quotapus sync-activity [--machine <id>] [--subscription <id>] [--dry-run] [--json]",
      "                                     push hour-truncated local activity timestamps",
    )
  }

  lines.push(
    "  quotapus sync-quota [install|uninstall] [--provider <google|openai>...] [--from-stdin] [--subscription <id>] [--machine <id>] [--dry-run] [--json]",
    "                                     collect local CLI quotas, ingest normalized stdin JSON, or install periodic workstation sync",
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
    "  quotapus help [--all] | --help [--all] | -h",
    "                                     print this usage (--all includes multi-machine commands)",
    "  quotapus version | --version | -V  print the version",
    "",
    "the configuration of the process:",
    `  ${DEFAULT_CONFIG_PATH} (or the path of --config, or $QUOTAPUS_CONFIG)`,
  )

  return lines.join("\n")
}
