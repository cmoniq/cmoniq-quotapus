/**
 * Lifecycle commands for quotapus: `init`, `update`, and `doctor`.
 *
 * Follows the uniform Cmoniq 4-command lifecycle contract alongside `uninstall-command.ts`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  upsertCmoniqToolEntry,
  xdgConfigHome,
  type CmoniqToolEntry,
  type TelemetryDoctorStatus,
} from "@cmoniq/cmoniq-config"
import type { DoctorConnectionsReport } from "@cmoniq/cmoniq-map"
import { asOneLine } from "./cli-refusals.js"
import { defaultQuotapusStateDir, loadConfig } from "./config.js"
import {
  checkQuotaFreshnessDoctor, checkRizzstructionsDoctor,
  formatQuotapusDoctorText, inspectQuotapusDoctorConnections,
} from "./doctor-freshness.js"
import { printResult, reportError, reportNote, reportRefusal } from "./output.js"
import { QUOTAPUS_PACKAGE, QUOTAPUS_TOOL } from "./registry.js"
import { createSecretReader } from "./secrets.js"
import {
  checkQuotapusSkills,
  deliverQuotapusSkills,
  quotapusDeckFolder,
  quotapusPushFunction,
} from "./skills.js"
import { readKey } from "./subscription-keys.js"
import type { ScheduleCommandRunner } from "./sync-quota-install.js"
import { readQuotapusTelemetryStatus } from "./telemetry.js"

/** Inputs for `runInit`. */
export interface InitOptions {
  readonly configPath: string
  readonly yes?: boolean
  readonly force?: boolean
  readonly env?: NodeJS.ProcessEnv
}

/** Structured outcome of `quotapus init`. */
export interface InitResult {
  readonly command: "init"
  readonly ok: true
  readonly tool: typeof QUOTAPUS_TOOL
  readonly configPath: string
  readonly configWritten: boolean
  readonly registryPath: string
  readonly skillsWritten: readonly string[]
}

/** Outcome of `runInit`: success or safe refusal without `--yes`. */
export type InitOutcome =
  | { readonly ok: true; readonly result: InitResult }
  | { readonly ok: false; readonly message: string; readonly wayOut: string }

/** Inputs for `runUpdate`. */
export interface UpdateOptions {
  readonly configPath: string
  readonly env?: NodeJS.ProcessEnv
}

/** Structured outcome of `quotapus update`. */
export interface UpdateResult {
  readonly command: "update"
  readonly ok: true
  readonly tool: typeof QUOTAPUS_TOOL
  readonly configPath: string
  readonly registryPath: string
  readonly models: readonly string[]
  readonly skillsWritten: readonly string[]
}

/** Outcome of `runUpdate`. */
export type UpdateOutcome =
  | { readonly ok: true; readonly result: UpdateResult }
  | { readonly ok: false; readonly message: string; readonly wayOut: string }

/** One diagnostic check reported by `quotapus doctor`. */
export interface DoctorCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
  readonly remediation?: string
}

/** Structured outcome of `quotapus doctor`. */
export interface DoctorResult {
  readonly command: "doctor"
  readonly ok: boolean
  readonly tool: typeof QUOTAPUS_TOOL
  readonly configPath: string
  readonly registryPath: string
  readonly telemetry: TelemetryDoctorStatus
  readonly checks: readonly DoctorCheck[]
  readonly connections: DoctorConnectionsReport
}

/** Path to the shipped starter configuration template inside the quotapus package. */
function starterTemplatePath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../config/default.json")
}

/** Register or refresh `tools.quotapus` in the machine's Cmoniq tools registry. */
function upsertQuotapusRegistry(
  configPath: string,
  models: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const registryPath = cmoniqToolsPath(env)
  const existing = readCmoniqToolsRegistry(registryPath).tools[QUOTAPUS_TOOL]
  const deckDir = quotapusDeckFolder()
  const entry: CmoniqToolEntry = {
    ...existing,
    package: QUOTAPUS_PACKAGE,
    enabled: existing?.enabled ?? true,
    configFiles: [configPath],
    serviceOwner: existing?.serviceOwner ?? { kind: "tool" },
    ...(deckDir === undefined ? {} : { rizzdeck: deckDir, pushFunction: quotapusPushFunction(deckDir) }),
    ...(models === undefined ? {} : { models: [...new Set(models)].sort() }),
  }
  upsertCmoniqToolEntry(registryPath, QUOTAPUS_TOOL, entry)
  return registryPath
}

/**
 * Initialize quotapus on the machine (refusing safely without `--yes`).
 *
 * Writes starter `config.json` when absent (or `--force`) and registers `tools.quotapus`.
 */
