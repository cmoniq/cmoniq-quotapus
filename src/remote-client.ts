/**
 * Remote HTTP target resolution and authenticated JSON client for quotapus CLI commands
 * (`limits`, `advise`, `unreserved`, `sync-activity`, `sync-quota`) (SRQ-QTP-018, SRQ-QTP-019, SRQ-QTP-020).
 *
 * Precedence for base URL (when `--config` is not passed):
 * `QUOTAPUS_REMOTE_URL` env var (empty string explicitly opts out) >
 * `$XDG_CONFIG_HOME/quotapus/remote.env` (`~/.config/quotapus/remote.env`) >
 * local `http://127.0.0.1:<port>` from `config.json`.
 * When `QUOTAPUS_API_TOKEN` is set (in env or, for a `remote.env` URL, in `remote.env`),
 * every request attaches the HTTP `Authorization: Bearer` header.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { loadConfig } from "./config.js"
import { defaultQuotapusConfigPath } from "./lifecycle-commands.js"

/** Default HTTP timeout for management/limits CLI requests in milliseconds. */
export const REMOTE_REQUEST_TIMEOUT_MS = 10_000

/** Optional environment file holding workstation remote gateway coordinates (`QUOTAPUS_REMOTE_URL`, `QUOTAPUS_API_TOKEN`). */
export const REMOTE_ENV_FILENAME = "remote.env"

/** Parsed entries read from an optional `remote.env` file. */
export interface RemoteEnvConfig {
  readonly path: string
  readonly remoteUrl?: string
  readonly apiToken?: string
}

/** Resolved HTTP target for quotapus CLI calls. */
export type RemoteTargetResult =
  | { readonly ok: true; readonly baseUrl: string; readonly apiToken?: string }
  | { readonly ok: false; readonly reason: string; readonly configPath?: string }

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  const commentIdx = trimmed.search(/[\t ]#/)
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim()
}

function resolveRemoteEnvPathIfConfigured(env: NodeJS.ProcessEnv): string | undefined {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfig) return join(xdgConfig, "quotapus", REMOTE_ENV_FILENAME)
  const home = env.HOME?.trim()
  if (home) return join(home, ".config", "quotapus", REMOTE_ENV_FILENAME)
  return undefined
}

/**
 * Read optional `QUOTAPUS_REMOTE_URL` and `QUOTAPUS_API_TOKEN` entries from
 * `$XDG_CONFIG_HOME/quotapus/remote.env` (or `$HOME/.config/quotapus/remote.env`).
 *
 * Returns `undefined` when neither `XDG_CONFIG_HOME` nor `HOME` is set in `env`, when the file
 * does not exist, or when it cannot be read.
 */
export function readRemoteEnvConfig(env: NodeJS.ProcessEnv = process.env): RemoteEnvConfig | undefined {
  const filePath = resolveRemoteEnvPathIfConfigured(env)
  if (!filePath || !existsSync(filePath)) return undefined
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/)
    let remoteUrl: string | undefined
    let apiToken: string | undefined
    for (const line of lines) {
      const match = /^\s*(?:export\s+)?(QUOTAPUS_REMOTE_URL|QUOTAPUS_API_TOKEN)\s*=\s*(.*)$/.exec(line)
      if (!match?.[1]) continue
      const value = unquoteEnvValue(match[2] ?? "")
      if (match[1] === "QUOTAPUS_REMOTE_URL") {
        remoteUrl = value.length > 0 ? value : undefined
      } else {
        apiToken = value.length > 0 ? value : undefined
      }
    }
    return {
      path: filePath,
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(apiToken ? { apiToken } : {}),
    }
  } catch {
    return undefined
  }
}

