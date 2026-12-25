/**
 * The report of the room left in the subscriptions.
 *
 * The report names the share that is left of every window, the time of the next reset and
 * the time of the reading. A subscription whose room left is unknown is named with the
 * reason: the report says what it does not know.
 */

import { adviseSubscriptions } from "./advise.js"
import { renderAdviceSummary } from "./advise-report.js"
import type { LimitsAnswer as DomainLimitsAnswer } from "./limits.js"

/** The answer of the server about the room left, as the report reads it. */
interface LimitsAnswer {
  readonly readAt?: string
  readonly subscriptions?: readonly {
    readonly id: string
    readonly label: string
    readonly state: string
    readonly source?: string
    readonly reason?: string
    readonly note?: string
    readonly windows?: readonly {
      readonly window: string
      readonly model: string
      readonly state: string
      readonly reason?: string
      readonly shareLeft?: number
      readonly resetAt?: string
    }[]
  }[]
}

/** History response returned by `GET /v1/limits/history`. */
interface LimitsHistoryAnswer {
  readonly entries?: readonly {
    readonly subscription: string
    readonly label: string
    readonly source: string
    readonly sourceMachine?: string
    readonly readAt: string
    readonly note?: string
    readonly windows?: readonly {
      readonly model: string
      readonly window: string
      readonly shareLeft: number
      readonly resetAt?: string
    }[]
  }[]
}

/** The report of the room left, as the command line shows it. */
export function renderLimits(answer: unknown): string {
  const value = answer as LimitsAnswer
  const lines: string[] = []
  lines.push("The room left in the subscriptions:")
  lines.push(`read at ${value.readAt ?? "an unknown moment"}`)
  for (const subscription of value.subscriptions ?? []) {
    lines.push("")
    const sourceSuffix = subscription.source ? ` [via ${subscription.source}]` : ""
    lines.push(`${subscription.label} (${subscription.id}): ${subscription.state}${sourceSuffix}`)
    if (subscription.note) lines.push(`  ${subscription.note}`)
    if (subscription.reason) lines.push(`  ${subscription.reason}`)
    for (const window of subscription.windows ?? []) {
      if (window.state === "known") {
        const share = window.shareLeft === undefined ? "?" : `${Math.round(window.shareLeft * 100)}%`
        const resetText = window.resetAt ? `resets at ${window.resetAt}` : "window idle"
        lines.push(`  ${window.model} ${window.window}: ${share} left, ${resetText}`)
      } else {
        lines.push(`  ${window.model} ${window.window}: unknown — ${window.reason ?? "no reason"}`)
      }
    }
  }
  if (Array.isArray(value.subscriptions) && value.subscriptions.length > 0) {
    const advice = adviseSubscriptions(value as DomainLimitsAnswer)
    lines.push("")
    lines.push(renderAdviceSummary(advice))
  }
  return lines.join("\n")
}

/** Render recorded quota history entries as a concise chronological table. */
export function renderLimitsHistory(answer: unknown): string {
  const value = answer as LimitsHistoryAnswer
  const entries = value.entries ?? []
  if (entries.length === 0) return "No recorded quota history entries."
  const lines: string[] = ["Recorded quota history:"]
  for (const entry of entries) {
    const windows = (entry.windows ?? [])
      .map((w) => `${w.model}:${w.window}=${Math.round(w.shareLeft * 100)}%`)
      .join(", ")
    const machine = entry.sourceMachine ? `@${entry.sourceMachine}` : ""
    lines.push(`${entry.readAt}  ${entry.subscription} (${entry.source}${machine})  ${windows}`)
  }
  return lines.join("\n")
}
