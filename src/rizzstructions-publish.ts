/**
 * Best-effort machine-state and generic contribution publication from quotapus to
 * local rizzstructions (SRQ-QTP-025, SRQ-RIZ-109, SRQ-RIZ-111).
 *
 * Locates the running local rizzstructions service via `$RIZZSTRUCTIONS_SERVICE_URL` or
 * `$XDG_STATE_HOME/rizzstructions/service.json`, checks PID liveness, feature-detects
 * `contributionContract`, and publishes Quotapus's owner-defined `quotapus/quota-advice`
 * contribution envelope (backed by bundled `rizzplay/quotapus.json`) to contract-v1 services.
 * Falls back to the legacy `quota-advice` machine-state namespace only when talking to older
 * services that do not advertise `contributionContract: 1`. Strictly fail-open: never throws
 * or disrupts quotapus callers when rizzstructions is absent or stopped.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { connectTo } from "@cmoniq/cmoniq-logging"
import type { AdviceAnswer } from "./advise.js"
import {
  QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION,
  QUOTA_ADVICE_CONTRIBUTION_REF,
  buildQuotaAdviceContributionRequest,
  evaluateMachineQuotaAdvice,
  type MachineQuotaAdviceDecision,
  type QuotaAdviceContributionContentRef,
} from "./quota-advice-contribution.js"
import { isQuotaAdviceOwnerDisabled } from "./quota-advice-policy.js"

/** Machine-state namespace under which quotapus publishes legacy quota advice to rizzstructions. */
export const QUOTA_ADVICE_NAMESPACE = "quota-advice"

/** Timeout in milliseconds for best-effort loopback publication to rizzstructions. */
export const RIZZSTRUCTIONS_PUBLISH_TIMEOUT_MS = 1_000

/** State filename persisting monotonic contribution revisions under `stateDir` (mode 0600). */
export const QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME = "quota-advice-contribution-state.json"

/** Maximum parent hops when locating the bundled `rizzplay/quotapus.json` from `src/` or `dist/src/`. */
const MAX_PACKAGE_SEARCH_DEPTH = 6

/** Pattern extracting the server's current revision from a `stale-revision` hint. */
const SERVER_REVISION_HINT_PATTERN = /\bis\s+(\d+)\b/

/** Resolved connection and capability metadata for the local rizzstructions service. */
export interface RizzstructionsServiceInfo {
  readonly url: string
  readonly contributionContract?: number
}

/** Persisted or in-memory revision tracker preserving once-per-target tip cadence. */
export interface QuotaAdviceContributionRevisionState {
  readonly revision: number
  readonly action: "publish" | "withdraw"
  readonly targetKey?: string
}

/** Injectable options for publishing quota advice to rizzstructions. */
export interface PublishQuotaAdviceOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly nowMs?: number
  readonly stateDir?: string
  readonly contributionContract?: number
  readonly revision?: number
  readonly contentRef?: QuotaAdviceContributionContentRef
}

const inMemoryRevisionByUrl = new Map<string, QuotaAdviceContributionRevisionState>()
let cachedBundledContentRef: QuotaAdviceContributionContentRef | null | undefined

function rizzstructionsStateDir(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.RIZZSTRUCTIONS_STATE_DIR?.trim()
  if (explicit) return explicit
  const xdg = env.XDG_STATE_HOME?.trim()
  if (xdg) return join(xdg, "rizzstructions")
  const home = env.HOME?.trim()
  if (home) return join(home, ".local", "state", "rizzstructions")
  return undefined
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readServiceFileInfo(env: NodeJS.ProcessEnv): RizzstructionsServiceInfo | undefined {
  const stateDir = rizzstructionsStateDir(env)
  if (!stateDir) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, "service.json"), "utf8")) as {
      url?: unknown
      pid?: unknown
      contributionContract?: unknown
    }
    if (typeof parsed.url !== "string" || !parsed.url) return undefined
    if (typeof parsed.pid === "number" && parsed.pid > 0 && !isProcessAlive(parsed.pid)) {
      return undefined
    }
    const contributionContract =
      typeof parsed.contributionContract === "number" &&
      Number.isInteger(parsed.contributionContract) &&
      parsed.contributionContract >= 1
        ? parsed.contributionContract
        : undefined
    return {
      url: parsed.url.replace(/\/$/, ""),
      ...(contributionContract !== undefined ? { contributionContract } : {}),
    }
  } catch {
    return undefined
  }
}

