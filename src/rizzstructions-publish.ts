/**
 * Best-effort machine-state publication from quotapus to local rizzstructions (SRQ-QTP-025).
 *
 * Mirrors wotter's `publish-mcp-servers.ts` pattern: locates the running local
 * rizzstructions service via `$RIZZSTRUCTIONS_SERVICE_URL` or
 * `$XDG_STATE_HOME/rizzstructions/service.json`, checks PID liveness, and posts
 * `{ program: "quotapus", scope: "machine", namespace: "quota-advice", value: advice }`
 * with a bounded timeout. Strictly fail-open: never throws or disrupts quotapus callers
 * when rizzstructions is absent or stopped.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AdviceAnswer } from "./advise.js"

/** Machine-state namespace under which quotapus publishes quota advice to rizzstructions. */
export const QUOTA_ADVICE_NAMESPACE = "quota-advice"

/** Timeout in milliseconds for best-effort loopback publication to rizzstructions. */
export const RIZZSTRUCTIONS_PUBLISH_TIMEOUT_MS = 1_000

/** Injectable options for publishing quota advice to rizzstructions. */
export interface PublishQuotaAdviceOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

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

/** Resolve the loopback URL of the running local rizzstructions service, or undefined. */
export function rizzstructionsServiceUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = env.RIZZSTRUCTIONS_SERVICE_URL?.trim()
  if (direct) return direct.replace(/\/$/, "")
  const stateDir = rizzstructionsStateDir(env)
  if (!stateDir) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, "service.json"), "utf8")) as {
      url?: unknown
      pid?: unknown
    }
    if (typeof parsed.url !== "string" || !parsed.url) return undefined
    if (typeof parsed.pid === "number" && parsed.pid > 0 && !isProcessAlive(parsed.pid)) {
      return undefined
    }
    return parsed.url.replace(/\/$/, "")
  } catch {
    return undefined
  }
}

/**
 * Publish the latest manual subscription advice to the local rizzstructions service.
 *
 * Returns true when rizzstructions accepted the publication, false when rizzstructions
 * is absent, unreachable, or returned a non-2xx status.
 */
export async function publishQuotaAdviceToRizzstructions(
  advice: AdviceAnswer,
  options: PublishQuotaAdviceOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env
  const url = rizzstructionsServiceUrl(env)
  if (!url) return false

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? RIZZSTRUCTIONS_PUBLISH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${url}/state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        program: "quotapus",
        scope: "machine",
        namespace: QUOTA_ADVICE_NAMESPACE,
        value: advice,
      }),
      signal: controller.signal,
    })
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
