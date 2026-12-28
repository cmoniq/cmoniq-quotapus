/**
 * Single shared higher-value rule for current quota readings and history analytics
 * (SRQ-QTP-022, SRQ-QTP-027).
 *
 * Within one window (same `resetAt` within 15 minutes and before `resetAt`), the lowest
 * observed `shareLeft` counts. A higher reading is adopted as an early refill only when
 * at least three consecutive readings within 30 minutes (including the first higher one)
 * all stay more than 2 percentage points above the current floor. Every other higher
 * reading is ignored while raw history preserves all incoming readings.
 */

/** Maximum `resetAt` drift still considered the same window (15 minutes). */
export const RESET_BOUNDARY_JITTER_MS = 15 * 60 * 1000

/** Minimum rise above the current window floor to count toward early-refill confirmation (2 points). */
export const REFILL_BOUNDARY_JUMP = 0.02

/** Minimum consecutive higher readings (first higher one included) needed to confirm an early refill. */
export const EARLY_REFILL_CONFIRMATION_COUNT = 3

/** Maximum time span across the confirming higher readings for an early refill (30 minutes). */
export const EARLY_REFILL_CONFIRMATION_WINDOW_MS = 30 * 60 * 1000

/** Floating-point tolerance so exact 2-point rises (e.g. `0.15 - 0.13`) do not exceed `REFILL_BOUNDARY_JUMP`. */
const SHARE_COMPARISON_EPSILON = 1e-9

/** Minimal fields required from a chronological reading of one `(subscription, model, window)`. */
export interface QuotaWindowReading {
  readonly readAt: string
  readonly readAtMs: number
  readonly shareLeft: number
  readonly resetAt?: string
  readonly resetAtMs?: number
}

/** Incremental state for one `(subscription, model, window)` series under the higher-value rule. */
export interface QuotaWindowRuleState<T extends QuotaWindowReading = QuotaWindowReading> {
  /** Lowest accepted `shareLeft` in the current segment of the window. */
  readonly floorShareLeft: number
  /** Current window's `resetAt` in epoch ms, when active. */
  readonly windowResetAtMs?: number
  /** Most recent accepted reading (defines current `shareLeft` and segment end timestamp). */
  readonly effectiveReading: T
  /** Consecutive higher readings (`> floor + 2 points`) awaiting 3-in-30m confirmation. */
  readonly pendingRefills: readonly T[]
}

/** Outcome of stepping one chronological reading through the higher-value rule. */
export interface QuotaWindowRuleStep<T extends QuotaWindowReading = QuotaWindowReading> {
  readonly state: QuotaWindowRuleState<T>
  /** True when a window reset or confirmed early refill started a fresh segment. */
  readonly isResetBoundary: boolean
  /** True when this reading became (or confirmed) the effective current reading; false when ignored. */
  readonly accepted: boolean
  /** Consumption counted by this step (`>= 0`). */
  readonly consumptionDelta: number
  /** Non-reset elapsed time in milliseconds counted by this step (`>= 0`). */
  readonly observedMsDelta: number
  /** Number of non-reset observation intervals added by this step. */
  readonly intervalsDelta: number
}

/**
 * Determine whether `reading` starts a new window after `state` due to passing `resetAt`
 * or shifting `resetAt` beyond `RESET_BOUNDARY_JITTER_MS` (15 minutes).
 */
export function isWindowResetBoundary(
  state: Pick<QuotaWindowRuleState, "windowResetAtMs">,
  reading: Pick<QuotaWindowReading, "readAtMs" | "resetAtMs">,
): boolean {
  if (state.windowResetAtMs !== undefined && reading.readAtMs >= state.windowResetAtMs) {
    return true
  }
  if (
    state.windowResetAtMs !== undefined &&
    reading.resetAtMs !== undefined &&
    Math.abs(reading.resetAtMs - state.windowResetAtMs) > RESET_BOUNDARY_JITTER_MS
  ) {
    return true
  }
  return false
}

/**
 * Advance one window's rule state with the next chronological reading.
 *
 * Used identically by persisted current-reading ingestion (`recordQuotaSnapshot`) and
 * historical burn-rate analytics (`analyzeQuotaHistory`).
 */