/** Resolve the loopback URL and advertised contribution contract of local rizzstructions. */
export function rizzstructionsServiceInfo(
  env: NodeJS.ProcessEnv = process.env,
): RizzstructionsServiceInfo | undefined {
  const direct = env.RIZZSTRUCTIONS_SERVICE_URL?.trim()
  if (direct) {
    const normalized = direct.replace(/\/$/, "")
    const fromFile = readServiceFileInfo(env)
    if (fromFile && fromFile.url === normalized && fromFile.contributionContract !== undefined) {
      return { url: normalized, contributionContract: fromFile.contributionContract }
    }
    return { url: normalized }
  }
  return readServiceFileInfo(env)
}

/** Resolve the loopback URL of the running local rizzstructions service, or undefined. */
export function rizzstructionsServiceUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return rizzstructionsServiceInfo(env)?.url
}

/** Locate and read the compiled `quotapus/quota-advice` content ref/digest from bundled `rizzplay/quotapus.json`. */
export function readBundledQuotaAdviceContributionRef(
  start?: string,
): QuotaAdviceContributionContentRef | undefined {
  if (start === undefined && cachedBundledContentRef !== undefined) {
    return cachedBundledContentRef ?? undefined
  }
  const initialDir = start ?? dirname(fileURLToPath(import.meta.url))
  let folder = initialDir
  let resolved: QuotaAdviceContributionContentRef | undefined
  for (let depth = 0; depth < MAX_PACKAGE_SEARCH_DEPTH; depth += 1) {
    const candidate = join(folder, "rizzplay", "quotapus.json")
    if (existsSync(candidate)) {
      resolved = parseBundledContributionRef(candidate)
      break
    }
    const parent = dirname(folder)
    if (parent === folder) break
    folder = parent
  }
  if (start === undefined) {
    cachedBundledContentRef = resolved ?? null
  }
  return resolved
}

function parseBundledContributionRef(
  rizzplayFile: string,
): QuotaAdviceContributionContentRef | undefined {
  try {
    const parsed = JSON.parse(readFileSync(rizzplayFile, "utf8")) as {
      contributions?: ReadonlyArray<{ ref?: unknown; digest?: unknown }>
    }
    const entry = parsed.contributions?.find((item) => item?.ref === QUOTA_ADVICE_CONTRIBUTION_REF)
    if (
      entry &&
      typeof entry.ref === "string" &&
      typeof entry.digest === "string" &&
      entry.digest.startsWith("sha256:")
    ) {
      return { ref: entry.ref, digest: entry.digest }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Compute the next monotonic revision preserving once-per-target tip cadence. */
export function resolveNextContributionRevision(
  previous: QuotaAdviceContributionRevisionState | undefined,
  decision: MachineQuotaAdviceDecision,
): number {
  if (previous === undefined) return 1
  if (previous.action !== decision.action) return previous.revision + 1
  if (decision.action === "withdraw") return previous.revision
  if (previous.targetKey === decision.targetKey) return previous.revision
  return previous.revision + 1
}

function readRevisionState(
  url: string,
  stateDir: string | undefined,
): QuotaAdviceContributionRevisionState | undefined {
  if (stateDir !== undefined) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(stateDir, QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME), "utf8"),
      ) as Partial<QuotaAdviceContributionRevisionState>
      if (
        typeof parsed.revision === "number" &&
        Number.isInteger(parsed.revision) &&
        parsed.revision >= 1 &&
        (parsed.action === "publish" || parsed.action === "withdraw")
      ) {
        return {
          revision: parsed.revision,
          action: parsed.action,
          ...(typeof parsed.targetKey === "string" ? { targetKey: parsed.targetKey } : {}),
        }
      }
    } catch {
      // Missing or unreadable state file falls back to in-memory state.
    }
  }
  return inMemoryRevisionByUrl.get(url)
}

