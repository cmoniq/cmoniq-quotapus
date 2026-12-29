/**
 * Pool and subscription eligibility checks for manual-task subscription advice
 * (SRQ-QTP-024, SRQ-QTP-029).
 */

import { formatResetSuffix } from "./advise-report.js"
import type { AdviceExclusion } from "./advise-types.js"
import type { LimitsSubscription, LimitsWindow } from "./limits.js"

/** Whether an unknown subscription failed because its snapshot or windows are stale/expired. */
export function isStaleSubscription(subscription: LimitsSubscription, nowMs: number): boolean {
  const reason = subscription.reason ?? ""
  if (/is older than|preceded its reset|have expired/i.test(reason)) return true
  return subscription.windows.some((window) => {
    if (window.resetAt === undefined) return false
    const resetMs = Date.parse(window.resetAt)
    return !Number.isNaN(resetMs) && resetMs <= nowMs
  })
}

/** Group a subscription's windows by model pool name preserving order. */
export function groupWindowsByPool(windows: readonly LimitsWindow[]): Map<string, LimitsWindow[]> {
  const grouped = new Map<string, LimitsWindow[]>()
  for (const window of windows) {
    const bucket = grouped.get(window.model)
    if (bucket) bucket.push(window)
    else grouped.set(window.model, [window])
  }
  return grouped
}

/** Return an exclusion reason if any gating window of a pool blocks manual work. */
export function checkPoolEligibility(
  subscription: LimitsSubscription,
  pool: string,
  windows: readonly LimitsWindow[],
  nowMs: number,
): AdviceExclusion | undefined {
  for (const window of windows) {
    if (window.state !== "known") {
      const expiredReset =
        window.resetAt !== undefined &&
        !Number.isNaN(Date.parse(window.resetAt)) &&
        Date.parse(window.resetAt) <= nowMs
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: expiredReset ? "stale" : "unknown",
        reason: `${window.window} window is unknown${window.reason ? ` (${window.reason})` : ""}`,
      }
    }
    if (window.shareLeft === undefined || !Number.isFinite(window.shareLeft)) {
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "unknown",
        reason: `${window.window} window shareLeft is missing`,
      }
    }
    if (window.shareLeft <= 0) {
      return {
        subscription: subscription.id,
        label: subscription.label,
        pool,
        kind: "exhausted",
        reason: `${window.window} window exhausted (0% left${formatResetSuffix(window.resetAt, nowMs)})`,
      }
    }
    if (window.resetAt !== undefined) {
      const resetMs = Date.parse(window.resetAt)
      if (Number.isNaN(resetMs)) {
        return {
          subscription: subscription.id,
          label: subscription.label,
          pool,
          kind: "unknown",
          reason: `${window.window} window has invalid resetAt timestamp`,
        }
      }
      if (resetMs <= nowMs) {
        return {
          subscription: subscription.id,
          label: subscription.label,
          pool,
          kind: "stale",
          reason: `${window.window} window reset passed at ${window.resetAt}; awaiting fresh reading`,
        }
      }
    }
  }
  return undefined
}
