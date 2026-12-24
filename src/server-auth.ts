/**
 * Network bind host resolution and fail-closed token authentication for quotapus
 * (SRQ-QTP-005, SRQ-QTP-018).
 *
 * By default quotapus listens strictly on 127.0.0.1 with no token required. When a
 * non-loopback bind address (such as 0.0.0.0 inside a Docker container) is configured
 * via `QUOTAPUS_HOST` or `config.bindHost`, startup requires a `QUOTAPUS_API_TOKEN` of
 * at least 16 characters and every route except `GET /health` requires a matching
 * HTTP authorization token.
 */

import { timingSafeEqual } from "node:crypto"

/** Default interface when no bindHost or QUOTAPUS_HOST is configured (SRQ-QTP-005). */
export const DEFAULT_BIND_HOST = "127.0.0.1"

/** Minimum bearer token length matching rattorney-stack and reqcoon-records-stack. */
export const MIN_API_TOKEN_LENGTH = 16

/** Loopback interface names exempt from mandatory token authentication. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])

/** Resolved bind address and optional bearer token for `quotapus serve`. */
export type ServerBindResult =
  | { readonly ok: true; readonly host: string; readonly apiToken?: string }
  | { readonly ok: false; readonly reason: string }

/** Return true when `host` resolves strictly to the local loopback interface. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

/**
 * Resolve the server bind address and fail-closed bearer token policy.
 *
 * Never echoes any portion of the token value into error diagnostics.
 */
export function resolveServerBind(
  config: { readonly bindHost?: string },
  env: NodeJS.ProcessEnv = process.env,
): ServerBindResult {
  const envHost = env.QUOTAPUS_HOST?.trim()
  const host = envHost && envHost.length > 0 ? envHost : (config.bindHost ?? DEFAULT_BIND_HOST)
  const rawToken = env.QUOTAPUS_API_TOKEN?.trim() ?? ""

  if (!isLoopbackHost(host)) {
    if (rawToken.length === 0) {
      return {
        ok: false,
        reason:
          `non-loopback bind host "${host}" requires QUOTAPUS_API_TOKEN (at least ` +
          `${MIN_API_TOKEN_LENGTH} characters); refusing to expose an unauthenticated server`,
      }
    }
    if (rawToken.length < MIN_API_TOKEN_LENGTH) {
      return {
        ok: false,
        reason:
          `QUOTAPUS_API_TOKEN is too short (${rawToken.length} characters); ` +
          `non-loopback bind host "${host}" requires at least ${MIN_API_TOKEN_LENGTH} characters`,
      }
    }
  } else if (rawToken.length > 0 && rawToken.length < MIN_API_TOKEN_LENGTH) {
    return {
      ok: false,
      reason:
        `QUOTAPUS_API_TOKEN is too short (${rawToken.length} characters); ` +
        `provide at least ${MIN_API_TOKEN_LENGTH} characters or unset it on loopback`,
    }
  }

  return {
    ok: true,
    host,
    ...(rawToken.length > 0 ? { apiToken: rawToken } : {}),
  }
}

/**
 * Check whether an incoming `Authorization` header satisfies `expectedToken` using
 * constant-time comparison. Returns true unconditionally when `expectedToken` is unset.
 */
export function isAuthorizedBearer(
  authorizationHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): boolean {
  if (expectedToken === undefined) return true
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader
  if (typeof raw !== "string") return false
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  if (!match) return false
  const provided = Buffer.from(match[1]!.trim(), "utf8")
  const expected = Buffer.from(expectedToken, "utf8")
  if (provided.length !== expected.length) return false
  return timingSafeEqual(provided, expected)
}
