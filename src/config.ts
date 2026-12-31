/**
 * The configuration of quotapus.
 *
 * One file holds everything quotapus needs: the port it listens on, the endpoint of the
 * provider, the models it allows, the names of the keys of the subscriptions in the
 * keys of the subscriptions, and the batch rooms for subscription-room planning.
 *
 * The file is read again while quotapus runs (SRQ-QTP-010): a change applies to the next
 * request that arrives. A configuration that cannot be loaded is refused with its reason,
 * and the previous one keeps serving (SRQ-QTP-007).
 */

import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs"
import { basename, dirname, join } from "node:path"
import { xdgConfigHome, xdgStateHome } from "@cmoniq/cmoniq-config"
import { validateFiveHourMaxMap } from "./five-hour-max.js"
import { validateProviderLeaseBounds, type ProviderLeaseBounds } from "./provider-lease-store.js"
import { recordServedModels } from "./registry.js"
import {
  validateTaskEstimationConfig,
  type TaskEstimationConfig,
} from "./task-estimator.js"
import {
  DEFAULT_FIT_SAFETY_FACTOR,
  parseTaskPriorityList,
  type TaskSelector,
} from "./task-selector.js"

/** The place of the configuration when nobody names another one. */
export const DEFAULT_CONFIG_PATH = join(xdgConfigHome(), "quotapus", "config.json")

/** Default directory where quotapus persists schedule inputs (unreserved windows, activity snapshots). */
export function defaultQuotapusStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.QUOTAPUS_STATE_DIR?.trim()
  if (fromEnv && fromEnv.length > 0) return fromEnv
  return join(xdgStateHome(env), "quotapus")
}

/** The time a call to the provider may take, when the configuration names none. */
export const DEFAULT_TIMEOUT_SECONDS = 120

/** How long the watcher waits after the last change of the configuration file. */
export const RELOAD_DEBOUNCE_MS = 200

/** Lowercase identifier used for provider and room names. */
const LOWERCASE_NAME = /^[a-z0-9][a-z0-9-]*$/

/** The endpoint of the provider and the provider that holds the key of the subscription. */
export interface UpstreamConfig {
  readonly baseUrl: string
  readonly provider: string
  readonly timeoutSeconds: number
}

/** Allowed placement orders for a subscription batch room (SRQ-QTP-012). */
export const WINDOW_ORDERS = ["latest-first", "earliest-first", "immediate"] as const

/** How quotapus orders eligible 5-hour windows when placing batch tasks (SRQ-QTP-012). */
export type WindowOrder = (typeof WINDOW_ORDERS)[number]

/** Default window order when a subscription batch room omits `windowOrder`. */
export const DEFAULT_WINDOW_ORDER: WindowOrder = "latest-first"

/**
 * The room that one subscription of the developer offers to the batch tasks.
 *
 * The 5-hour-max is the share of the weekly window that one 5-hour window may use at
 * most (SRQ-QTP-012); the room is the name of the group of models of the provider that
 * the window belongs to, because a provider names its windows per group of models.
 */
export interface BatchRoomConfig {
  /** The share of the week that one 5-hour window may use at most. */
  readonly fiveHourMax: number
  /** The name of the group of models the window belongs to. */
  readonly room: string
  /** Explicit placement order for 5-hour windows (SRQ-QTP-012). */
  readonly windowOrder: WindowOrder
}

/** The configuration of quotapus, as it is in the file. */
export interface QuotapusConfig {
  readonly port: number
  /** Optional bind interface override (defaults to 127.0.0.1; QUOTAPUS_HOST takes precedence). */
  readonly bindHost?: string
  readonly upstream: UpstreamConfig
  readonly allowedModels: readonly string[]
  readonly subscriptionKeys: Readonly<Record<string, string>>
  /** The room of every subscription that offers one. */
  readonly batchRooms: Readonly<Record<string, BatchRoomConfig>>
  /** General per-subscription or per-pool 5-hour-max shares in `(0, 1]` (SRQ-QTP-031). */
  readonly fiveHourMax?: Readonly<Record<string, number>>
  /** Optional TTL bounds for exclusive provider run leases (SRQ-QTP-033). */
  readonly providerLeases?: ProviderLeaseBounds
  /** Optional task token weighting, cold-start priors, and calibration overrides (SRQ-QTP-035). */
  readonly taskEstimation?: TaskEstimationConfig
  /** Optional ordered priority list of task selectors for normal batch room planning (SRQ-QTP-021). */
  readonly batchPriorities?: readonly TaskSelector[]
  /** Multiplier (>= 1, default 1.05) applied to roomEstimate during quota fit checks (SRQ-QTP-019). */
  readonly fitSafetyFactor?: number
  /** Optional directory where unreserved windows and multi-machine activity snapshots are stored. */
  readonly stateDir?: string
}

/** The result of reading a configuration: the configuration, or the reason it was refused. */
export type ConfigResult =
  | { readonly ok: true; readonly config: QuotapusConfig }
  | { readonly ok: false; readonly reason: string }