function writeRevisionState(
  url: string,
  stateDir: string | undefined,
  state: QuotaAdviceContributionRevisionState,
): void {
  inMemoryRevisionByUrl.set(url, state)
  if (stateDir === undefined) return
  try {
    mkdirSync(stateDir, { recursive: true })
    const target = join(stateDir, QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME)
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, target)
  } catch {
    // Best-effort persistence: never disrupt callers when stateDir is read-only.
  }
}

async function postStatePayload(
  url: string,
  payload: unknown,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly status?: number; readonly body?: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    connectTo("rizzstructions", "http")
    const response = await fetchImpl(`${url}/state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    let body: unknown
    if (!response.ok) {
      try {
        body = (await response.json()) as unknown
      } catch {
        body = undefined
      }
    }
    return { ok: response.ok, status: response.status, body }
  } catch {
    return { ok: false }
  } finally {
    clearTimeout(timer)
  }
}

function parseStaleRevisionCurrent(body: unknown): number | undefined {
  if (!body || typeof body !== "object") return undefined
  const error = (body as { error?: { reason?: unknown; hint?: unknown } }).error
  if (!error || error.reason !== "stale-revision" || typeof error.hint !== "string") {
    return undefined
  }
  const match = SERVER_REVISION_HINT_PATTERN.exec(error.hint)
  if (!match) return undefined
  const parsed = Number.parseInt(match[1]!, 10)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined
}

/**
 * Publish the latest manual subscription advice to the local rizzstructions service.
 *
 * When local rizzstructions advertises `contributionContract: 1`, Quotapus evaluates its
 * own quota-advice policy and publishes only the active or withdrawn `quotapus/quota-advice`
 * generic contribution envelope. When talking to older services without `contributionContract`,
 * Quotapus falls back to the legacy `quota-advice` machine-state namespace (unless the owner
 * is disabled). Returns true when publication was accepted, false when rizzstructions is
 * absent, unreachable, or returned a non-2xx status.
 */
export async function publishQuotaAdviceToRizzstructions(
  advice: AdviceAnswer,
  options: PublishQuotaAdviceOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env
  const service = rizzstructionsServiceInfo(env)
  if (!service) return false

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? RIZZSTRUCTIONS_PUBLISH_TIMEOUT_MS
  const nowMs = options.nowMs ?? Date.now()
  const advertisedContract = options.contributionContract ?? service.contributionContract
  const supportsContribution = advertisedContract === QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION

  if (supportsContribution) {
    const decision = evaluateMachineQuotaAdvice(advice, { nowMs, env })
    const contentRef = options.contentRef ?? readBundledQuotaAdviceContributionRef()
    if (decision.action !== "withdraw" && contentRef === undefined) return false
    const previous = readRevisionState(service.url, options.stateDir)
    const initialRevision =
      options.revision ?? resolveNextContributionRevision(previous, decision)
    const effectiveContent = contentRef ?? { ref: QUOTA_ADVICE_CONTRIBUTION_REF, digest: "" }
    const requestBody = buildQuotaAdviceContributionRequest(decision, {
      content: effectiveContent,
      revision: initialRevision,
    })
    let outcome = await postStatePayload(service.url, requestBody, fetchImpl, timeoutMs)
    let acceptedRevision = initialRevision
    if (!outcome.ok && outcome.status === 400 && options.revision === undefined) {
      const serverRevision = parseStaleRevisionCurrent(outcome.body)
      if (serverRevision !== undefined) {
        acceptedRevision = serverRevision + 1
        const retryBody = buildQuotaAdviceContributionRequest(decision, {
          content: effectiveContent,
          revision: acceptedRevision,
        })
        outcome = await postStatePayload(service.url, retryBody, fetchImpl, timeoutMs)
      }
    }
    if (outcome.ok) {
      writeRevisionState(service.url, options.stateDir, {
        revision: acceptedRevision,
        action: decision.action,
        ...(decision.action === "publish" ? { targetKey: decision.targetKey } : {}),
      })
    }
    return outcome.ok
  }

  if (isQuotaAdviceOwnerDisabled(env)) {
    return false
  }

  const legacyOutcome = await postStatePayload(
    service.url,
    {
      program: "quotapus",
      scope: "machine",
      namespace: QUOTA_ADVICE_NAMESPACE,
      value: advice,
    },
    fetchImpl,
    timeoutMs,
  )
  return legacyOutcome.ok
}
