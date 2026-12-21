/**
 * The report of the room left in the subscriptions.
 *
 * The report names the share that is left of every window, the time of the next reset and
 * the time of the reading. A subscription whose room left is unknown is named with the
 * reason: the report says what it does not know.
 */

/** The answer of the server about the room left, as the report reads it. */
interface LimitsAnswer {
  readonly readAt?: string
  readonly subscriptions?: readonly {
    readonly id: string
    readonly label: string
    readonly state: string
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

/** The report of the room left, as the command line shows it. */
export function renderLimits(answer: unknown): string {
  const value = answer as LimitsAnswer
  const lines: string[] = []
  lines.push("The room left in the subscriptions:")
  lines.push(`read at ${value.readAt ?? "an unknown moment"}`)
  for (const subscription of value.subscriptions ?? []) {
    lines.push("")
    lines.push(`${subscription.label} (${subscription.id}): ${subscription.state}`)
    if (subscription.note) lines.push(`  ${subscription.note}`)
    if (subscription.reason) lines.push(`  ${subscription.reason}`)
    for (const window of subscription.windows ?? []) {
      if (window.state === "known") {
        const share = window.shareLeft === undefined ? "?" : `${Math.round(window.shareLeft * 100)}%`
        lines.push(
          `  ${window.model} ${window.window}: ${share} left, resets at ${window.resetAt ?? "an unknown time"}`,
        )
      } else {
        lines.push(`  ${window.model} ${window.window}: unknown — ${window.reason ?? "no reason"}`)
      }
    }
  }
  return lines.join("\n")
}