/** Read the configuration of a file and tell whether it can be used. */
export function loadConfig(path: string): ConfigResult {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (err) {
    return { ok: false, reason: `the configuration ${path} cannot be read: ${messageOf(err)}` }
  }
  return parseConfig(text)
}

/**
 * Read a configuration out of its text.
 *
 * Every field is checked, and the reason of a refusal names the field: a developer who
 * changed the file learns what to fix without reading the code.
 */
export function parseConfig(text: string): ConfigResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return { ok: false, reason: `the configuration is not valid JSON: ${messageOf(err)}` }
  }
  if (!isRecord(raw)) return { ok: false, reason: "the configuration is not an object" }

  const port = raw.port
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: "the port must be a whole number between 1 and 65535" }
  }

  if (!isRecord(raw.upstream)) return { ok: false, reason: "the upstream is missing" }
  const baseUrl = raw.upstream.baseUrl
  if (typeof baseUrl !== "string" || !/^https?:\/\/[^\s]+$/.test(baseUrl)) {
    return { ok: false, reason: "the baseUrl of the upstream must be an http(s) address" }
  }
  const provider = raw.upstream.provider
  if (typeof provider !== "string" || !LOWERCASE_NAME.test(provider)) {
    return { ok: false, reason: "the provider of the upstream must be a lowercase name" }
  }
  const timeoutSeconds = raw.upstream.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
  if (typeof timeoutSeconds !== "number" || timeoutSeconds <= 0) {
    return { ok: false, reason: "the timeout of the upstream must be a positive number of seconds" }
  }

  if (!Array.isArray(raw.allowedModels) || raw.allowedModels.length === 0) {
    return { ok: false, reason: "the allowed models must name at least one model" }
  }
  const allowedModels: string[] = []
  for (const model of raw.allowedModels) {
    if (typeof model !== "string" || model.length === 0) {
      return { ok: false, reason: "every allowed model must be a name" }
    }
    allowedModels.push(model)
  }

  if (!isRecord(raw.subscriptionKeys) || Object.keys(raw.subscriptionKeys).length === 0) {
    return { ok: false, reason: "the subscription keys must name at least one key" }
  }
  const subscriptionKeys: Record<string, string> = {}
  for (const [name, keyPath] of Object.entries(raw.subscriptionKeys)) {
    if (typeof keyPath !== "string" || keyPath.length === 0) {
      return { ok: false, reason: `the subscription key "${name}" names no reference` }
    }
    subscriptionKeys[name] = keyPath
  }
  if (!subscriptionKeys[provider]) {
    return {
      ok: false,
      reason: `the provider "${provider}" has no key in the subscription keys`,
    }
  }

  // The batch rooms are optional: a configuration that names none keeps the service
  // running, and the room of the batch tasks stays unknown with its reason. A missing
  // planning detail must not stop the calls of the tools.
  const batchRooms: Record<string, BatchRoomConfig> = {}
  if (raw.batchRooms !== undefined && !isRecord(raw.batchRooms)) {
    return { ok: false, reason: "the batch rooms must be a list of subscriptions" }
  }
  for (const [name, room] of Object.entries(isRecord(raw.batchRooms) ? raw.batchRooms : {})) {
    if (!isRecord(room)) {
      return { ok: false, reason: `the batch room of the subscription "${name}" is missing` }
    }
    const fiveHourMax = room.fiveHourMax
    if (
      typeof fiveHourMax !== "number" ||
      !Number.isFinite(fiveHourMax) ||
      fiveHourMax <= 0 ||
      fiveHourMax > 1
    ) {
      return {
        ok: false,
        reason: `the 5-hour-max of the subscription "${name}" must be a number greater than 0 and at most 1`,
      }
    }
    const roomName = room.room
    if (typeof roomName !== "string" || !LOWERCASE_NAME.test(roomName)) {
      return {
        ok: false,
        reason: `the room of the subscription "${name}" must be a lowercase name`,
      }
    }
    const rawOrder = room.windowOrder
    let windowOrder: WindowOrder = DEFAULT_WINDOW_ORDER
    if (rawOrder !== undefined) {
      if (typeof rawOrder !== "string" || !(WINDOW_ORDERS as readonly string[]).includes(rawOrder)) {
        return {
          ok: false,
          reason:
            `the windowOrder of the subscription "${name}" is ${JSON.stringify(rawOrder)}; ` +
            `allowed values: "latest-first", "earliest-first", "immediate"`,
        }
      }
      windowOrder = rawOrder as WindowOrder
    }
    batchRooms[name] = { fiveHourMax, room: roomName, windowOrder }
  }

  let fiveHourMax: Record<string, number> | undefined
  if (raw.fiveHourMax !== undefined) {
    const parsedFiveHourMax = validateFiveHourMaxMap(raw.fiveHourMax)
    if (!parsedFiveHourMax.ok) return { ok: false, reason: parsedFiveHourMax.reason }
    if (Object.keys(parsedFiveHourMax.value).length > 0) fiveHourMax = parsedFiveHourMax.value
  }

  let providerLeases: ProviderLeaseBounds | undefined
  if (raw.providerLeases !== undefined) {
    const parsedLeases = validateProviderLeaseBounds(raw.providerLeases)
    if (!parsedLeases.ok) return { ok: false, reason: parsedLeases.reason }
    providerLeases = parsedLeases.value
  }

  let taskEstimation: TaskEstimationConfig | undefined
  if (raw.taskEstimation !== undefined) {
    const parsedEst = validateTaskEstimationConfig(raw.taskEstimation)
    if (!parsedEst.ok) return { ok: false, reason: parsedEst.reason }
    taskEstimation = parsedEst.value
  }

  let bindHost: string | undefined
  if (raw.bindHost !== undefined) {
    if (typeof raw.bindHost !== "string" || raw.bindHost.trim().length === 0) {
      return { ok: false, reason: "bindHost must be a non-empty host address" }
    }
    bindHost = raw.bindHost.trim()
  }

  let fitSafetyFactor = DEFAULT_FIT_SAFETY_FACTOR
  if (raw.fitSafetyFactor !== undefined) {
    if (
      typeof raw.fitSafetyFactor !== "number" ||
      !Number.isFinite(raw.fitSafetyFactor) ||
      raw.fitSafetyFactor < 1
    ) {
      return {
        ok: false,
        reason: `fitSafetyFactor must be a finite number >= 1, got ${JSON.stringify(raw.fitSafetyFactor)}`,
      }
    }
    fitSafetyFactor = raw.fitSafetyFactor
  }

  let batchPriorities: readonly TaskSelector[] | undefined
  if (raw.batchPriorities !== undefined) {
    const parsedPriorities = parseTaskPriorityList(raw.batchPriorities, "batchPriorities", {
      allowEmpty: true,
    })
    if (!parsedPriorities.ok) return { ok: false, reason: parsedPriorities.reason }
    if (parsedPriorities.value.length > 0) batchPriorities = parsedPriorities.value
  }

  let stateDir: string | undefined
  if (raw.stateDir !== undefined) {
    if (typeof raw.stateDir !== "string" || raw.stateDir.trim().length === 0) {
      return { ok: false, reason: "stateDir must be a non-empty directory path" }
    }
    stateDir = raw.stateDir.trim()
  }

  return {
    ok: true,
    config: {
      port,
      ...(bindHost ? { bindHost } : {}),
      upstream: { baseUrl, provider, timeoutSeconds },
      allowedModels,
      subscriptionKeys,
      batchRooms,
      ...(fiveHourMax ? { fiveHourMax } : {}),
      ...(providerLeases ? { providerLeases } : {}),
      ...(taskEstimation ? { taskEstimation } : {}),
      ...(batchPriorities ? { batchPriorities } : {}),
      fitSafetyFactor,
      ...(stateDir ? { stateDir } : {}),
    },
  }
}

