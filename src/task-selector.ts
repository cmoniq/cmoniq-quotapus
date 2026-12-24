/**
 * Task selector and priority ordering primitives shared by quotapus and quotapus-pro
 * (SRQ-QTP-019, SRQ-QTP-021).
 *
 * A selector matches open batch tasks by any explicit combination of `chain`, `project`,
 * `model`, `taskId`, or explicit `all: true`. Empty selectors are refused loudly so a
 * wildcard match is never accidental (explicit over implicit).
 */

/** Default safety multiplier applied to `roomEstimate` during quota fit checks (SRQ-QTP-019, SRQ-TKB-018). */
export const DEFAULT_FIT_SAFETY_FACTOR = 1.05

/** One explicit selector rule matching batch tasks. */
export interface TaskSelector {
  readonly chain?: string
  readonly project?: string
  readonly model?: string
  readonly taskId?: string
  readonly all?: true
}

/** Minimal task metadata inspected when matching selectors. */
export interface SelectableTask {
  readonly id: string
  readonly model: string
  readonly project?: string
  readonly chain?: string
}

/** Allowed keys on a task selector object. */
const ALLOWED_SELECTOR_KEYS = new Set(["chain", "project", "model", "taskId", "all"])

/** Validation answer for a selector or selector list. */
export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string }

/** Parse and strictly validate one task selector object. */
export function parseTaskSelector(raw: unknown, label: string): ParseResult<TaskSelector> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: `${label} must be an object with at least one selector field` }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_SELECTOR_KEYS.has(key)) {
      return {
        ok: false,
        reason: `${label} contains unknown key "${key}"; allowed keys: chain, project, model, taskId, all`,
      }
    }
  }

  let hasField = false
  let allFlag: true | undefined
  if (obj.all !== undefined) {
    if (obj.all !== true) {
      return { ok: false, reason: `${label}.all must be true when present, got ${JSON.stringify(obj.all)}` }
    }
    allFlag = true
    hasField = true
  }

  const parsed: { chain?: string; project?: string; model?: string; taskId?: string; all?: true } = {}
  if (allFlag) parsed.all = true

  for (const field of ["chain", "project", "model", "taskId"] as const) {
    const val = obj[field]
    if (val === undefined) continue
    if (typeof val !== "string" || val.trim().length === 0) {
      return {
        ok: false,
        reason: `${label}.${field} must be a non-empty string, got ${JSON.stringify(val)}`,
      }
    }
    parsed[field] = val.trim()
    hasField = true
  }

  if (!hasField) {
    return {
      ok: false,
      reason: `${label} is empty: set at least one of chain, project, model, taskId, or all: true`,
    }
  }
  return { ok: true, value: parsed }
}

/** Parse and strictly validate an ordered list of task selectors. */
export function parseTaskPriorityList(
  raw: unknown,
  label: string,
  options: { readonly allowEmpty?: boolean } = {},
): ParseResult<readonly TaskSelector[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `${label} must be a list of task selector objects` }
  }
  if (!options.allowEmpty && raw.length === 0) {
    return { ok: false, reason: `${label} must contain at least one task selector` }
  }
  const list: TaskSelector[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = parseTaskSelector(raw[index], `${label}[${index}]`)
    if (!entry.ok) return entry
    list.push(entry.value)
  }
  return { ok: true, value: list }
}

/** Return true when `task` satisfies every set field of `selector` (logical AND). */
export function matchesTaskSelector(task: SelectableTask, selector: TaskSelector): boolean {
  if (selector.chain !== undefined && task.chain !== selector.chain) return false
  if (selector.project !== undefined && task.project !== selector.project) return false
  if (selector.model !== undefined && task.model !== selector.model) return false
  if (selector.taskId !== undefined && task.id !== selector.taskId) return false
  if (
    selector.all === true &&
    selector.chain === undefined &&
    selector.project === undefined &&
    selector.model === undefined &&
    selector.taskId === undefined
  ) {
    return true
  }
  return true
}

/**
 * Return the index of the earliest matching selector in `priorities`, or `undefined` when
 * no selector matches.
 */
export function firstMatchingPriorityIndex(
  task: SelectableTask,
  priorities: readonly TaskSelector[],
): number | undefined {
  for (let index = 0; index < priorities.length; index += 1) {
    if (matchesTaskSelector(task, priorities[index]!)) return index
  }
  return undefined
}
