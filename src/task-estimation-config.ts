/**
 * Task estimation configuration types, defaults, validation, and weighted-token math (SRQ-QTP-035).
 */

import { isValidSubscriptionId } from "./quota-parse.js"
import type { TokenCountSample } from "./task-observation-store.js"
import type { ParseResult } from "./task-selector.js"

/** Canonical task size tiers for cold-start cost estimation. */
export const TASK_SIZES = ["S", "M", "L", "XL"] as const

/** Canonical task size tier union. */
export type TaskSize = (typeof TASK_SIZES)[number]

/** Configurable weighted-token multipliers (default cache-aware billing ratios). */
export interface TokenWeights {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** Dual token + fallback weekly-share cold-start prior for one size tier. */
export interface SizePrior {
  readonly weightedTokens: number
  readonly weeklyShare: number
}

/** Optional `taskEstimation` block in `quotapus` `config.json`. */
export interface TaskEstimationConfig {
  readonly tokenWeights?: TokenWeights
  readonly providerTokenWeights?: Readonly<Record<string, TokenWeights>>
  readonly sizePriors?: Readonly<Record<TaskSize, SizePrior>>
  readonly tokensPerWeeklyPercent?: Readonly<Record<string, number>>
  readonly quantile?: number
  readonly minSamples?: number
  readonly retentionDays?: number
}

/** Default cache-aware token weights (`1*in + 4*out + 0.1*cacheRead + 1.25*cacheWrite`). */
export const DEFAULT_TOKEN_WEIGHTS: TokenWeights = Object.freeze({
  input: 1,
  output: 4,
  cacheRead: 0.1,
  cacheWrite: 1.25,
})

/** Default dual share+token cold-start size priors (`S` / `M` / `L` / `XL`). */
export const DEFAULT_SIZE_PRIORS: Readonly<Record<TaskSize, SizePrior>> = Object.freeze({
  S: Object.freeze({ weightedTokens: 100_000, weeklyShare: 0.02 }),
  M: Object.freeze({ weightedTokens: 400_000, weeklyShare: 0.06 }),
  L: Object.freeze({ weightedTokens: 1_200_000, weeklyShare: 0.15 }),
  XL: Object.freeze({ weightedTokens: 3_000_000, weeklyShare: 0.30 }),
})

/** Default quantile used for empirical task-cost estimates (`p75`). */
export const DEFAULT_ESTIMATE_QUANTILE = 0.75

/** Default minimum historical observations before preferring observed stats over priors. */
export const DEFAULT_MIN_OBSERVATION_SAMPLES = 5

/** Minimum samples for reporting `"high"` confidence on an observed bucket. */
export const HIGH_CONFIDENCE_SAMPLES = 15

const ALLOWED_ESTIMATION_CONFIG_KEYS = new Set([
  "tokenWeights",
  "providerTokenWeights",
  "sizePriors",
  "tokensPerWeeklyPercent",
  "quantile",
  "minSamples",
  "retentionDays",
])
const ALLOWED_WEIGHT_KEYS = new Set(["input", "output", "cacheRead", "cacheWrite"])
const ALLOWED_PRIOR_KEYS = new Set(["weightedTokens", "weeklyShare"])

/** Strictly validate an optional `taskEstimation` block from `config.json`. */
export function validateTaskEstimationConfig(raw: unknown): ParseResult<TaskEstimationConfig> {
  if (!isRecord(raw)) return { ok: false, reason: "taskEstimation must be a JSON object" }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ESTIMATION_CONFIG_KEYS.has(key)) {
      return { ok: false, reason: `unknown field "taskEstimation.${key}"` }
    }
  }

  let tokenWeights: TokenWeights | undefined
  if (raw["tokenWeights"] !== undefined) {
    const parsed = parseTokenWeights(raw["tokenWeights"], "taskEstimation.tokenWeights")
    if (!parsed.ok) return parsed
    tokenWeights = parsed.value
  }

  let providerTokenWeights: Record<string, TokenWeights> | undefined
  if (raw["providerTokenWeights"] !== undefined) {
    if (!isRecord(raw["providerTokenWeights"])) {
      return { ok: false, reason: "taskEstimation.providerTokenWeights must be an object" }
    }
    providerTokenWeights = {}
    for (const [key, value] of Object.entries(raw["providerTokenWeights"])) {
      if (!isValidSubscriptionKey(key)) {
        return {
          ok: false,
          reason: `taskEstimation.providerTokenWeights key ${JSON.stringify(key)} must be "<subscription>" or "<subscription>/<pool>"`,
        }
      }
      const parsed = parseTokenWeights(
        value,
        `taskEstimation.providerTokenWeights.${key}`,
        tokenWeights ?? DEFAULT_TOKEN_WEIGHTS,
      )
      if (!parsed.ok) return parsed
      providerTokenWeights[key] = parsed.value
    }
  }

  let sizePriors: Record<TaskSize, SizePrior> | undefined
  if (raw["sizePriors"] !== undefined) {
    if (!isRecord(raw["sizePriors"])) {
      return { ok: false, reason: "taskEstimation.sizePriors must be an object" }
    }
    const merged: Record<TaskSize, SizePrior> = { ...DEFAULT_SIZE_PRIORS }
    for (const [tier, value] of Object.entries(raw["sizePriors"])) {
      if (!(TASK_SIZES as readonly string[]).includes(tier)) {
        return {
          ok: false,
          reason: `taskEstimation.sizePriors tier ${JSON.stringify(tier)} is invalid; allowed: ${TASK_SIZES.join(", ")}`,
        }
      }
      const parsed = parseSizePrior(value, `taskEstimation.sizePriors.${tier}`, DEFAULT_SIZE_PRIORS[tier as TaskSize])
      if (!parsed.ok) return parsed
      merged[tier as TaskSize] = parsed.value
    }
    sizePriors = merged
  }

  let tokensPerWeeklyPercent: Record<string, number> | undefined
  if (raw["tokensPerWeeklyPercent"] !== undefined) {
    if (!isRecord(raw["tokensPerWeeklyPercent"])) {
      return { ok: false, reason: "taskEstimation.tokensPerWeeklyPercent must be an object" }
    }
    tokensPerWeeklyPercent = {}
    for (const [key, value] of Object.entries(raw["tokensPerWeeklyPercent"])) {
      if (!isValidSubscriptionKey(key)) {
        return {
          ok: false,
          reason: `taskEstimation.tokensPerWeeklyPercent key ${JSON.stringify(key)} must be "<subscription>" or "<subscription>/<pool>"`,
        }
      }
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return {
          ok: false,
          reason: `taskEstimation.tokensPerWeeklyPercent.${key} must be a finite number > 0, got ${JSON.stringify(value)}`,
        }
      }
      tokensPerWeeklyPercent[key] = value
    }
  }

  let quantile: number | undefined
  if (raw["quantile"] !== undefined) {
    const q = raw["quantile"]
    if (typeof q !== "number" || !Number.isFinite(q) || q <= 0 || q > 1) {
      return { ok: false, reason: `taskEstimation.quantile must be in (0, 1], got ${JSON.stringify(q)}` }
    }
    quantile = q
  }

  let minSamples: number | undefined
  if (raw["minSamples"] !== undefined) {
    const n = raw["minSamples"]
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      return { ok: false, reason: `taskEstimation.minSamples must be an integer >= 1, got ${JSON.stringify(n)}` }
    }
    minSamples = n
  }

  let retentionDays: number | undefined
  if (raw["retentionDays"] !== undefined) {
    const d = raw["retentionDays"]
    if (typeof d !== "number" || !Number.isInteger(d) || d < 1) {
      return { ok: false, reason: `taskEstimation.retentionDays must be an integer >= 1, got ${JSON.stringify(d)}` }
    }
    retentionDays = d
  }

  return {
    ok: true,
    value: {
      ...(tokenWeights ? { tokenWeights } : {}),
      ...(providerTokenWeights && Object.keys(providerTokenWeights).length > 0 ? { providerTokenWeights } : {}),
      ...(sizePriors ? { sizePriors } : {}),
      ...(tokensPerWeeklyPercent && Object.keys(tokensPerWeeklyPercent).length > 0 ? { tokensPerWeeklyPercent } : {}),
      ...(quantile !== undefined ? { quantile } : {}),
      ...(minSamples !== undefined ? { minSamples } : {}),
      ...(retentionDays !== undefined ? { retentionDays } : {}),
    },
  }
}

