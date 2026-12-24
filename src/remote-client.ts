/**
 * Remote HTTP target resolution and authenticated JSON client for quotapus CLI commands
 * (`limits`, `unreserved`, `sync-activity`) (SRQ-QTP-018, SRQ-QTP-019, SRQ-QTP-020).
 *
 * Precedence for base URL: `QUOTAPUS_REMOTE_URL` env var > `http://127.0.0.1:<port>`.
 * When `QUOTAPUS_API_TOKEN` is set, every request attaches the HTTP authorization header.
 */

import { loadConfig } from "./config.js"
import { defaultQuotapusConfigPath } from "./lifecycle-commands.js"

/** Default HTTP timeout for management/limits CLI requests in milliseconds. */
export const REMOTE_REQUEST_TIMEOUT_MS = 10_000

/** Resolved HTTP target for quotapus CLI calls. */
export type RemoteTargetResult =
  | { readonly ok: true; readonly baseUrl: string; readonly apiToken?: string }
  | { readonly ok: false; readonly reason: string; readonly configPath?: string }

/** Resolve the target base URL and optional bearer token for CLI requests. */
export function resolveRemoteTarget(options: {
  readonly explicitConfigPath?: string
  readonly env?: NodeJS.ProcessEnv
}): RemoteTargetResult {
  const env = options.env ?? process.env
  const apiToken = env.QUOTAPUS_API_TOKEN?.trim() || undefined
  const remoteUrl = env.QUOTAPUS_REMOTE_URL?.trim()

  if (remoteUrl && !options.explicitConfigPath) {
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
