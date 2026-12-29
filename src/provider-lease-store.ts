/**
 * Persistent exclusive per-subscription provider run lease store (SRQ-QTP-033).
 *
 * Grants at most one unexpired lease per subscription atomically, persists active leases
 * under `<stateDir>/provider-leases.json` (mode `0600`) across server restarts, hashes the
 * opaque `leaseToken` with SHA-256 on disk so inspection of the state file cannot forge a
 * release/renew, and enforces constant-time token comparison and TTL bounds.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isValidSubscriptionId } from "./quota-store.js"

/** Filename storing active provider run leases inside `stateDir`. */
export const PROVIDER_LEASES_FILENAME = "provider-leases.json"

/** Default minimum allowed lease duration in seconds (SRQ-QTP-033). */
export const DEFAULT_MIN_LEASE_TTL_SECONDS = 1

/** Default maximum allowed lease duration in seconds (SRQ-QTP-033). */
export const DEFAULT_MAX_LEASE_TTL_SECONDS = 3600

/** Maximum length of a `holder` label on a provider run lease. */
const MAX_HOLDER_LENGTH = 128

/** Allowed configuration keys inside `config.providerLeases`. */
const ALLOWED_LEASE_BOUNDS_KEYS = new Set(["minTtlSeconds", "maxTtlSeconds"])

/** Configurable inclusive TTL bounds in seconds for provider run leases. */
export interface ProviderLeaseBounds {
  readonly minTtlSeconds: number
  readonly maxTtlSeconds: number
}

/** Public view of an active provider run lease (never exposes `leaseToken`). */
export interface PublicProviderLease {
  readonly subscription: string
  readonly holder: string
  readonly acquiredAt: string
  readonly renewedAt: string
  readonly expiresAt: string
}

/** Lease returned only to the caller that acquired or renewed it with the matching token. */
export interface GrantedProviderLease extends PublicProviderLease {
  readonly leaseToken: string
}

/** Persisted representation stored on disk (holds SHA-256 hash, never plaintext token). */
interface StoredProviderLease extends PublicProviderLease {
  readonly leaseTokenHash: string
}

export type AcquireProviderLeaseResult =
  | { readonly ok: true; readonly lease: GrantedProviderLease }
  | { readonly ok: false; readonly kind: "invalid_request"; readonly reason: string }
  | {
      readonly ok: false
      readonly kind: "conflict"
      readonly reason: string
      readonly holder: string
      readonly expiresAt: string
    }

export type RenewProviderLeaseResult =
  | { readonly ok: true; readonly lease: GrantedProviderLease }
  | { readonly ok: false; readonly kind: "invalid_request"; readonly reason: string }
  | { readonly ok: false; readonly kind: "not_found"; readonly reason: string }
  | { readonly ok: false; readonly kind: "token_mismatch"; readonly reason: string }

export type ReleaseProviderLeaseResult =
  | { readonly ok: true; readonly subscription: string; readonly holder: string }
  | { readonly ok: false; readonly kind: "invalid_request"; readonly reason: string }
  | { readonly ok: false; readonly kind: "not_found"; readonly reason: string }
  | { readonly ok: false; readonly kind: "token_mismatch"; readonly reason: string }

/** Path to the provider leases file inside `stateDir`. */
export function providerLeasesPath(stateDir: string): string {
  return join(stateDir, PROVIDER_LEASES_FILENAME)
}

/** Validate optional `providerLeases` bounds block in `config.json` fail-closed at startup. */
export function validateProviderLeaseBounds(
  raw: unknown,
): { readonly ok: true; readonly value: ProviderLeaseBounds } | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "providerLeases must be an object with optional minTtlSeconds and maxTtlSeconds" }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_LEASE_BOUNDS_KEYS.has(key)) {
      return {
        ok: false,
        reason: `unknown providerLeases key ${JSON.stringify(key)}; allowed: minTtlSeconds, maxTtlSeconds`,
      }
    }
  }
  const minRaw = obj.minTtlSeconds ?? DEFAULT_MIN_LEASE_TTL_SECONDS
  if (typeof minRaw !== "number" || !Number.isFinite(minRaw) || minRaw < 1) {
    return { ok: false, reason: `providerLeases.minTtlSeconds must be a finite number >= 1, got ${String(minRaw)}` }
  }
  const maxRaw = obj.maxTtlSeconds ?? DEFAULT_MAX_LEASE_TTL_SECONDS
  if (typeof maxRaw !== "number" || !Number.isFinite(maxRaw) || maxRaw < minRaw) {
    return {
      ok: false,
      reason: `providerLeases.maxTtlSeconds must be a finite number >= minTtlSeconds (${minRaw}), got ${String(maxRaw)}`,
    }
  }
  return { ok: true, value: { minTtlSeconds: minRaw, maxTtlSeconds: maxRaw } }
}

