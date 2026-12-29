/**
 * Persistent weekly drain-latch store (`<stateDir>/quota-drain-latches.json`, mode `0600`)
 * for `SRQ-QTP-030`.
 *
 * Once a subscription pool crosses `drainStartAt` (`drainNow = true`), the drain latch
 * holds across subsequent polls and server restarts — even as active drain usage lowers
 * `projectedUnusedAtReset` — until the weekly reset passes or weekly quota reaches zero.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { AdviceCandidate } from "./advise-types.js"
import type { LimitsAnswer } from "./limits.js"

/** Filename storing active weekly drain latches inside `stateDir`. */
export const DRAIN_LATCHES_FILENAME = "quota-drain-latches.json"

/** Maximum resetAt drift treated as the same weekly window (15 minutes). */
const DRAIN_LATCH_RESET_JITTER_MS = 15 * 60 * 1000

/** One persisted active drain latch for a `(subscription, pool, weekResetAt)` window. */
export interface DrainLatchEntry {
  readonly subscription: string
  readonly pool: string
  readonly weekResetAt: string
  readonly drainStartAt: string
  readonly latchedAt: string
}

/** Path to the drain-latch file inside `stateDir`. */
export function drainLatchesPath(stateDir: string): string {
  return join(stateDir, DRAIN_LATCHES_FILENAME)
}

/** Read all unexpired drain latches from `stateDir`. */
export function readActiveDrainLatches(
  stateDir: string,
  now: Date = new Date(),
): DrainLatchEntry[] {
  const path = drainLatchesPath(stateDir)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const nowMs = now.getTime()
  const active: DrainLatchEntry[] = []
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Partial<DrainLatchEntry>
    if (
      typeof rec.subscription !== "string" ||
      typeof rec.pool !== "string" ||
      typeof rec.weekResetAt !== "string" ||
      typeof rec.drainStartAt !== "string"
    ) {
      continue
    }
    const resetMs = Date.parse(rec.weekResetAt)
    if (Number.isNaN(resetMs) || resetMs <= nowMs) continue
    active.push({
      subscription: rec.subscription,
      pool: rec.pool,
      weekResetAt: new Date(resetMs).toISOString(),
      drainStartAt: rec.drainStartAt,
      latchedAt:
        typeof rec.latchedAt === "string" && !Number.isNaN(Date.parse(rec.latchedAt))
          ? rec.latchedAt
          : now.toISOString(),
    })
  }
  return active
}

/** Find an active latch matching `(subscription, pool)` for the same weekly reset window. */
export function findMatchingDrainLatch(
  latches: readonly DrainLatchEntry[] | undefined,
  subscription: string,
  pool: string,
  weekResetMs: number,
): DrainLatchEntry | undefined {
  if (!latches || latches.length === 0) return undefined
  return latches.find((entry) => {
    if (entry.subscription !== subscription || entry.pool !== pool) return false
    const entryResetMs = Date.parse(entry.weekResetAt)
    if (Number.isNaN(entryResetMs)) return false
    return Math.abs(entryResetMs - weekResetMs) <= DRAIN_LATCH_RESET_JITTER_MS
  })
}

/**
 * Synchronize persisted drain latches after computing advice:
 * - Add latches for pools entering `drainNow: true` with positive weekly share.
 * - Drop latches for pools whose weekly reset has passed, moved to a new week, or hit 0% left.
 */
export function syncDrainLatches(
  stateDir: string,
  limits: LimitsAnswer,
  candidates: readonly AdviceCandidate[],
  now: Date = new Date(),
): DrainLatchEntry[] {
  const nowMs = now.getTime()
  const existing = readActiveDrainLatches(stateDir, now)
  const byKey = new Map<string, DrainLatchEntry>()
  for (const entry of existing) {
    byKey.set(latchKey(entry.subscription, entry.pool), entry)
  }

  for (const sub of limits.subscriptions) {
    for (const win of sub.windows) {
      if (win.window !== "week") continue
      const key = latchKey(sub.id, win.model)
      const current = byKey.get(key)
      if (!current) continue
      if (win.state === "known" && win.shareLeft !== undefined && win.shareLeft <= 0) {
        byKey.delete(key)
        continue
      }
      if (win.resetAt !== undefined) {
        const winResetMs = Date.parse(win.resetAt)
        const currentResetMs = Date.parse(current.weekResetAt)
        if (
          !Number.isNaN(winResetMs) &&
          (winResetMs <= nowMs || Math.abs(winResetMs - currentResetMs) > DRAIN_LATCH_RESET_JITTER_MS)
        ) {
          byKey.delete(key)
        }
      }
    }
  }

  for (const candidate of candidates) {
    if (
      candidate.drain?.status !== "known" ||
      !candidate.drain.drainNow ||
      candidate.week?.resetAt === undefined ||
      candidate.week.shareLeft <= 0
    ) {
      continue
    }
    const weekResetMs = Date.parse(candidate.week.resetAt)
    if (Number.isNaN(weekResetMs) || weekResetMs <= nowMs) continue
    const key = latchKey(candidate.subscription, candidate.pool)
    const prior = byKey.get(key)
    if (
      prior &&
      Math.abs(Date.parse(prior.weekResetAt) - weekResetMs) <= DRAIN_LATCH_RESET_JITTER_MS
    ) {
      continue
    }
    byKey.set(key, {
      subscription: candidate.subscription,
      pool: candidate.pool,
      weekResetAt: new Date(weekResetMs).toISOString(),
      drainStartAt: candidate.drain.drainStartAt,
      latchedAt: now.toISOString(),
    })
  }

  const next = [...byKey.values()].sort((a, b) =>
    latchKey(a.subscription, a.pool).localeCompare(latchKey(b.subscription, b.pool)),
  )
  const changed = JSON.stringify(existing) !== JSON.stringify(next)
  if (changed || (next.length === 0 && existsSync(drainLatchesPath(stateDir)) && existing.length > 0)) {
    writeDrainLatchesAtomically(stateDir, next)
  }
  return next
}

function latchKey(subscription: string, pool: string): string {
  return `${subscription}\0${pool}`
}

function writeDrainLatchesAtomically(stateDir: string, entries: readonly DrainLatchEntry[]): void {
  const path = drainLatchesPath(stateDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}
