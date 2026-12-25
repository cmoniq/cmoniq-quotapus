/**
 * Human-readable rendering for burn-rate and projected-waste quota history summaries
 * and compact pace clauses inside `quotapus advise` (SRQ-QTP-027).
 */

import { formatDurationUntil } from "./advise-report.js"
import type { AdviceBurnSummary } from "./advise-types.js"
import type { QuotaHistorySummary, QuotaPoolAnalytics } from "./quota-analytics.js"

/** Format a compact pace clause appended to `AdviceCandidate.reason` when burn rate is known. */
export function formatBurnAdviceClause(burn: AdviceBurnSummary | undefined): string | undefined {
  if (!burn || burn.state !== "known" || burn.burnRatePerHour === undefined) return undefined
  const rate = `${(burn.burnRatePerHour * 100).toFixed(2)}%/h`
  if (burn.projectedDepletionHours !== undefined) {
    return `pace: ${rate}, depletes in ~${formatDurationUntil(burn.projectedDepletionHours)}`
  }
  if (burn.projectedUnusedAtReset !== undefined && burn.projectedUnusedAtReset >= 0.01) {
    return `pace: ${rate}, ~${Math.round(burn.projectedUnusedAtReset * 100)}% projected unused`
  }
  return `pace: ${rate} (on pace)`
}

/** Render the `quotapus limits --history --summary` report from a `/v1/limits/history?summary=1` answer. */
export function renderLimitsHistorySummary(answer: unknown): string {
  const payload = answer as { readonly summary?: QuotaHistorySummary } | undefined
  const summary = payload?.summary
  if (!summary || summary.pools.length === 0) {
    return "No recorded quota history entries to summarize."
  }

  const lines: string[] = [
    "Quota burn-rate & projected-waste summary:",
    `generated at ${summary.generatedAt} (${summary.totalEntries} history entries)`,
  ]

  const bySub = new Map<string, QuotaPoolAnalytics[]>()
  for (const pool of summary.pools) {
    const list = bySub.get(pool.subscription)
    if (list) list.push(pool)
    else bySub.set(pool.subscription, [pool])
  }

  for (const [subId, pools] of bySub) {
    const first = pools[0]!
    lines.push("")
    lines.push(`${first.label} (${subId}) [via ${first.source}]:`)
    for (const pool of pools) {
      lines.push(`  ${formatPoolSummaryLine(pool)}`)
    }
  }

  return lines.join("\n")
}

function formatPoolSummaryLine(pool: QuotaPoolAnalytics): string {
  const leftPct = `${Math.round(pool.currentShareLeft * 100)}% left`
  const resetInfo =
    pool.hoursUntilReset !== undefined && pool.hoursUntilReset > 0
      ? `resets in ${formatDurationUntil(pool.hoursUntilReset)}`
      : pool.paceStatus === "idle"
        ? "window idle"
        : pool.paceStatus === "expired"
          ? "reset passed"
          : ""
  const header = `${pool.model} ${pool.window}: ${leftPct}${resetInfo ? `, ${resetInfo}` : ""}`

  if (pool.state !== "known" || pool.burnRatePerHour === undefined) {
    return `${header} — ${pool.reason}`
  }

  const burnRate = `${(pool.burnRatePerHour * 100).toFixed(2)}%/h`
  const reqRate =
    pool.requiredRatePerHour !== undefined ? `${(pool.requiredRatePerHour * 100).toFixed(2)}%/h` : "n/a"
  let projection: string = pool.paceStatus
  if (pool.projectedDepletionHours !== undefined) {
    const margin =
      pool.hoursUntilReset !== undefined
        ? Math.max(0, pool.hoursUntilReset - pool.projectedDepletionHours)
        : 0
    projection = `overburning — depletes in ~${formatDurationUntil(pool.projectedDepletionHours)}${margin > 0 ? ` (${formatDurationUntil(margin)} before reset)` : ""}`
  } else if (pool.paceStatus === "underburning" && pool.projectedUnusedAtReset !== undefined) {
    projection = `underburning — ~${Math.round(pool.projectedUnusedAtReset * 100)}% projected unused at reset`
  } else if (pool.paceStatus === "on_pace") {
    projection = "on pace"
  }

  const span = `${pool.sampleCount} samples over ${formatDurationUntil(pool.observedHours)}`
  return `${header} | burn ${burnRate} vs need ${reqRate} | ${projection} (${pool.confidence}, ${span})`
}
