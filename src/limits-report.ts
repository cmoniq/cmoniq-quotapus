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

/** A validated known window ready to render under SRQ-QTP-008. */
interface ValidatedKnownWindow {
  readonly model: string
  readonly window: string
  readonly state: "known"
  readonly shareLeft: number
  readonly resetAt?: string
}

/** A validated unknown window ready to render under SRQ-QTP-008. */
interface ValidatedUnknownWindow {
  readonly model: string
  readonly window: string
  readonly state: "unknown"
  readonly reason: string
}

type ValidatedWindow = ValidatedKnownWindow | ValidatedUnknownWindow

/** A validated subscription entry of the limits answer (SRQ-QTP-008). */
interface ValidatedSubscription {
  readonly id: string
  readonly label: string
  readonly state: "known" | "unknown"
  readonly source?: string
  readonly reason?: string
  readonly note?: string
  readonly windows: readonly ValidatedWindow[]
}

/** The validated answer of the server about the room left (SRQ-QTP-008). */
export interface ValidatedLimitsAnswer {
  readonly readAt: string
  readonly subscriptions: readonly ValidatedSubscription[]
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

/**
 * Validate a limits payload against the SRQ-QTP-008 contract.
 *
 * Refuses missing `readAt`, missing `subscriptions`, unknown subscriptions without a reason,
 * known windows without a finite `shareLeft`, and unknown windows without a non-empty `reason`
 * rather than substituting placeholder text.
 */
export function validateLimitsAnswer(answer: unknown): ValidatedLimitsAnswer {
  if (!isPlainObject(answer)) {
    throw new Error("malformed limits payload: expected a JSON object (SRQ-QTP-008)")
  }
  const readAt = nonEmptyString(answer.readAt)
  if (!readAt) {
    throw new Error('malformed limits payload: missing required non-empty "readAt" timestamp (SRQ-QTP-008)')
  }
  if (!Array.isArray(answer.subscriptions)) {
    throw new Error('malformed limits payload: missing required "subscriptions" list (SRQ-QTP-008)')
  }

  const subscriptions: ValidatedSubscription[] = []
  for (let i = 0; i < answer.subscriptions.length; i += 1) {
    subscriptions.push(validateSubscription(answer.subscriptions[i], i))
  }
  return { readAt, subscriptions }
}

function validateSubscription(raw: unknown, index: number): ValidatedSubscription {
  if (!isPlainObject(raw)) {
    throw new Error(`malformed limits payload: subscriptions[${index}] must be a JSON object (SRQ-QTP-008)`)
  }
  const id = nonEmptyString(raw.id)
  if (!id) {
    throw new Error(`malformed limits payload: subscriptions[${index}] is missing required "id" (SRQ-QTP-008)`)
  }
  const label = nonEmptyString(raw.label)
  if (!label) {
    throw new Error(`malformed limits payload: subscription "${id}" is missing required "label" (SRQ-QTP-008)`)
  }
  if (raw.state !== "known" && raw.state !== "unknown") {
    throw new Error(
      `malformed limits payload: subscription "${id}" has invalid "state" ${JSON.stringify(raw.state)} (SRQ-QTP-008)`,
    )
  }
  const reason = nonEmptyString(raw.reason)
  if (raw.state === "unknown" && !reason) {
    throw new Error(
      `malformed limits payload: unknown subscription "${id}" is missing required "reason" (SRQ-QTP-008)`,
    )
  }
  if (!Array.isArray(raw.windows)) {
    throw new Error(`malformed limits payload: subscription "${id}" is missing required "windows" list (SRQ-QTP-008)`)
  }

  const windows: ValidatedWindow[] = []
  for (let j = 0; j < raw.windows.length; j += 1) {
    windows.push(validateWindow(raw.windows[j], id, j))
  }
  const source = nonEmptyString(raw.source)
  const note = nonEmptyString(raw.note)
  return {
    id,
    label,
    state: raw.state,
    ...(source ? { source } : {}),
    ...(reason ? { reason } : {}),
    ...(note ? { note } : {}),
    windows,
  }
}

function validateWindow(raw: unknown, subscriptionId: string, index: number): ValidatedWindow {
  if (!isPlainObject(raw)) {
    throw new Error(
      `malformed limits payload: subscription "${subscriptionId}" windows[${index}] must be a JSON object (SRQ-QTP-008)`,
    )
  }
  const model = nonEmptyString(raw.model)
  const windowName = nonEmptyString(raw.window)
  if (!model || !windowName) {
    throw new Error(
      `malformed limits payload: subscription "${subscriptionId}" windows[${index}] is missing required "model" or "window" (SRQ-QTP-008)`,
    )
  }
  if (raw.state === "known") {
    if (typeof raw.shareLeft !== "number" || !Number.isFinite(raw.shareLeft)) {
      throw new Error(
        `malformed limits payload: known window "${model} ${windowName}" of subscription "${subscriptionId}" is missing required finite "shareLeft" (SRQ-QTP-008)`,
      )
    }
    const resetAt = nonEmptyString(raw.resetAt)
    return {
      model,
      window: windowName,
      state: "known",
      shareLeft: raw.shareLeft,
      ...(resetAt ? { resetAt } : {}),
    }
  }
  if (raw.state === "unknown") {
    const reason = nonEmptyString(raw.reason)
    if (!reason) {
      throw new Error(
        `malformed limits payload: unknown window "${model} ${windowName}" of subscription "${subscriptionId}" is missing required "reason" (SRQ-QTP-008)`,
      )
    }
    return {
      model,
      window: windowName,
      state: "unknown",
      reason,
    }
  }
  throw new Error(
    `malformed limits payload: window "${model} ${windowName}" of subscription "${subscriptionId}" has invalid "state" ${JSON.stringify(raw.state)} (SRQ-QTP-008)`,
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** The report of the room left, as the command line shows it. */
export function renderLimits(answer: unknown): string {
  const value = validateLimitsAnswer(answer)
  const lines: string[] = []
  lines.push("The room left in the subscriptions:")
  lines.push(`read at ${value.readAt}`)
  for (const subscription of value.subscriptions) {
    lines.push("")
    const sourceSuffix = subscription.source ? ` [via ${subscription.source}]` : ""
    lines.push(`${subscription.label} (${subscription.id}): ${subscription.state}${sourceSuffix}`)
    if (subscription.note) lines.push(`  ${subscription.note}`)
    if (subscription.reason) lines.push(`  ${subscription.reason}`)
    for (const window of subscription.windows) {
      if (window.state === "known") {
        const share = `${Math.round(window.shareLeft * 100)}%`
        const resetText = window.resetAt ? `resets at ${window.resetAt}` : "window idle"
        lines.push(`  ${window.model} ${window.window}: ${share} left, ${resetText}`)
      } else {
        lines.push(`  ${window.model} ${window.window}: unknown — ${window.reason}`)
      }
    }
  }
  if (value.subscriptions.length > 0) {
    const advice = adviseSubscriptions(answer as DomainLimitsAnswer)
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