/** List all unexpired provider run leases (without exposing lease tokens). */
export function readActiveProviderLeases(
  stateDir: string,
  now: Date = new Date(),
): PublicProviderLease[] {
  return loadActiveStoredLeases(stateDir, now.getTime()).map(toPublicLease)
}

/** Read the active unexpired lease for one subscription, if any (without exposing lease token). */
export function readActiveProviderLease(
  stateDir: string,
  subscription: string,
  now: Date = new Date(),
): PublicProviderLease | undefined {
  const found = loadActiveStoredLeases(stateDir, now.getTime()).find(
    (entry) => entry.subscription === subscription,
  )
  return found ? toPublicLease(found) : undefined
}

/** Atomically acquire an exclusive lease for one subscription (SRQ-QTP-033). */
export function acquireProviderLease(
  stateDir: string,
  input: { readonly subscription: string; readonly holder: unknown; readonly ttlSeconds: unknown },
  options: { readonly now?: Date; readonly bounds?: Partial<ProviderLeaseBounds> } = {},
): AcquireProviderLeaseResult {
  if (!isValidSubscriptionId(input.subscription)) {
    return {
      ok: false,
      kind: "invalid_request",
      reason: `invalid subscription id: ${JSON.stringify(input.subscription)}`,
    }
  }
  const holder = validateHolder(input.holder)
  if (!holder.ok) return holder
  const bounds = resolveBounds(options.bounds)
  const ttl = validateTtlSeconds(input.ttlSeconds, bounds)
  if (!ttl.ok) return ttl

  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const active = loadActiveStoredLeases(stateDir, nowMs)
  const existing = active.find((entry) => entry.subscription === input.subscription)
  if (existing) {
    return {
      ok: false,
      kind: "conflict",
      holder: existing.holder,
      expiresAt: existing.expiresAt,
      reason: `subscription "${input.subscription}" already has an active lease held by "${existing.holder}" until ${existing.expiresAt}`,
    }
  }

  const leaseToken = randomBytes(24).toString("hex")
  const nowIso = now.toISOString()
  const expiresAt = new Date(nowMs + Math.round(ttl.value * 1000)).toISOString()
  const stored: StoredProviderLease = {
    subscription: input.subscription,
    holder: holder.value,
    acquiredAt: nowIso,
    renewedAt: nowIso,
    expiresAt,
    leaseTokenHash: hashLeaseToken(leaseToken),
  }
  writeLeasesAtomically(stateDir, [...active, stored])
  return {
    ok: true,
    lease: { ...toPublicLease(stored), leaseToken },
  }
}

/** Renew an active lease only when the presented `leaseToken` matches (SRQ-QTP-033). */
export function renewProviderLease(
  stateDir: string,
  input: { readonly subscription: string; readonly leaseToken: unknown; readonly ttlSeconds: unknown },
  options: { readonly now?: Date; readonly bounds?: Partial<ProviderLeaseBounds> } = {},
): RenewProviderLeaseResult {
  if (!isValidSubscriptionId(input.subscription)) {
    return {
      ok: false,
      kind: "invalid_request",
      reason: `invalid subscription id: ${JSON.stringify(input.subscription)}`,
    }
  }
  if (typeof input.leaseToken !== "string" || input.leaseToken.trim().length === 0) {
    return { ok: false, kind: "invalid_request", reason: "leaseToken must be a non-empty string" }
  }
  const bounds = resolveBounds(options.bounds)
  const ttl = validateTtlSeconds(input.ttlSeconds, bounds)
  if (!ttl.ok) return ttl

  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const active = loadActiveStoredLeases(stateDir, nowMs)
  const index = active.findIndex((entry) => entry.subscription === input.subscription)
  if (index === -1) {
    return {
      ok: false,
      kind: "not_found",
      reason: `no active lease found for subscription "${input.subscription}" (missing or expired)`,
    }
  }
  const current = active[index]!
  if (!matchesTokenHash(input.leaseToken, current.leaseTokenHash)) {
    return {
      ok: false,
      kind: "token_mismatch",
      reason: `leaseToken does not match the active lease for subscription "${input.subscription}"`,
    }
  }

  const updated: StoredProviderLease = {
    ...current,
    renewedAt: now.toISOString(),
    expiresAt: new Date(nowMs + Math.round(ttl.value * 1000)).toISOString(),
  }
  const next = active.map((entry, idx) => (idx === index ? updated : entry))
  writeLeasesAtomically(stateDir, next)
  return {
    ok: true,
    lease: { ...toPublicLease(updated), leaseToken: input.leaseToken },
  }
}

