/**
 * Tests for the route and the command line that answer the advice of quotapus
 * (SRQ-QTP-024), and for the refusal of the server to open an unauthenticated server on a
 * non-loopback address (SRQ-QTP-018).
 *
 * The ranking of the advice itself lives in `quotapus-advise.test.ts`.
 */

import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createScheduleRouteHandler } from "../src/schedule-routes.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfig, buildConfigFor, call, KEY, runCli, scratch, startServer } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

describe("GET /v1/advise and quotapus advise CLI (SRQ-QTP-024)", () => {
  it("enforces bearer auth, rejects bad query params/methods, and serves ranked pools without leaking keys", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-advise-http-"))
    const bearerFixture = ["advise", "fixture", "bearer", "0123456789"].join("-")
    const now = new Date()
    const config = buildConfigFor(address)
    const server = new QuotapusServer({
      config: () => config,
      providerKey: () => KEY,
      subscriptionKey: () => KEY,
      apiToken: bearerFixture,
      stateDir: () => stateDir,
      now: () => now,
      extraRoute: createScheduleRouteHandler({
        stateDir: () => stateDir,
        onScheduleChange: () => {},
        now: () => now,
      }),
    })
    const port = await server.listen(0)

    try {
      // Unauthenticated request refused with 401.
      const unauth = await fetch(`http://127.0.0.1:${port}/v1/advise`)
      assert.equal(unauth.status, 401)

      // Push a Claude snapshot resetting in 24h with 60% weekly room left.
      const pushClaude = await fetch(`http://127.0.0.1:${port}/v1/limits/claude`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${bearerFixture}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "claude-statusline",
          readAt: now.toISOString(),
          windows: [
            { model: "general", window: "5h", shareLeft: 0.7, resetAt: new Date(now.getTime() + 2 * 3_600_000).toISOString() },
            { model: "general", window: "week", shareLeft: 0.6, resetAt: new Date(now.getTime() + 24 * 3_600_000).toISOString() },
          ],
        }),
      })
      assert.equal(pushClaude.status, 200)

      // Method refusal and query parameter refusals.
      const wrongMethod = await fetch(`http://127.0.0.1:${port}/v1/advise`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(wrongMethod.status, 405)

      const badParam = await fetch(`http://127.0.0.1:${port}/v1/advise?bogus=1`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badParam.status, 400)

      const badSub = await fetch(`http://127.0.0.1:${port}/v1/advise?subscription=BAD!`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badSub.status, 400)

      const badFlag = await fetch(`http://127.0.0.1:${port}/v1/advise?allPools=maybe`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(badFlag.status, 400)

      // Authenticated valid query.
      const ok = await fetch(`http://127.0.0.1:${port}/v1/advise`, {
        headers: { authorization: `Bearer ${bearerFixture}` },
      })
      assert.equal(ok.status, 200)
      const bodyText = await ok.text()
      assert.equal(bodyText.includes(KEY), false, "must never leak provider subscription key")
      const body = JSON.parse(bodyText) as {
        recommended: Array<{ subscription: string; pool: string; rank: number }>
        excluded: Array<{ subscription: string; pool?: string; kind: string }>
      }
      assert.ok(body.recommended.some((c) => c.subscription === "claude" && c.pool === "general"))
      assert.ok(body.recommended.some((c) => c.subscription === "minimax" && c.pool === "general"))
      assert.ok(body.excluded.some((e) => e.subscription === "minimax" && e.pool === "video" && e.kind === "media_pool"))

      // CLI end-to-end via remote env (advise text, advise --json, --all-pools, limits footer).
      const remoteEnv = {
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: bearerFixture,
      }
      const cliText = await runCli(["advise"], remoteEnv)
      assert.equal(cliText.code, 0, cliText.stderr)
      assert.match(cliText.stdout, /Recommended subscriptions for manual tasks right now:/)
      assert.match(cliText.stdout, /1\. /)
      assert.match(cliText.stdout, /Not recommended:/)
      assert.equal(cliText.stdout.includes(KEY), false)

      const cliAllPools = await runCli(["advise", "--all-pools", "--json"], remoteEnv)
      assert.equal(cliAllPools.code, 0, cliAllPools.stderr)
      const parsedAll = JSON.parse(cliAllPools.stdout) as {
        includeAllPools: boolean
        recommended: Array<{ subscription: string; pool: string }>
      }
      assert.equal(parsedAll.includeAllPools, true)
      assert.ok(parsedAll.recommended.some((c) => c.subscription === "minimax" && c.pool === "video"))

      const cliFiltered = await runCli(["advise", "--subscription", "claude", "--json"], remoteEnv)
      assert.equal(cliFiltered.code, 0, cliFiltered.stderr)
      const parsedFiltered = JSON.parse(cliFiltered.stdout) as {
        subscriptionFilter: string
        recommended: Array<{ subscription: string }>
      }
      assert.equal(parsedFiltered.subscriptionFilter, "claude")
      assert.deepEqual(parsedFiltered.recommended.map((c) => c.subscription), ["claude"])

      const cliLimits = await runCli(["limits"], remoteEnv)
      assert.equal(cliLimits.code, 0, cliLimits.stderr)
      assert.match(cliLimits.stdout, /Recommended now:/)

      // CLI validation refusals (exit code 2).
      const missingSub = await runCli(["advise", "--subscription"], remoteEnv)
      assert.equal(missingSub.code, 2)
      assert.match(missingSub.stderr, /^REFUSED:/)

      const invalidSub = await runCli(["advise", "--subscription", "INVALID!"], remoteEnv)
      assert.equal(invalidSub.code, 2)
      assert.match(invalidSub.stderr, /^REFUSED:/)
    } finally {
      await server.close()
      await standIn.stop()
    }
  })

  it("works against a local loopback server using --config", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })
    const configPath = join(scratch, "advise-local.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        port,
        upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
        allowedModels: ["minimax-m3.1-flash"],
        subscriptionKeys: { minimax: "env://UNUSED_TEST_KEY" },
      }),
    )

    try {
      const answer = await call(port, undefined, "/v1/advise")
      assert.equal(answer.status, 200)
      assert.equal(answer.body.recommended[0].subscription, "minimax")
      assert.equal(answer.body.recommended[0].pool, "general")

      const cli = await runCli(["advise", "--config", configPath, "--json"], {
        QUOTAPUS_REMOTE_URL: "",
        QUOTAPUS_API_TOKEN: "",
      })
      assert.equal(cli.code, 0, cli.stderr)
      const parsed = JSON.parse(cli.stdout) as { recommended: Array<{ subscription: string; pool: string }> }
      assert.equal(parsed.recommended[0]?.subscription, "minimax")
      assert.equal(parsed.recommended[0]?.pool, "general")
    } finally {
      await server.close()
      await standIn.stop()
    }
  })
})