/** Resolve token weights for a specific `(subscription, pool)` with global fallback. */
export function resolveTokenWeights(
  config: TaskEstimationConfig | undefined,
  subscription?: string,
  pool?: string,
): TokenWeights {
  const base = config?.tokenWeights ?? DEFAULT_TOKEN_WEIGHTS
  const perProvider = config?.providerTokenWeights
  if (!perProvider || !subscription) return base
  if (pool && perProvider[`${subscription}/${pool}`]) return perProvider[`${subscription}/${pool}`]!
  if (perProvider[subscription]) return perProvider[subscription]!
  return base
}

/** Compute weighted token demand from raw token counts. */
export function computeWeightedTokens(
  sample: TokenCountSample,
  weights: TokenWeights = DEFAULT_TOKEN_WEIGHTS,
): number {
  return (
    sample.tokensIn * weights.input +
    sample.tokensOut * weights.output +
    sample.cacheReadTokens * weights.cacheRead +
    sample.cacheWriteTokens * weights.cacheWrite
  )
}

/** Compute linear-interpolated quantile `q` in `(0, 1]` over a non-empty numeric sample. */
export function computeQuantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]!
  const pos = (sorted.length - 1) * q
  const low = Math.floor(pos)
  const high = Math.ceil(pos)
  if (low === high) return sorted[low]!
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (pos - low)
}