/**
 * The configuration that serves the requests, with the watcher that replaces it.
 *
 * The watcher reads the file of the configuration again when it changes. A configuration
 * that is refused does not replace the one that serves: the reason is reported and the
 * previous configuration keeps its answers (SRQ-QTP-007, SRQ-QTP-010).
 *
 * The holder owns the life of the configuration that serves, so it is also the place where
 * the models of that configuration are recorded in the registry of the tools of the machine:
 * quotapus starts with one configuration, and a changed one replaces it (SRQ-QTP-013).
 */
export class ConfigHolder {
  private current: QuotapusConfig
  private watcher?: FSWatcher
  private timer?: ReturnType<typeof setTimeout>

  /** Hold a configuration that is already known to be valid. */
  constructor(
    private readonly path: string,
    initial: QuotapusConfig,
  ) {
    this.current = initial
  }

  /** The configuration that serves the requests now. */
  get config(): QuotapusConfig {
    return this.current
  }

  /**
   * Watch the file of the configuration and report every change.
   *
   * When `validate` is provided (for example resolving the upstream subscription key), it runs
   * BEFORE replacing the active configuration so a failed key lookup leaves the previous valid
   * configuration and advertised models intact (SRQ-QTP-010, SRQ-QTP-013, UC-QTP-002).
   */
  start(
    onReload: (result: ConfigResult & { readonly event?: string }) => void,
    validate?: (
      config: QuotapusConfig,
    ) => { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly event?: string },
  ): void {
    recordServedModels(this.current.allowedModels)
    const directory = dirname(this.path)
    const fileName = basename(this.path)
    if (!existsSync(directory)) return
    this.watcher = watch(directory, (_event, name) => {
      if (name && name.toString() !== fileName) return
      if (this.timer) clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined
        const result = loadConfig(this.path)
        if (!result.ok) {
          onReload(result)
          return
        }
        if (validate) {
          const checked = validate(result.config)
          if (!checked.ok) {
            onReload({
              ok: false,
              reason: checked.reason,
              ...(checked.event ? { event: checked.event } : {}),
            })
            return
          }
        }
        this.current = result.config
        recordServedModels(result.config.allowedModels)
        onReload(result)
      }, RELOAD_DEBOUNCE_MS)
    })
  }

  /** Stop watching the configuration. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.watcher?.close()
    this.watcher = undefined
  }
}

/** Whether a value is an object with fields, and not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The text of an error, without the stack. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