/** Resolve the target base URL and optional bearer token for CLI requests. */
export function resolveRemoteTarget(options: {
  readonly explicitConfigPath?: string
  readonly env?: NodeJS.ProcessEnv
}): RemoteTargetResult {
  const env = options.env ?? process.env
  const apiToken = env.QUOTAPUS_API_TOKEN?.trim() || undefined
  const hasEnvRemoteUrl =
    Object.prototype.hasOwnProperty.call(env, "QUOTAPUS_REMOTE_URL") &&
    env.QUOTAPUS_REMOTE_URL !== undefined
  const remoteUrl = env.QUOTAPUS_REMOTE_URL?.trim()

  if (!options.explicitConfigPath) {
    if (hasEnvRemoteUrl) {
      if (remoteUrl) {
        if (!/^https?:\/\/[^\s]+$/.test(remoteUrl)) {
          return {
            ok: false,
            reason: `QUOTAPUS_REMOTE_URL must be an http(s) URL, got ${JSON.stringify(remoteUrl)}`,
          }
        }
        return {
          ok: true,
          baseUrl: remoteUrl.replace(/\/+$/, ""),
          ...(apiToken ? { apiToken } : {}),
        }
      }
      // Explicit empty QUOTAPUS_REMOTE_URL="" opts out of remote.env and uses local config.
    } else {
      const fromFile = readRemoteEnvConfig(env)
      if (fromFile?.remoteUrl) {
        if (!/^https?:\/\/[^\s]+$/.test(fromFile.remoteUrl)) {
          return {
            ok: false,
            reason: `QUOTAPUS_REMOTE_URL in ${fromFile.path} must be an http(s) URL, got ${JSON.stringify(fromFile.remoteUrl)}`,
          }
        }
        const effectiveToken = apiToken ?? fromFile.apiToken
        return {
          ok: true,
          baseUrl: fromFile.remoteUrl.replace(/\/+$/, ""),
          ...(effectiveToken ? { apiToken: effectiveToken } : {}),
        }
      }
    }
  }

  const configPath = options.explicitConfigPath ?? defaultQuotapusConfigPath(env)
  const loaded = loadConfig(configPath)
  if (!loaded.ok) {
    return { ok: false, reason: loaded.reason, configPath }
  }
  return {
    ok: true,
    baseUrl: `http://127.0.0.1:${loaded.config.port}`,
    ...(apiToken ? { apiToken } : {}),
  }
}

/** Build HTTP request headers including optional bearer auth. */
export function buildQuotapusHeaders(
  apiToken: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    accept: "application/json",
    ...extra,
    ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}),
  }
}

/** Response envelope from a remote quotapus JSON call. */
export type RemoteJsonReply =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | { readonly ok: false; readonly status?: number; readonly reason: string; readonly body?: unknown }

/** Perform a typed JSON HTTP call against a running quotapus server. */
export async function requestQuotapusJson(options: {
  readonly baseUrl: string
  readonly path: string
  readonly method: "GET" | "POST" | "PUT" | "DELETE"
  readonly apiToken?: string
  readonly body?: unknown
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}): Promise<RemoteJsonReply> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}${options.path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REMOTE_REQUEST_TIMEOUT_MS)
  try {
    const headers = buildQuotapusHeaders(
      options.apiToken,
      options.body !== undefined ? { "content-type": "application/json" } : {},
    )
    // connection: outside — the service of quotapus itself
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: options.method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    let parsed: unknown
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as unknown
      } catch {
        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            reason: `the server answered with status ${response.status}`,
          }
        }
        return { ok: false, status: response.status, reason: "the server answered with invalid JSON" }
      }
    }
    if (!response.ok) {
      const serverMsg = extractErrorMessage(parsed)
      return {
        ok: false,
        status: response.status,
        reason: serverMsg ?? `the server answered with status ${response.status}`,
        ...(parsed !== undefined ? { body: parsed } : {}),
      }
    }
    return { ok: true, status: response.status, body: parsed }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, reason }
  } finally {
    clearTimeout(timer)
  }
}

/** Extract a human-readable error message from a quotapus JSON error payload. */
function extractErrorMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined
  const error = (body as { error?: unknown }).error
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string" && message.trim().length > 0) return message.trim()
  }
  const message = (body as { message?: unknown }).message
  return typeof message === "string" && message.trim().length > 0 ? message.trim() : undefined
}