export function runInit(options: InitOptions): InitOutcome {
  const env = options.env ?? process.env
  const registryPath = cmoniqToolsPath(env)
  if (options.yes !== true) {
    const wayOut = [
      "quotapus init --yes",
      ` --config ${options.configPath}`,
      options.force ? " --force" : "",
    ].join("")
    return {
      ok: false,
      message: `init would write ${options.configPath} (if absent), register ${QUOTAPUS_TOOL} in ${registryPath}, and install bundled skills.`,
      wayOut,
    }
  }

  let configWritten = false
  if (!existsSync(options.configPath) || options.force === true) {
    const template = readFileSync(starterTemplatePath(), "utf8")
    mkdirSync(dirname(options.configPath), { recursive: true })
    writeFileSync(options.configPath, template, "utf8")
    configWritten = true
  }

  const loaded = loadConfig(options.configPath)
  const models = loaded.ok ? loaded.config.allowedModels : undefined
  upsertQuotapusRegistry(options.configPath, models, env)
  const skillsWritten = deliverQuotapusSkills({ configPath: options.configPath, env })

  return {
    ok: true,
    result: {
      command: "init",
      ok: true,
      tool: QUOTAPUS_TOOL,
      configPath: options.configPath,
      configWritten,
      registryPath,
      skillsWritten,
    },
  }
}

/** Refresh `tools.quotapus` in `cmoniq-tools.json` from an existing valid configuration. */
export function runUpdate(options: UpdateOptions): UpdateOutcome {
  const env = options.env ?? process.env
  if (!existsSync(options.configPath)) {
    return {
      ok: false,
      message: `quotapus is not initialized at ${options.configPath}.`,
      wayOut: `quotapus init --yes --config ${options.configPath}`,
    }
  }
  const loaded = loadConfig(options.configPath)
  if (!loaded.ok) {
    return {
      ok: false,
      message: `the configuration ${options.configPath} is invalid: ${loaded.reason}`,
      wayOut: `quotapus check --config ${options.configPath}`,
    }
  }
  const registryPath = upsertQuotapusRegistry(options.configPath, loaded.config.allowedModels, env)
  const skillsWritten = deliverQuotapusSkills({ configPath: options.configPath, env })
  return {
    ok: true,
    result: {
      command: "update",
      ok: true,
      tool: QUOTAPUS_TOOL,
      configPath: options.configPath,
      registryPath,
      models: [...new Set(loaded.config.allowedModels)].sort(),
      skillsWritten,
    },
  }
}

/** Inspect quotapus config, subscription secret resolution, and tools-registry state. */
export function runDoctor(options: {
  readonly configPath: string
  readonly env?: NodeJS.ProcessEnv
  readonly runCmd?: ScheduleCommandRunner
}): DoctorResult {
  const env = options.env ?? process.env
  const registryPath = cmoniqToolsPath(env)
  const checks: DoctorCheck[] = []

  const loaded = loadConfig(options.configPath)
  if (!existsSync(options.configPath)) {
    checks.push({
      name: "config",
      ok: false,
      detail: `configuration file missing at ${options.configPath}`,
      remediation: `quotapus init --yes --config ${options.configPath}`,
    })
  } else if (!loaded.ok) {
    checks.push({
      name: "config",
      ok: false,
      detail: loaded.reason,
      remediation: `quotapus check --config ${options.configPath}`,
    })
  } else {
    checks.push({
      name: "config",
      ok: true,
      detail: `configuration valid at ${options.configPath} (port ${loaded.config.port})`,
    })
    try {
      const reader = createSecretReader()
      readKey(reader, loaded.config)
      checks.push({
        name: "secret",
        ok: true,
        detail: `subscription key readable for provider ${loaded.config.upstream.provider}`,
      })
    } catch (error) {
      checks.push({
        name: "secret",
        ok: false,
        detail: `subscription key unreadable: ${asOneLine(error instanceof Error ? error.message : String(error))}`,
        remediation: `configure subscriptionKeys.${loaded.config.upstream.provider} in ${options.configPath}`,
      })
    }
  }

  try {
    const entry = readCmoniqToolsRegistry(registryPath).tools[QUOTAPUS_TOOL]
    if (entry === undefined) {
      checks.push({
        name: "registry",
        ok: false,
        detail: `quotapus is not registered in ${registryPath}`,
        remediation: `quotapus init --yes --config ${options.configPath}`,
      })
    } else {
      checks.push({ name: "registry", ok: true, detail: `quotapus registered in ${registryPath}` })
    }
  } catch (error) {
    checks.push({
      name: "registry",
      ok: false,
      detail: `registry unreadable at ${registryPath}: ${asOneLine(error instanceof Error ? error.message : String(error))}`,
      remediation: `repair ${registryPath} and run quotapus init --yes`,
    })
  }

  checks.push(checkSkillsDoctor(options.configPath, env))
  const stateDir = loaded.ok ? (loaded.config.stateDir ?? defaultQuotapusStateDir(env)) : defaultQuotapusStateDir(env)
  checks.push(
    checkQuotaFreshnessDoctor({
      stateDir,
      env,
      ...(options.runCmd ? { runCmd: options.runCmd } : {}),
    }),
  )
  checks.push(checkRizzstructionsDoctor({ env, registryPath }))

  return {
    command: "doctor",
    ok: checks.every((check) => check.ok),
    tool: QUOTAPUS_TOOL,
    configPath: options.configPath,
    registryPath,
    telemetry: readQuotapusTelemetryStatus(env),
    checks,
    connections: inspectQuotapusDoctorConnections(env),
  }
}