/** Release an active lease only when the presented `leaseToken` matches (SRQ-QTP-033). */
export function releaseProviderLease(
  stateDir: string,
  input: { readonly subscription: string; readonly leaseToken: unknown },
  options: { readonly now?: Date } = {},
): ReleaseProviderLeaseResult {
  if (!isValidSubscriptionId(input.subscription)) {
    return {
      ok: false,
      kind: "invalid_request",
      reason: `invalid subscription id: ${JSON.stringify(input.subscription)}`,
    }
  }
  if (typeof input.leaseToken !== "string" || input.leaseToken.trim().length === 0) {
    return { ok: false, kind: "invalid_request", reason: "leaseToken must be a non-empty string" }
  }

  const nowMs = (options.now ?? new Date()).getTime()
  const active = loadActiveStoredLeases(stateDir, nowMs)
  const existing = active.find((entry) => entry.subscription === input.subscription)
  if (!existing) {
    return {
      ok: false,
      kind: "not_found",
      reason: `no active lease found for subscription "${input.subscription}" (missing or expired)`,
    }
  }
  if (!matchesTokenHash(input.leaseToken, existing.leaseTokenHash)) {
    return {
      ok: false,
      kind: "token_mismatch",
      reason: `leaseToken does not match the active lease for subscription "${input.subscription}"`,
    }
  }

  const remaining = active.filter((entry) => entry.subscription !== input.subscription)
  writeLeasesAtomically(stateDir, remaining)
  return { ok: true, subscription: existing.subscription, holder: existing.holder }
}

function resolveBounds(overrides?: Partial<ProviderLeaseBounds>): ProviderLeaseBounds {
  return {
    minTtlSeconds: overrides?.minTtlSeconds ?? DEFAULT_MIN_LEASE_TTL_SECONDS,
    maxTtlSeconds: overrides?.maxTtlSeconds ?? DEFAULT_MAX_LEASE_TTL_SECONDS,
  }
}

function validateHolder(
  raw: unknown,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly kind: "invalid_request"; readonly reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, kind: "invalid_request", reason: "holder must be a non-empty string" }
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_HOLDER_LENGTH || /[\r\n\0]/.test(trimmed)) {
    return {
      ok: false,
      kind: "invalid_request",
      reason: `holder must be a single-line non-empty string up to ${MAX_HOLDER_LENGTH} characters`,
    }
  }
  return { ok: true, value: trimmed }
}

function validateTtlSeconds(
  raw: unknown,
  bounds: ProviderLeaseBounds,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly kind: "invalid_request"; readonly reason: string } {
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < bounds.minTtlSeconds ||
    raw > bounds.maxTtlSeconds
  ) {
    return {
      ok: false,
      kind: "invalid_request",
      reason: `ttlSeconds must be a finite number between ${bounds.minTtlSeconds} and ${bounds.maxTtlSeconds}, got ${String(raw)}`,
    }
  }
  return { ok: true, value: raw }
}

function hashLeaseToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function matchesTokenHash(presentedToken: string, storedHexHash: string): boolean {
  const presentedBuf = Buffer.from(hashLeaseToken(presentedToken), "hex")
  const storedBuf = Buffer.from(storedHexHash, "hex")
  if (presentedBuf.length !== storedBuf.length) return false
  return timingSafeEqual(presentedBuf, storedBuf)
}

function toPublicLease(stored: StoredProviderLease): PublicProviderLease {
  return {
    subscription: stored.subscription,
    holder: stored.holder,
    acquiredAt: stored.acquiredAt,
    renewedAt: stored.renewedAt,
    expiresAt: stored.expiresAt,
  }
}

function loadActiveStoredLeases(stateDir: string, nowMs: number): StoredProviderLease[] {
  const path = providerLeasesPath(stateDir)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const active: StoredProviderLease[] = []
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Partial<StoredProviderLease>
    if (
      typeof rec.subscription !== "string" ||
      typeof rec.holder !== "string" ||
      typeof rec.expiresAt !== "string" ||
      typeof rec.leaseTokenHash !== "string"
    ) {
      continue
    }
    const expiresMs = Date.parse(rec.expiresAt)
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) continue
    active.push({
      subscription: rec.subscription,
      holder: rec.holder,
      acquiredAt: typeof rec.acquiredAt === "string" ? rec.acquiredAt : rec.expiresAt,
      renewedAt: typeof rec.renewedAt === "string" ? rec.renewedAt : rec.expiresAt,
      expiresAt: new Date(expiresMs).toISOString(),
      leaseTokenHash: rec.leaseTokenHash,
    })
  }
  return active
}

function writeLeasesAtomically(stateDir: string, entries: readonly StoredProviderLease[]): void {
  const path = providerLeasesPath(stateDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}
