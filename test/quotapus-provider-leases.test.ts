/**
 * Tests for per-subscription exclusive provider run leases (`POST/GET/DELETE /v1/leases/*`)
 * including atomicity, 409 conflicts, TTL bounds, token-verified renew/release, auto-expiry,
 * and persistence across server restarts (SRQ-QTP-033, WF-QTP-04).
 */

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { parseConfig } from "../src/config.js"
import {
  DEFAULT_MAX_LEASE_TTL_SECONDS,
  DEFAULT_MIN_LEASE_TTL_SECONDS,
  acquireProviderLease,
  providerLeasesPath,
  readActiveProviderLeases,
  releaseProviderLease,
  renewProviderLease,
} from "../src/provider-lease-store.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfig, KEY } from "./helpers.js"

const TEST_TOKEN = ["provider", "lease", "token", "0123456789"].join("-")

describe("SRQ-QTP-033: provider run lease store and config bounds", () => {
  it("enforces bounds, writes mode 0600 without plaintext token on disk, expires cleanly, and checks tokens", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-lease-store-"))
    const t0 = new Date("2026-12-28T21:00:00.000Z")

    try {
      // Invalid inputs refused cleanly.
      assert.equal(
        acquireProviderLease(stateDir, { subscription: "BAD!", holder: "supervisor", ttlSeconds: 60 }, { now: t0 }).ok,
        false,
      )
      assert.equal(
        acquireProviderLease(stateDir, { subscription: "claude", holder: "   ", ttlSeconds: 60 }, { now: t0 }).ok,
        false,
      )
      assert.equal(
        acquireProviderLease(
          stateDir,
          { subscription: "claude", holder: "supervisor", ttlSeconds: DEFAULT_MIN_LEASE_TTL_SECONDS - 1 },
          { now: t0 },
        ).ok,
        false,
      )
      assert.equal(
        acquireProviderLease(
          stateDir,
          { subscription: "claude", holder: "supervisor", ttlSeconds: DEFAULT_MAX_LEASE_TTL_SECONDS + 1 },
          { now: t0 },
        ).ok,
        false,
      )

      // Acquire lease for claude.
      const acquired = acquireProviderLease(
        stateDir,
        { subscription: "claude", holder: "supervisor-agent", ttlSeconds: 120 },
        { now: t0 },
      )
      assert.equal(acquired.ok, true)
      if (!acquired.ok) return
      assert.ok(acquired.lease.leaseToken.length >= 32)
      assert.equal(acquired.lease.expiresAt, "2026-12-28T21:02:00.000Z")

      // Persisted file is mode 0600 and does NOT store plaintext leaseToken.
      const leaseFile = providerLeasesPath(stateDir)
      assert.equal(statSync(leaseFile).mode & 0o777, 0o600)
      assert.equal(readFileSync(leaseFile, "utf8").includes(acquired.lease.leaseToken), false)

      // Concurrent acquire for same subscription fails with conflict naming holder & expiresAt.
      const conflict = acquireProviderLease(
        stateDir,
        { subscription: "claude", holder: "reply-worker", ttlSeconds: 60 },
        { now: new Date(t0.getTime() + 10_000) },
      )
      assert.equal(conflict.ok, false)
      if (!conflict.ok) {
        assert.equal(conflict.kind, "conflict")
        assert.equal(conflict.holder, "supervisor-agent")
        assert.equal(conflict.expiresAt, "2026-12-28T21:02:00.000Z")
      }

      // Independent subscription ("google") can be leased simultaneously.
      const googleLease = acquireProviderLease(
        stateDir,
        { subscription: "google", holder: "taskybara", ttlSeconds: 60 },
        { now: t0 },
      )
      assert.equal(googleLease.ok, true)

      // Wrong token cannot renew or release.
      const badRenew = renewProviderLease(
        stateDir,
        { subscription: "claude", leaseToken: "wrong-token", ttlSeconds: 180 },
        { now: new Date(t0.getTime() + 30_000) },
      )
      assert.equal(badRenew.ok, false)
      if (!badRenew.ok) assert.equal(badRenew.kind, "token_mismatch")

      const badRelease = releaseProviderLease(
        stateDir,
        { subscription: "claude", leaseToken: "wrong-token" },
        { now: new Date(t0.getTime() + 30_000) },
      )
      assert.equal(badRelease.ok, false)
      if (!badRelease.ok) assert.equal(badRelease.kind, "token_mismatch")

      // Matching token renews and extends expiresAt.
      const tRenew = new Date(t0.getTime() + 60_000)
      const renewed = renewProviderLease(
        stateDir,
        { subscription: "claude", leaseToken: acquired.lease.leaseToken, ttlSeconds: 180 },
        { now: tRenew },
      )
      assert.equal(renewed.ok, true)
      if (renewed.ok) {
        assert.equal(renewed.lease.expiresAt, "2026-12-28T21:04:00.000Z")
      }

      // After expiry, lease automatically clears and another caller can acquire.
      const tAfterExpiry = new Date("2026-12-28T21:04:01.000Z")
      assert.equal(readActiveProviderLeases(stateDir, tAfterExpiry).length, 0)
      const reacquired = acquireProviderLease(
        stateDir,
        { subscription: "claude", holder: "reply-worker", ttlSeconds: 60 },
        { now: tAfterExpiry },
      )
      assert.equal(reacquired.ok, true)
      if (!reacquired.ok) return

      // Matching token releases cleanly.
      const released = releaseProviderLease(
        stateDir,
        { subscription: "claude", leaseToken: reacquired.lease.leaseToken },
        { now: tAfterExpiry },
      )
      assert.equal(released.ok, true)
      assert.equal(readActiveProviderLeases(stateDir, tAfterExpiry).length, 0)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("validates optional providerLeases TTL bounds in config.json", () => {
    const valid = parseConfig(
      JSON.stringify({
        port: 8791,
        upstream: { baseUrl: "http://127.0.0.1:9/v1", provider: "minimax" },
        allowedModels: ["minimax-m3.1-flash"],
        subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
        providerLeases: { minTtlSeconds: 5, maxTtlSeconds: 900 },
      }),
    )
    assert.equal(valid.ok, true)
    if (valid.ok) {
      assert.deepEqual(valid.config.providerLeases, { minTtlSeconds: 5, maxTtlSeconds: 900 })
    }

    for (const badBounds of [
      "nope",
      { minTtlSeconds: 0 },
      { maxTtlSeconds: -1 },
      { minTtlSeconds: 600, maxTtlSeconds: 300 },
      { unknownKey: 10 },
    ]) {
      const invalid = parseConfig(
        JSON.stringify({
          port: 8791,
          upstream: { baseUrl: "http://127.0.0.1:9/v1", provider: "minimax" },
          allowedModels: ["minimax-m3.1-flash"],
          subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
          providerLeases: badBounds,
        }),
      )
      assert.equal(invalid.ok, false, `expected refusal for ${JSON.stringify(badBounds)}`)
    }
  })
})

describe("SRQ-QTP-033: HTTP /v1/leases routes, concurrency, and restart persistence", () => {
  it("handles concurrent acquire, 409 conflicts, 400 validation, 403 token mismatch, expiry, and server restart", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-lease-http-"))
    let now = new Date("2026-12-28T22:00:00.000Z")
    const config = buildConfig({ providerLeases: { minTtlSeconds: 5, maxTtlSeconds: 600 } })
    const startLeaseServer = async (): Promise<{ server: QuotapusServer; port: number; baseUrl: string }> => {
      const server = new QuotapusServer({
        config: () => config,
        providerKey: () => KEY,
        apiToken: TEST_TOKEN,
        stateDir: () => stateDir,
        now: () => now,
      })
      const port = await server.listen(0, "127.0.0.1")
      return { server, port, baseUrl: `http://127.0.0.1:${port}` }
    }

    const authHeaders = {
      authorization: `Bearer ${TEST_TOKEN}`,
      "content-type": "application/json",
    }

    let first = await startLeaseServer()
    try {
      // Unauthenticated request refused with 401.
      const unauth = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ holder: "supervisor", ttlSeconds: 60 }),
      })
      assert.equal(unauth.status, 401)

      // Validation errors -> 400.
      const badSub = await fetch(`${first.baseUrl}/v1/leases/BAD!`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "supervisor", ttlSeconds: 60 }),
      })
      assert.equal(badSub.status, 400)

      const emptyHolder = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "", ttlSeconds: 60 }),
      })
      assert.equal(emptyHolder.status, 400)

      const lowTtl = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "supervisor", ttlSeconds: 2 }),
      })
      assert.equal(lowTtl.status, 400)

      const highTtl = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "supervisor", ttlSeconds: 601 }),
      })
      assert.equal(highTtl.status, 400)

      // Concurrent acquire for "claude": exactly one 201 and one 409 naming active holder and expiresAt.
      const [resA, resB] = await Promise.all([
        fetch(`${first.baseUrl}/v1/leases/claude`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ holder: "supervisor-agent", ttlSeconds: 120 }),
        }),
        fetch(`${first.baseUrl}/v1/leases/claude`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ holder: "host-reply-worker", ttlSeconds: 120 }),
        }),
      ])
      const statuses = [resA.status, resB.status].sort()
      assert.deepEqual(statuses, [201, 409])
      const winnerRes = resA.status === 201 ? resA : resB
      const loserRes = resA.status === 409 ? resA : resB
      const winnerBody = (await winnerRes.json()) as {
        lease: { subscription: string; holder: string; leaseToken: string; expiresAt: string }
      }
      const loserBody = (await loserRes.json()) as {
        error: { kind: string; holder: string; expiresAt: string; message: string }
      }
      assert.equal(loserBody.error.holder, winnerBody.lease.holder)
      assert.equal(loserBody.error.expiresAt, winnerBody.lease.expiresAt)
      assert.equal(JSON.stringify(loserBody).includes(winnerBody.lease.leaseToken), false)

      // GET /v1/leases lists active lease WITHOUT exposing leaseToken.
      const listRes = await fetch(`${first.baseUrl}/v1/leases`, { headers: authHeaders })
      assert.equal(listRes.status, 200)
      const listText = await listRes.text()
      assert.equal(listText.includes(winnerBody.lease.holder), true)
      assert.equal(listText.includes(winnerBody.lease.leaseToken), false)

      // Restart quotapus server pointing at the same stateDir: active lease MUST survive restart!
      await first.server.close()
      first = await startLeaseServer()

      // After restart, another caller still gets 409 naming original holder & expiresAt.
      const afterRestartConflict = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "taskybara", ttlSeconds: 60 }),
      })
      assert.equal(afterRestartConflict.status, 409)
      const restartConflictBody = (await afterRestartConflict.json()) as {
        error: { holder: string; expiresAt: string }
      }
      assert.equal(restartConflictBody.error.holder, winnerBody.lease.holder)
      assert.equal(restartConflictBody.error.expiresAt, winnerBody.lease.expiresAt)

      // Wrong token cannot renew or release (403).
      const wrongRenew = await fetch(`${first.baseUrl}/v1/leases/claude/renew`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseToken: "forged-token", ttlSeconds: 120 }),
      })
      assert.equal(wrongRenew.status, 403)

      const wrongRelease = await fetch(`${first.baseUrl}/v1/leases/claude/release`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseToken: "forged-token" }),
      })
      assert.equal(wrongRelease.status, 403)

      // Correct token renews after restart, then releases cleanly.
      now = new Date(now.getTime() + 30_000)
      const okRenew = await fetch(`${first.baseUrl}/v1/leases/claude/renew`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseToken: winnerBody.lease.leaseToken, ttlSeconds: 180 }),
      })
      assert.equal(okRenew.status, 200)

      const okRelease = await fetch(`${first.baseUrl}/v1/leases/claude/release`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseToken: winnerBody.lease.leaseToken }),
      })
      assert.equal(okRelease.status, 200)

      // Subscription is now free to acquire again.
      const reacquire = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "taskybara", ttlSeconds: 30 }),
      })
      assert.equal(reacquire.status, 201)

      // Advance past TTL -> lease expires automatically and new caller acquires cleanly via /acquire, inspects via GET, and releases via DELETE + header.
      now = new Date(now.getTime() + 31_000)
      const afterExpire = await fetch(`${first.baseUrl}/v1/leases/claude/acquire`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ holder: "supervisor-agent", ttlSeconds: 60 }),
      })
      assert.equal(afterExpire.status, 201)
      const acquiredAfterExpire = (await afterExpire.json()) as { lease: { leaseToken: string } }

      const getSingle = await fetch(`${first.baseUrl}/v1/leases/claude`, { headers: authHeaders })
      assert.equal(getSingle.status, 200)
      const singleText = await getSingle.text()
      assert.equal(singleText.includes("supervisor-agent"), true)
      assert.equal(singleText.includes(acquiredAfterExpire.lease.leaseToken), false)

      const delRelease = await fetch(`${first.baseUrl}/v1/leases/claude`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${TEST_TOKEN}`,
          "x-lease-token": acquiredAfterExpire.lease.leaseToken,
        },
      })
      assert.equal(delRelease.status, 200)
      const afterDeleteGet = await fetch(`${first.baseUrl}/v1/leases/claude`, { headers: authHeaders })
      assert.equal(afterDeleteGet.status, 404)
    } finally {
      await first.server.close()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
