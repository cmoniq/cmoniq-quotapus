/**
 * The reader of the token plan of MiniMax.
 *
 * The field names of the answer of the remains endpoint are known: they were read from a
 * live call of the endpoint on 2026-12-05. The key of the subscription stayed in the
 * header of that call and the answer of the provider carries no key, so the names are
 * known without a key ever being in a hand.
 *
 * The answer names one record per model, and every record carries the two windows of the
 * plan in fields whose names say which window they belong to:
 *
 * - `model_remains` — the list of the records, one per model of the subscription,
 * - `model_name` — the model of the record,
 * - `current_interval_remaining_percent` — the share that is left in the window of five
 *   hours, `current_weekly_remaining_percent` — the share that is left in the week,
 * - `current_interval_total_count` and `current_interval_usage_count` — the counts of the
 *   window of five hours, and the same two names with `weekly` for the week,
 * - `end_time` and `weekly_end_time` — the time of the next reset,
 * - `remains_time` and `weekly_remains_time` — the time that is left until that reset,
 * - `current_interval_status` and `current_weekly_status` — the status of the window.
 *
 * The share of a window is a number between 0 and 100 — the provider names it a percent.
 * The counts are there only when the window holds a limit of counts (a plan that counts
 * the calls); a plan that holds a quota of tokens reports the share and no count.
 *
 * An answer with other names is not understood: the reader says so and names the fields
 * it found, so that the reason is the evidence of what the provider changed.
 */

/** The names of the fields of the two windows of the plan. */
const WINDOWS: readonly {
  readonly id: string
  readonly share: string
  readonly total: string
  readonly used: string
  readonly reset: string
  readonly remains: string
  readonly status: string
}[] = [
  {
    id: "5h",
    share: "current_interval_remaining_percent",
    total: "current_interval_total_count",
    used: "current_interval_usage_count",
    reset: "end_time",
    remains: "remains_time",
    status: "current_interval_status",
  },
  {
    id: "week",
    share: "current_weekly_remaining_percent",
    total: "current_weekly_total_count",
    used: "current_weekly_usage_count",
    reset: "weekly_end_time",
    remains: "weekly_remains_time",
    status: "current_weekly_status",
  },
]

/** The field that holds the list of the models of the subscription. */
const LIST_FIELD = "model_remains"

/** The field that holds the name of the model of a record. */
const MODEL_FIELD = "model_name"

/** One window of the plan, as the answer of the provider names it. */
export interface PlanWindow {
  /** The model that the window belongs to — "unknown" when the answer names none. */
  readonly model: string
  /** The window itself — `5h` or `week`. */
  readonly window: string
  /** The calls that are left in the window — only a window with a limit of counts has it. */
  readonly left?: number
  /** The calls that the window holds in all — only a window with a limit of counts. */
  readonly total?: number
  /** The calls that were used in the window — only a window with a limit of counts. */
  readonly used?: number
  /** The share that is left — a number between 0 and 1. */
  readonly shareLeft?: number
  /** The time of the next reset of the window. */
  readonly resetAt?: string
  /** The status of the window, as the provider names it. */
  readonly status?: number
  /** Why the window is not known — the window is known when this is empty. */
  readonly reason?: string
}