export function stepQuotaWindowRule<T extends QuotaWindowReading>(
  state: QuotaWindowRuleState<T> | undefined,
  reading: T,
): QuotaWindowRuleStep<T> {
  if (state === undefined) {
    return {
      state: initialWindowState(reading),
      isResetBoundary: false,
      accepted: true,
      consumptionDelta: 0,
      observedMsDelta: 0,
      intervalsDelta: 0,
    }
  }

  if (isWindowResetBoundary(state, reading)) {
    return {
      state: initialWindowState(reading),
      isResetBoundary: true,
      accepted: true,
      consumptionDelta: 0,
      observedMsDelta: 0,
      intervalsDelta: 0,
    }
  }

  // Lower or equal value within the same window: counts as real usage (if lower) and clears pending refills.
  if (reading.shareLeft <= state.floorShareLeft + SHARE_COMPARISON_EPSILON) {
    const consumptionDelta = Math.max(0, state.floorShareLeft - reading.shareLeft)
    const nextFloor = Math.min(state.floorShareLeft, reading.shareLeft)
    const dtMs = Math.max(0, reading.readAtMs - state.effectiveReading.readAtMs)
    return {
      state: {
        floorShareLeft: nextFloor,
        ...(reading.resetAtMs !== undefined ? { windowResetAtMs: reading.resetAtMs } : {}),
        effectiveReading: reading,
        pendingRefills: [],
      },
      isResetBoundary: false,
      accepted: true,
      consumptionDelta,
      observedMsDelta: dtMs,
      intervalsDelta: dtMs > 0 ? 1 : 0,
    }
  }

  // Strictly more than 2 points above the floor: candidate early refill awaiting 3 readings within 30 minutes.
  if (reading.shareLeft - state.floorShareLeft > REFILL_BOUNDARY_JUMP + SHARE_COMPARISON_EPSILON) {
    const combined = [...state.pendingRefills, reading].sort(
      (left, right) => left.readAtMs - right.readAtMs || left.shareLeft - right.shareLeft,
    )
    const latestPendingMs = combined[combined.length - 1]!.readAtMs
    const windowed = combined.filter(
      (item) => latestPendingMs - item.readAtMs <= EARLY_REFILL_CONFIRMATION_WINDOW_MS,
    )

    if (windowed.length < EARLY_REFILL_CONFIRMATION_COUNT) {
      return {
        state: {
          ...state,
          pendingRefills: windowed,
        },
        isResetBoundary: false,
        accepted: false,
        consumptionDelta: 0,
        observedMsDelta: 0,
        intervalsDelta: 0,
      }
    }

    // Confirmed early refill: start a new segment at the first confirming reading and replay the rest
    // through the exact same rule so consumption during confirmation is preserved without double counting.
    let nextState = initialWindowState(windowed[0]!)
    let consumptionDelta = 0
    let observedMsDelta = 0
    let intervalsDelta = 0
    for (let i = 1; i < windowed.length; i += 1) {
      const replayed = stepQuotaWindowRule(nextState, windowed[i]!)
      nextState = replayed.state
      consumptionDelta += replayed.consumptionDelta
      observedMsDelta += replayed.observedMsDelta
      intervalsDelta += replayed.intervalsDelta
    }
    return {
      state: nextState,
      isResetBoundary: true,
      accepted: true,
      consumptionDelta,
      observedMsDelta,
      intervalsDelta,
    }
  }

  // Higher value within <= 2 points of the floor: ignored and breaks any pending refill run.
  return {
    state: {
      ...state,
      pendingRefills: [],
    },
    isResetBoundary: false,
    accepted: false,
    consumptionDelta: 0,
    observedMsDelta: 0,
    intervalsDelta: 0,
  }
}

function initialWindowState<T extends QuotaWindowReading>(reading: T): QuotaWindowRuleState<T> {
  return {
    floorShareLeft: reading.shareLeft,
    ...(reading.resetAtMs !== undefined ? { windowResetAtMs: reading.resetAtMs } : {}),
    effectiveReading: reading,
    pendingRefills: [],
  }
}
