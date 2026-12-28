/**
 * The entry of quotapus in the registry of the tools of the machine (SRQ-QTP-015).
 *
 * The registry belongs to the machine and not to one tool: quotapus writes its own entry and
 * leaves every other tool of the registry as it is. The entry names the models that quotapus
 * serves, so that the tools which mark a batch task know which model runs it (SRQ-RAT-158) -
 * a model that nobody serves fails later as a task that nobody planned.
 */
import {
  cmoniqToolsPath,
  readCmoniqServiceOwner,
  readCmoniqToolsRegistry,
  removeCmoniqToolEntry,
  supervisorCommand,
  upsertCmoniqToolEntry,
  type CmoniqToolEntry,
} from "@cmoniq/cmoniq-config"
import { getLogger } from "./logger.js"

/** The name of quotapus in the registry of the tools of the machine. */
export const QUOTAPUS_TOOL = "quotapus"

/** The package of quotapus on npm. */
export const QUOTAPUS_PACKAGE = "@cmoniq/cmoniq-quotapus"

/**
 * Remove the entry of quotapus from the registry of the tools of the machine.
 *
 * Every other tool of the registry stays as it is. Returns whether an entry was removed.
 */
export function unregisterQuotapus(env: NodeJS.ProcessEnv = process.env): boolean {
  return removeCmoniqToolEntry(cmoniqToolsPath(env), QUOTAPUS_TOOL)
}

/**
 * The command that starts quotapus on this machine, for a person to run.
 *
 * It asks the supervisor when the registry names one. A registry that cannot be read names none:
 * the message that carries the command reports another failure and must still appear.
 */
export function serviceStartCommand(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const owner = readCmoniqServiceOwner(cmoniqToolsPath(env), QUOTAPUS_TOOL)
    return supervisorCommand(owner, "start")?.join(" ") ?? "quotapus serve"
  } catch {
    return "quotapus serve"
  }
}

/**
 * Record the models that quotapus serves in its entry of the registry.
 *
 * The entry keeps every field it had, and every other tool of the registry stays as it is. A
 * registry that cannot be read or written is a warning and not a refusal: quotapus serves the
 * calls of the tools whether the registry knows its models or not.
 *
 * @param models the models of the configuration that serves now.
 * @param env the environment of the caller - the registry of the machine is named by it.
 */
export function recordServedModels(
  models: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const registryPath = cmoniqToolsPath(env)
  try {
    const existing = readCmoniqToolsRegistry(registryPath).tools[QUOTAPUS_TOOL]
    const entry: CmoniqToolEntry = {
      ...existing,
      package: QUOTAPUS_PACKAGE,
      enabled: existing?.enabled ?? true,
      models: [...new Set(models)].sort(),
    }
    upsertCmoniqToolEntry(registryPath, QUOTAPUS_TOOL, entry)
  } catch (err) {
    getLogger().warn("the models of quotapus were not recorded in the registry of the tools", {
      event: "quotapus.registry.failed",
      registry: registryPath,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}