/** The result of reading the answer of the provider. */
export type PlanResult =
  | { readonly ok: true; readonly windows: readonly PlanWindow[]; readonly note?: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Read the answer of the token plan.
 *
 * The answer is read with the names of its fields: one record per model, two windows per
 * record. The time of the reading is given, because the time that is left until a reset
 * is counted from it.
 */
export function readTokenPlan(body: unknown, readAt: string): PlanResult {
  const code = statusCodeOf(body)
  const limitReachedNote =
    code === 2056
      ? "the provider reports that the limit of the subscription is reached (code 2056)"
      : undefined

  const records = modelListOf(body)
  if (!records) {
    if (limitReachedNote) {
      return {
        ok: false,
        reason: `${limitReachedNote}; the answer names no window reset times`,
      }
    }
    return { ok: false, reason: unknownReason(body, `the answer names no list of the models (${LIST_FIELD})`) }
  }

  const windows: PlanWindow[] = []
  for (const record of records) {
    const model = modelOf(record)
    for (const window of WINDOWS) {
      windows.push(buildWindow(model, record, window, readAt))
    }
  }
  if (windows.length === 0) {
    if (limitReachedNote) {
      return {
        ok: false,
        reason: `${limitReachedNote}; the answer names no model of the subscription`,
      }
    }
    return { ok: false, reason: unknownReason(body, "the answer names no model of the subscription") }
  }
  if (windows.every((window) => window.reason !== undefined)) {
    if (limitReachedNote) {
      return {
        ok: false,
        reason: `${limitReachedNote}; ${windows[0]?.reason ?? "the answer names no window"}`,
      }
    }
    return {
      ok: false,
      reason: unknownReason(body, windows[0]?.reason ?? "the answer names no window"),
    }
  }
  return { ok: true, windows, ...(limitReachedNote ? { note: limitReachedNote } : {}) }
}

/**
 * Build one window of one record of the answer.
 *
 * The window is known when the share that is left and the time of the next reset are
 * both there — that is what the terms of the room left ask for.
 */
function buildWindow(
  model: string,
  record: Record<string, unknown>,
  window: (typeof WINDOWS)[number],
  readAt: string,
): PlanWindow {
  const percent = asNumber(record[window.share])
  const shareLeft = percent === undefined ? undefined : percent / 100
  const total = asNumber(record[window.total])
  const used = asNumber(record[window.used])
  const resetAt = resetOf(record, window, readAt)
  const status = asNumber(record[window.status])
  // A window with no count of calls holds no count of calls: the provider reports the
  // share of a quota, and a zero would say that the window holds nothing.
  const counted = total !== undefined && total > 0 ? total : undefined
  const usedCount = counted !== undefined ? used : undefined
  return {
    model,
    window: window.id,
    ...(counted !== undefined ? { total: counted } : {}),
    ...(usedCount !== undefined ? { used: usedCount } : {}),
    ...(counted !== undefined && usedCount !== undefined ? { left: counted - usedCount } : {}),
    ...(shareLeft !== undefined ? { shareLeft } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(missingOf(shareLeft, resetAt) ? { reason: missingOf(shareLeft, resetAt) } : {}),
  }
}

/**
 * Why the window is not known.
 *
 * The window is known when the share that is left and the time of the next reset are
 * both there — that is what the terms of the room left ask for.
 */
function missingOf(shareLeft: number | undefined, resetAt: string | undefined): string | undefined {
  if (shareLeft === undefined) return "the answer names no share that is left for the window"
  if (resetAt === undefined) return "the answer names no time of the next reset for the window"
  return undefined
}

/**
 * The time of the next reset of a window.
 *
 * The provider names the end of the window. When it names only the time that is left
 * until the reset, the reset is counted from the time of the reading.
 */
function resetOf(
  record: Record<string, unknown>,
  window: (typeof WINDOWS)[number],
  readAt: string,
): string | undefined {
  const end = asNumber(record[window.reset])
  if (end !== undefined) return asIso(end)
  const remains = asNumber(record[window.remains])
  if (remains === undefined) return undefined
  const base = Date.parse(readAt)
  if (Number.isNaN(base)) return undefined
  return asIso(base + remains)
}

/**
 * The list of the records of the answer.
 *
 * The list is at the top of the answer; a provider that wraps its answer puts it in the
 * field `data`.
 */
function modelListOf(body: unknown): readonly Record<string, unknown>[] | undefined {
  for (const holder of [body, dataOf(body)]) {
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue
    const list = (holder as Record<string, unknown>)[LIST_FIELD]
    if (!Array.isArray(list)) continue
    const records = list.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && !Array.isArray(item),
    )
    if (records.length > 0) return records
  }
  return undefined
}

/** The field `data` of the answer, when it holds one. */
function dataOf(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined
  return (body as Record<string, unknown>).data
}

/** The name of the model of a record, when it names one. */
function modelOf(record: Record<string, unknown>): string {
  const model = record[MODEL_FIELD]
  if (typeof model === "string" && model.trim().length > 0) return model.trim()
  return "unknown"
}

/**
 * The code of the status of the provider, when the answer carries one.
 *
 * The code 2056 means that the limit of the subscription is reached: the provider says it
 * in a body of a request that succeeded.
 */
function statusCodeOf(body: unknown): number | undefined {
  for (const record of recordsOf(body)) {
    const code = asNumber(record.status_code)
    if (code !== undefined) return code
  }
  return undefined
}

/** Every record of the answer, with the fields it carries. */
function recordsOf(body: unknown): readonly Record<string, unknown>[] {
  const found: Record<string, unknown>[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== "object") return
    found.push(value as Record<string, unknown>)
    for (const item of Object.values(value as Record<string, unknown>)) visit(item)
  }
  visit(body)
  return found
}

/**
 * The reason of an answer the reader does not understand.
 *
 * The reason names the fields of the answer: it is the evidence of what the provider
 * changed, and the ground of the next change of the reader.
 */
function unknownReason(body: unknown, what: string): string {
  const names = [...new Set(recordsOf(body).flatMap((record) => Object.keys(record)))].sort()
  if (names.length === 0) return `${what}; the answer carries no field`
  return `${what}; the fields of the answer are ${names.join(", ")}`
}

/** A number of the answer, when the value is one. */
function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim())
  return undefined
}

/**
 * A time of the answer, as an ISO text.
 *
 * The provider names its times in milliseconds: a time of the year in milliseconds is
 * about a thousand million times bigger than the same time in seconds.
 */
function asIso(milliseconds: number): string | undefined {
  const date = new Date(milliseconds < 1e12 ? milliseconds * 1000 : milliseconds)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString()
}
