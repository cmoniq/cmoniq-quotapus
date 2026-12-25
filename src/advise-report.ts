/**
 * Human-readable rendering and duration formatting for manual-task subscription advice
 * (SRQ-QTP-024).
 */

import type { AdviceAnswer, AdviceWindowSummary } from "./advise.js"
import type { LimitsWindow } from "./limits.js"

/** Maximum number of top choices shown in the compact `quotapus limits` footer. */
export const DEFAULT_COMPACT_ADVICE_LIMIT = 2

/** Format remaining hours as a compact human duration (e.g. `1d 17h`, `3h 26m`, `16m`, `<1m`). */
export function formatDurationUntil(hours: number): string {
  const totalMinutes = Math.floor(Math.max(0, hours) * 60)
  if (totalMinutes < 1) return "<1m"
  const days = Math.floor(totalMinutes / (60 * 24))
  const remHours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const remMinutes = totalMinutes % 60
  if (days > 0) return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
  if (remHours > 0) return remMinutes > 0 ? `${remHours}h ${remMinutes}m` : `${remHours}h`
  return `${remMinutes}m`
}

/** Build a concise explanation string naming remaining room, countdowns, and burn pace. */
export function buildCandidateReason(
  week: AdviceWindowSummary | undefined,
  fiveHour: AdviceWindowSummary | undefined,
  weeklyPressurePerHour: number | undefined,
): string {
  const parts: string[] = []
  if (week !== undefined) {
    const pct = Math.round(week.shareLeft * 100)
    if (week.idle || week.hoursUntilReset === undefined) {
      parts.push(`${pct}% week left (window idle)`)
    } else {
      const ratePct = ((weeklyPressurePerHour ?? 0) * 100).toFixed(2)
      parts.push(
        `${pct}% week left (resets in ${formatDurationUntil(week.hoursUntilReset)}, ${ratePct}%/h)`,
      )
    }
  }
  if (fiveHour !== undefined) {
    const pct = Math.round(fiveHour.shareLeft * 100)
    if (fiveHour.idle || fiveHour.hoursUntilReset === undefined) {
      parts.push(`${fiveHour.window}: ${pct}% left (window idle)`)
    } else {
      parts.push(
        `${fiveHour.window}: ${pct}% left (resets in ${formatDurationUntil(fiveHour.hoursUntilReset)})`,
      )
    }
  }
  return parts.join(" · ")
}

/** Format an optional reset countdown suffix for an exhausted window reason. */
export function formatResetSuffix(resetAt: string | undefined, nowMs: number): string {
  if (resetAt === undefined) return ""
  const resetMs = Date.parse(resetAt)
  if (Number.isNaN(resetMs) || resetMs <= nowMs) return ""
  return `, resets in ${formatDurationUntil((resetMs - nowMs) / 3_600_000)}`
}

/** Describe the first exhausted window on a rate-limited subscription, if present. */
export function describeExhaustedWindow(
  windows: readonly LimitsWindow[],
  nowMs: number,
): string | undefined {
  const exhausted = windows.find(
    (window) => window.state === "known" && window.shareLeft !== undefined && window.shareLeft <= 0,
  )
  if (!exhausted) return undefined
  return `${exhausted.model} ${exhausted.window}: 0% left${formatResetSuffix(exhausted.resetAt, nowMs)}`
}

/** Render the full `quotapus advise` command report. */
export function renderAdvice(answer: unknown): string {
  const value = answer as Partial<AdviceAnswer>
  const recommended = value.recommended ?? []
  const excluded = value.excluded ?? []
  const lines: string[] = []
  lines.push("Recommended subscriptions for manual tasks right now:")
  const strategySuffix = value.strategy ? `  (strategy: ${value.strategy})` : ""
  lines.push(`read at ${value.readAt ?? "an unknown moment"}${strategySuffix}`)

  if (recommended.length === 0) {
    lines.push("")
    lines.push("No eligible subscription pool with known remaining room right now.")
  } else {
    lines.push("")
    for (const candidate of recommended) {
      lines.push(
        `${candidate.rank}. ${candidate.label} / ${candidate.pool} (${candidate.subscription}) — ${candidate.reason}`,
      )
    }
  }

  if (excluded.length > 0) {
    lines.push("")
    lines.push("Not recommended:")
    for (const entry of excluded) {
      const target =
        entry.pool !== undefined
          ? `${entry.label} / ${entry.pool} (${entry.subscription})`
          : `${entry.label} (${entry.subscription})`
      lines.push(`  - ${target}: ${entry.reason}`)
    }
  }

  const dismissals = value.dismissals ?? []
  if (dismissals.length > 0) {
    lines.push("")
    lines.push("Dismissed nudges:")
    for (const entry of dismissals) {
      const target =
        entry.subscription === "*"
          ? "all subscriptions"
          : entry.pool !== undefined
            ? `${entry.subscription} / ${entry.pool}`
            : entry.subscription
      lines.push(`  - ${target} until ${entry.until}`)
    }
  }

  return lines.join("\n")
}

/** Render the compact `Recommended now:` footer appended to `quotapus limits`. */
export function renderAdviceSummary(
  answer: AdviceAnswer,
  maxItems: number = DEFAULT_COMPACT_ADVICE_LIMIT,
): string {
  if (answer.recommended.length === 0) {
    return "Recommended now: none (no eligible subscription pool with known remaining room)"
  }
  const lines: string[] = ["Recommended now:"]
  for (const candidate of answer.recommended.slice(0, Math.max(1, maxItems))) {
    lines.push(
      `  ${candidate.rank}. ${candidate.label} / ${candidate.pool} (${candidate.subscription}) — ${candidate.reason}`,
    )
  }
  return lines.join("\n")
}