describe("QuotapusServer.listen refuses an unauthenticated non-loopback bind (SRQ-QTP-018)", () => {
  it("refuses a non-loopback bind without a token and with a token that is too short", async () => {
    const withoutToken = new QuotapusServer({ config: () => buildConfig(), providerKey: () => KEY })
    await assert.rejects(
      () => withoutToken.listen(0, "0.0.0.0"),
      (error: Error) => {
        assert.match(error.message, /non-loopback bind host "0\.0\.0\.0"/)
        assert.match(error.message, /unauthenticated server/)
        return true
      },
    )

    const shortToken = new QuotapusServer({
      config: () => buildConfig(),
      providerKey: () => KEY,
      apiToken: "too-short",
    })
    await assert.rejects(
      () => shortToken.listen(0, "0.0.0.0"),
      (error: Error) => {
        assert.match(error.message, /too short/)
        assert.doesNotMatch(error.message, /too-short/, "must never leak the token value")
        return true
      },
    )
  })

  it("refuses a token that is too short on loopback and serves loopback without a token", async () => {
    const shortToken = new QuotapusServer({
      config: () => buildConfig(),
      providerKey: () => KEY,
      apiToken: "short",
    })
    await assert.rejects(() => shortToken.listen(0), /too short/)

    const server = new QuotapusServer({ config: () => buildConfig(), providerKey: () => KEY })
    const port = await server.listen(0)
    try {
      assert.match(server.address ?? "", /^127\.0\.0\.1:/)
      const health = await fetch(`http://127.0.0.1:${port}/health`)
      assert.equal(health.status, 200)
    } finally {
      await server.close()
    }
  })

  it("lets a non-loopback bind with a valid token pass the refusal", async () => {
    const server = new QuotapusServer({
      config: () => buildConfig(),
      providerKey: () => KEY,
      apiToken: ["invented", "bind", "token", "0123456789"].join("-"),
    })
    // The address belongs to no machine: the refusal is the one of the system, and the
    // refusal of the guard did not happen.
    const error = await server.listen(0, "203.0.113.7").then(
      () => undefined,
      (reason: unknown) => reason,
    )
    assert.ok(error instanceof Error, "the address is not bound by this machine")
    assert.doesNotMatch(error.message, /apiToken/)
    assert.match(error.message, /EADDRNOTAVAIL|EACCES|ENETUNREACH|EADDRNOTSUPP/)
  })
})
