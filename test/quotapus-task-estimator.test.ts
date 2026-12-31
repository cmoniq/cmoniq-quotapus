/**
 * Two-stage empirical task-cost estimator and provider token-to-quota calibration — tests for SRQ-QTP-035 and WF-QTP-06.
 */

import assert from "node:assert/strict"
import { test } from "node:test"
import { parseConfig } from "../src/config.js"
import type { QuotaHistoryEntry } from "../src/quota-store.js"
import {
  calibrateProviderRates,
  computeWeightedTokens,
  DEFAULT_SIZE_PRIORS,
  DEFAULT_TOKEN_WEIGHTS,
  estimateTaskQuotaShare,
  validateTaskEstimationConfig,
} from "../src/task-estimator.js"
import type { StoredTaskObservation } from "../src/task-observation-store.js"

function makeObs(overrides: Partial<StoredTaskObservation>): StoredTaskObservation {
  return {
    recordedAt: "2026-12-31T12:00:00.000Z",
    taskClass: "bugfix",
    ...overrides,
  }
}

test("SRQ-QTP-035: validates taskEstimation config overrides and rejects invalid values loudly", () => {
  const valid = validateTaskEstimationConfig({
    tokenWeights: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.5 },
    providerTokenWeights: { claude: { output: 5 } },
    sizePriors: { M: { weightedTokens: 500_000, weeklyShare: 0.07 } },
    tokensPerWeeklyPercent: { claude: 80_000, "google/gemini-pro": 120_000 },
    quantile: 0.8,
    minSamples: 3,
    retentionDays: 60,
  })
  assert.equal(valid.ok, true)

  assert.equal(validateTaskEstimationConfig({ quantile: 0 }).ok, false)
  assert.equal(validateTaskEstimationConfig({ minSamples: 0 }).ok, false)
  assert.equal(validateTaskEstimationConfig({ sizePriors: { HUGE: { weightedTokens: 1, weeklyShare: 0.1 } } }).ok, false)
  assert.equal(validateTaskEstimationConfig({ tokensPerWeeklyPercent: { claude: -5 } }).ok, false)
  assert.equal(validateTaskEstimationConfig({ unknownKey: true }).ok, false)

  const parsed = parseConfig(
    JSON.stringify({
      port: 8791,
      upstream: { baseUrl: "https://api.minimax.io/v1", provider: "minimax" },
      allowedModels: ["minimax-m3.1-flash"],
      subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
      taskEstimation: {
        tokensPerWeeklyPercent: { claude: 100_000 },
      },
    }),
  )
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.config.taskEstimation?.tokensPerWeeklyPercent?.claude, 100_000)
  }
})

