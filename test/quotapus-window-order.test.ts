/**
 * Tests for the explicit `windowOrder` option on subscription batch rooms (SRQ-QTP-012, SRQ-QTP-007, WF-QTP-05).
 */

import assert from "node:assert/strict"
import { test } from "node:test"
import { parseConfig } from "../src/config.js"

function configWithBatchRoom(batchRoom: Record<string, unknown>): string {
  return JSON.stringify({
    port: 8791,
    upstream: {
      baseUrl: "https://api.minimax.io/v1",
      provider: "minimax",
      timeoutSeconds: 120,
    },
    allowedModels: ["minimax-m3.1-flash"],
    subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
    batchRooms: { minimax: batchRoom },
  })
}

test("batchRooms accepts latest-first, earliest-first, and immediate and defaults omitted windowOrder to latest-first", () => {
  const omitted = parseConfig(configWithBatchRoom({ fiveHourMax: 0.2, room: "general" }))
  assert.equal(omitted.ok, true)
  if (!omitted.ok) return
  assert.equal((omitted.config.batchRooms.minimax as { windowOrder?: string })?.windowOrder, "latest-first")

  for (const mode of ["latest-first", "earliest-first", "immediate"] as const) {
    const parsed = parseConfig(
      configWithBatchRoom({ fiveHourMax: 0.2, room: "general", windowOrder: mode }),
    )
    assert.equal(parsed.ok, true, `mode ${mode} should parse`)
    if (!parsed.ok) return
    assert.equal((parsed.config.batchRooms.minimax as { windowOrder?: string })?.windowOrder, mode)
  }
})

test("batchRooms refuses invalid windowOrder values naming subscription, field, value, and allowed values", () => {
  for (const bad of ["bogus", "", 42, null]) {
    const parsed = parseConfig(
      configWithBatchRoom({ fiveHourMax: 0.2, room: "general", windowOrder: bad }),
    )
    assert.equal(parsed.ok, false, `invalid windowOrder ${JSON.stringify(bad)} must be refused`)
    if (parsed.ok) return
    assert.match(parsed.reason, /minimax/)
    assert.match(parsed.reason, /windowOrder/)
    assert.match(parsed.reason, /latest-first/)
    assert.match(parsed.reason, /earliest-first/)
    assert.match(parsed.reason, /immediate/)
  }
})