function parseTokenWeights(
  raw: unknown,
  field: string,
  base: TokenWeights = DEFAULT_TOKEN_WEIGHTS,
): ParseResult<TokenWeights> {
  if (!isRecord(raw)) return { ok: false, reason: `${field} must be an object` }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_WEIGHT_KEYS.has(key)) return { ok: false, reason: `unknown field "${field}.${key}"` }
  }
  const readWeight = (k: keyof TokenWeights): ParseResult<number> => {
    const val = raw[k]
    if (val === undefined) return { ok: true, value: base[k] }
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      return { ok: false, reason: `${field}.${k} must be a finite number >= 0, got ${JSON.stringify(val)}` }
    }
    return { ok: true, value: val }
  }
  const input = readWeight("input")
  if (!input.ok) return input
  const output = readWeight("output")
  if (!output.ok) return output
  const cacheRead = readWeight("cacheRead")
  if (!cacheRead.ok) return cacheRead
  const cacheWrite = readWeight("cacheWrite")
  if (!cacheWrite.ok) return cacheWrite
  return { ok: true, value: { input: input.value, output: output.value, cacheRead: cacheRead.value, cacheWrite: cacheWrite.value } }
}

function parseSizePrior(raw: unknown, field: string, fallback: SizePrior): ParseResult<SizePrior> {
  if (!isRecord(raw)) return { ok: false, reason: `${field} must be an object` }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PRIOR_KEYS.has(key)) return { ok: false, reason: `unknown field "${field}.${key}"` }
  }
  const wt = raw["weightedTokens"] ?? fallback.weightedTokens
  if (typeof wt !== "number" || !Number.isFinite(wt) || wt <= 0) {
    return { ok: false, reason: `${field}.weightedTokens must be a finite number > 0, got ${JSON.stringify(wt)}` }
  }
  const ws = raw["weeklyShare"] ?? fallback.weeklyShare
  if (typeof ws !== "number" || !Number.isFinite(ws) || ws <= 0 || ws > 1) {
    return { ok: false, reason: `${field}.weeklyShare must be a finite number in (0, 1], got ${JSON.stringify(ws)}` }
  }
  return { ok: true, value: { weightedTokens: wt, weeklyShare: ws } }
}

function isValidSubscriptionKey(key: string): boolean {
  const parts = key.split("/")
  if (parts.length === 1) return isValidSubscriptionId(parts[0]!)
  if (parts.length === 2) return isValidSubscriptionId(parts[0]!) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(parts[1]!)
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