test("SRQ-QTP-035: computes weighted tokens, calibrates from quota-history segments, and applies config fallback", () => {
  const weighted = computeWeightedTokens(
    { tokensIn: 10_000, tokensOut: 2_000, cacheReadTokens: 100_000, cacheWriteTokens: 4_000 },
    DEFAULT_TOKEN_WEIGHTS,
  )
  // 10_000*1 + 2_000*4 + 100_000*0.1 + 4_000*1.25 = 33_000
  assert.equal(weighted, 33_000)

  const history: QuotaHistoryEntry[] = [
    {
      subscription: "minimax",
      label: "MiniMax",
      source: "live-api",
      readAt: "2026-12-31T10:00:00.000Z",
      recordedAt: "2026-12-31T10:00:00.000Z",
      windows: [
        {
          window: "week",
          model: "general",
          shareLeft: 0.80,
          resetAt: "2027-01-04T00:00:00.000Z",
        },
      ],
    },
    {
      subscription: "minimax",
      label: "MiniMax",
      source: "live-api",
      readAt: "2026-12-31T12:00:00.000Z",
      recordedAt: "2026-12-31T12:00:00.000Z",
      windows: [
        {
          window: "week",
          model: "general",
          shareLeft: 0.70,
          resetAt: "2027-01-04T00:00:00.000Z",
        },
      ],
    },
  ]

  const observations: StoredTaskObservation[] = [
    makeObs({
      subscription: "minimax",
      finishedAt: "2026-12-31T11:00:00.000Z",
      tokens: { tokensIn: 500_000, tokensOut: 125_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
  ]

  const rates = calibrateProviderRates(observations, history, {
    tokensPerWeeklyPercent: { minimax: 10_000, openai: 50_000 },
  })
  // Empirical quota-history drop = 10% for 1_000_000 weighted tokens => 100_000 tok/1%, overriding config bootstrap
  assert.equal(rates.get("minimax")?.status, "calibrated")
  assert.equal(rates.get("minimax")?.source, "quota-history")
  assert.equal(rates.get("minimax")?.tokensPerWeeklyPercent, 100_000)
  // Unobserved openai retains explicit config bootstrap
  assert.equal(rates.get("openai")?.status, "configured")
  assert.equal(rates.get("openai")?.tokensPerWeeklyPercent, 50_000)
})

test("SRQ-QTP-035 / WF-QTP-06: falls back cleanly across (taskClass,project) -> (taskClass) -> measuredWeeklyShare -> dual cold-start priors and fails closed on uncalibrated explicit tokens", () => {
  const rates = calibrateProviderRates([], [], {
    tokensPerWeeklyPercent: { claude: 100_000 },
  })

  // 1. Standalone size prior (no calibration on google) -> uses dual weeklyShare prior
  const standaloneSize = estimateTaskQuotaShare({
    query: { size: "M" },
    subscription: "google",
    observations: [],
    rates,
  })
  assert.equal(standaloneSize.source, "prior")
  assert.equal(standaloneSize.confidence, "low")
  assert.equal(standaloneSize.calibrationStatus, "prior_share")
  assert.equal(standaloneSize.estimatedWeeklyShare, DEFAULT_SIZE_PRIORS.M.weeklyShare)

  // 2. Calibrated/configured provider converts size prior weightedTokens via tokensPerWeeklyPercent
  const configuredSize = estimateTaskQuotaShare({
    query: { size: "M" },
    subscription: "claude",
    observations: [],
    rates,
  })
  assert.equal(configuredSize.source, "prior")
  assert.equal(configuredSize.calibrationStatus, "configured")
  // 400_000 / (100_000 * 100) = 0.04
  assert.equal(configuredSize.estimatedWeeklyShare, 0.04)

  // 3. Explicit --tokens on uncalibrated provider fails closed (calibrationStatus: "unknown")
  const uncalibratedTokens = estimateTaskQuotaShare({
    query: { estimatedTokens: 500_000 },
    subscription: "google",
    observations: [],
    rates,
  })
  assert.equal(uncalibratedTokens.calibrationStatus, "unknown")
  assert.equal(uncalibratedTokens.estimatedWeeklyShare, undefined)

  // 4. Direct measuredWeeklyShare observations work without squirrelevant token logs
  const shareOnlyObs: StoredTaskObservation[] = [0.02, 0.03, 0.04, 0.05, 0.08].map((share) =>
    makeObs({ taskClass: "audit", project: "reqcoon", measuredWeeklyShare: share }),
  )
  const directShareEst = estimateTaskQuotaShare({
    query: { taskClass: "audit", project: "reqcoon" },
    subscription: "google",
    observations: shareOnlyObs,
    rates,
  })
  assert.equal(directShareEst.source, "observed")
  assert.equal(directShareEst.confidence, "medium")
  assert.equal(directShareEst.calibrationStatus, "share_direct")
  assert.equal(directShareEst.estimatedWeeklyShare, 0.05)

  // 5. Project-scoped vs class-wide observed token estimation
  const tokenObs: StoredTaskObservation[] = [
    ...[100_000, 200_000, 300_000, 400_000, 500_000].map((tok) =>
      makeObs({
        taskClass: "feature",
        project: "quotapus",
        tokens: { tokensIn: tok, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    ),
    ...[1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000].map((tok) =>
      makeObs({
        taskClass: "feature",
        project: "other",
        tokens: { tokensIn: tok, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    ),
  ]
  const scopedEst = estimateTaskQuotaShare({
    query: { taskClass: "feature", project: "quotapus" },
    subscription: "claude",
    observations: tokenObs,
    rates,
  })
  assert.equal(scopedEst.source, "observed")
  assert.equal(scopedEst.estimatedWeightedTokens, 400_000)
  assert.equal(scopedEst.estimatedWeeklyShare, 0.04)

  // Unseen project falls back to class-wide bucket
  const classFallback = estimateTaskQuotaShare({
    query: { taskClass: "feature", project: "new-proj" },
    subscription: "claude",
    observations: tokenObs,
    rates,
  })
  assert.equal(classFallback.source, "observed")
  assert.equal(classFallback.sampleCount, 10)
})