/** Execute `quotapus init`, `quotapus update`, or `quotapus doctor` from the CLI. */
export function runLifecycleCommand(
  command: "init" | "update" | "doctor",
  configPath: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const json = argv.includes("--json")
  reportNote("quotapus starts the command of the command line", "quotapus.run.started", { command })
  try {
    if (command === "init") {
      const outcome = runInit({ configPath, yes: argv.includes("--yes"), force: argv.includes("--force"), env })
      if (!outcome.ok) {
        reportRefusal(`REFUSED: ${outcome.message}\n  Run: ${outcome.wayOut}`, "quotapus.init.refused")
        if (json) printResult(JSON.stringify({ command: "init", ok: false, message: outcome.message, wayOut: outcome.wayOut }, null, 2))
        return 1
      }
      const result = outcome.result
      printResult(
        json
          ? JSON.stringify(result, null, 2)
          : [
              `quotapus initialized on the machine.`,
              `  config: ${result.configPath} (${result.configWritten ? "written" : "kept"})`,
              `  registry: ${result.registryPath}`,
              `  skills: ${result.skillsWritten.length} written`,
            ].join("\n"),
      )
      return 0
    }
    if (command === "update") {
      const outcome = runUpdate({ configPath, env })
      if (!outcome.ok) {
        reportRefusal(`REFUSED: ${outcome.message}\n  Run: ${outcome.wayOut}`, "quotapus.update.refused")
        if (json) printResult(JSON.stringify({ command: "update", ok: false, message: outcome.message, wayOut: outcome.wayOut }, null, 2))
        return 1
      }
      const result = outcome.result
      printResult(
        json
          ? JSON.stringify(result, null, 2)
          : [
              `quotapus installation is up to date.`,
              `  config: ${result.configPath} (kept)`,
              `  registry: ${result.registryPath} (models: ${result.models.join(", ")})`,
              `  skills: ${result.skillsWritten.length} written`,
            ].join("\n"),
      )
      return 0
    }
    const result = runDoctor({ configPath, env })
    printResult(json ? JSON.stringify(result, null, 2) : formatQuotapusDoctorText(result))
    return result.ok ? 0 : 1
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    reportError(`ERROR: quotapus ${command} failed: ${asOneLine(reason)}`, `quotapus.${command}.failed`, err instanceof Error ? err : undefined)
    return 1
  }
}

/** Resolve the default quotapus config path for an environment. */
export function defaultQuotapusConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.QUOTAPUS_CONFIG?.trim()
  if (fromEnv) return fromEnv
  return join(xdgConfigHome(env), "quotapus", "config.json")
}

function checkSkillsDoctor(configPath: string, env: NodeJS.ProcessEnv): DoctorCheck {
  try {
    const report = checkQuotapusSkills({ configPath, env })
    if (report.upToDate) {
      return { name: "skills", ok: true, detail: "installed quotapus skills are up to date" }
    }
    const parts: string[] = []
    if (report.missing.length > 0) parts.push(`${report.missing.length} missing`)
    if (report.outdated.length > 0) parts.push(`${report.outdated.length} outdated`)
    if (report.stale.length > 0) parts.push(`${report.stale.length} stale`)
    if (report.leftOver.length > 0) parts.push(`${report.leftOver.length} leftover`)
    if (report.rizzplays.length > 0) parts.push(`${report.rizzplays.length} rizzplay drift`)
    if (report.recordedMissing.length > 0) parts.push(`${report.recordedMissing.length} recorded missing`)
    return {
      name: "skills",
      ok: false,
      detail: `installed quotapus skills need refresh (${parts.join(", ")})`,
      remediation: `quotapus update --config ${configPath}`,
    }
  } catch (error) {
    return {
      name: "skills",
      ok: false,
      detail: `quotapus skills check failed: ${asOneLine(error instanceof Error ? error.message : String(error))}`,
      remediation: `quotapus update --config ${configPath}`,
    }
  }
}
