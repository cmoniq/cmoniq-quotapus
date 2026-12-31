/**
 * The tests of the calls of the tools and of the errors of the provider (WF-QTP-01).
 *
 * Every test runs against the local stand-in of the provider: no test calls a real model
 * and no test spends a token of the subscription (the chain of PLAN-10 forbids both before
 * the question of step 6 is answered).
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildConfig, buildConfigFor, call, KEY, readArchiveLines, startServer, useScratchLogger } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

describe("the calls of the tools", () => {
  it("answers with the answer of the provider and logs one structured cmon-logging line (SRQ-QTP-001, SRQ-QTP-004, SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const config = buildConfigFor(address)
    const { server, port } = await startServer(config)

    const answer = await call(port, {
      caller: "reqoncile",
      model: "minimax-m3.1-flash",
      messages: [{ role: "user", content: "audit this" }],
    })

    assert.equal(answer.status, 200)
    assert.equal(answer.body.choices[0].message.content, "the answer of the stand-in")
    assert.equal(standIn.requests[0]?.body.model, "minimax-m3.1-flash")
    assert.equal(standIn.requests[0]?.authorization, `Bearer ${KEY}`)
    assert.equal(JSON.stringify(answer.body).includes(KEY), false)

    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const callLine = lines.find((line) => line.includes("quotapus.call.answered"))
    assert.ok(callLine, `expected quotapus.call.answered line in:\n${lines.join("\n")}`)
    assert.match(callLine, /caller=reqoncile/)
    assert.match(callLine, /model=minimax-m3\.1-flash/)
    assert.match(callLine, /prompt_tokens=11/)
    assert.match(callLine, /completion_tokens=7/)
    assert.match(callLine, /status=200/)
    assert.match(callLine, /duration_ms=\d+/)
    assert.equal(lines.join("\n").includes(KEY), false)
  })

  it("records omitted provider token counts as unknown (null) rather than 0 (UC-QTP-001, SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    standIn.includeUsage = false
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "reqoncile",
      model: "minimax-m3.1-flash",
      messages: [{ role: "user", content: "audit without usage" }],
    })

    assert.equal(answer.status, 200)
    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const callLine = lines.find((line) => line.includes("quotapus.call.answered"))
    assert.ok(callLine, `expected quotapus.call.answered line in:\n${lines.join("\n")}`)
    assert.match(callLine, /prompt_tokens=null/)
    assert.match(callLine, /completion_tokens=null/)
  })

  it("refuses a disallowed or missing model without calling the provider and logs the refusal (SRQ-QTP-001, SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const disallowed = await call(port, {
      caller: "reqoncile",
      model: "unconfigured-model",
      messages: [{}],
    })
    assert.equal(disallowed.status, 400)
    assert.equal(disallowed.body.error.kind, "refused")
    assert.equal(disallowed.body.error.reason, "model_not_allowed")
    assert.equal(standIn.calls, 0)

    const missing = await call(port, { caller: "reqoncile", messages: [{}] })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error.reason, "model_not_allowed")
    assert.equal(standIn.calls, 0)

    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const refusedLine = lines.find((line) => line.includes("quotapus.call.refused") && line.includes("unconfigured-model"))
    assert.ok(refusedLine, `expected quotapus.call.refused line in:\n${lines.join("\n")}`)
    assert.match(refusedLine, /caller=reqoncile/)
    assert.match(refusedLine, /status=400/)
    assert.match(refusedLine, /reason=.*model_not_allowed/)
    assert.match(refusedLine, /duration_ms=\d+/)
  })

  it("accepts any caller label without a knownTools whitelist (SRQ-QTP-001)", async () => {
    useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "new-batch-runner",
      model: "MiniMax-M4",
      messages: [{ role: "user", content: "ping" }],
    })

    assert.equal(answer.status, 200)
    assert.equal(standIn.requests[0]?.body.model, "MiniMax-M4")

    await server.close()
    await standIn.stop()
  })

  it("refuses a request that carries tools (SRQ-QTP-001)", async () => {
    useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "reqoncile",
      model: "minimax-m3.1-flash",
      messages: [{}],
      tools: [{ type: "function" }],
    })

    assert.equal(answer.status, 400)
    assert.equal(answer.body.error.reason, "tools_not_supported")
    assert.equal(standIn.calls, 0)

    await server.close()
    await standIn.stop()
  })
})

describe("the errors of the provider", () => {
  it("answers a reached limit with limit_reached and the status 429 (SRQ-QTP-003)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "limit"
    const config = buildConfigFor(address)
    const { server, port } = await startServer(config)

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.status, 429)
    assert.equal(answer.body.error.kind, "limit_reached")

    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    assert.ok(lines.some((line) => line.includes("quotapus.call.failed") && line.includes("status=429")))
  })

  it("answers the code 2056 inside an HTTP 200 with limit_reached (SRQ-QTP-003)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "limit_inside_200"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.status, 429)
    assert.equal(answer.body.error.kind, "limit_reached")
    assert.equal(answer.body.error.resetAt, standIn.resetAt)

    await server.close()
    await standIn.stop()
  })

  it("names the time of the reset when the provider names it (SRQ-QTP-003)", async () => {
    // The provider of a reached limit may name the time of the next reset (SRQ-QTP-003).
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "limit"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "limit_reached")
    assert.equal(answer.body.error.resetAt, standIn.resetAt)

    await server.close()
    await standIn.stop()
  })

  it("answers a refused key with upstream_refused (SRQ-QTP-003, SRQ-QTP-004)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "refused"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "upstream_refused")
    assert.equal(JSON.stringify(answer.body).includes(KEY), false)

    await server.close()
    await standIn.stop()
  })

  it("answers a provider that cannot be reached with upstream_unreachable (SRQ-QTP-003)", async () => {
    // The port of the stand-in is closed before the call: nobody answers there.
    const standIn = new StandInProvider()
    const address = await standIn.start()
    await standIn.stop()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "upstream_unreachable")
    assert.equal(answer.status, 502)

    await server.close()
  })

  it("names the code and the text of the provider when it refuses inside an answer of 200 (SRQ-QTP-003)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "error_inside_200"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "bad_upstream_answer")
    assert.match(answer.body.error.message, /2013/)
    assert.match(answer.body.error.message, /invalid params, unknown model/)

    await server.close()
    await standIn.stop()
  })

  it("answers an answer that follows no protocol with bad_upstream_answer (SRQ-QTP-003)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "garbage"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "bad_upstream_answer")

    await server.close()
    await standIn.stop()
  })

  it("records the reason of the provider for a failed call (SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "server_error"
    const config = buildConfigFor(address)
    const { server, port } = await startServer(config)

    const answer = await call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })

    assert.equal(answer.body.error.kind, "upstream_unreachable")

    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const failLine = lines.find((line) => line.includes("quotapus.call.failed"))
    assert.ok(failLine, `expected quotapus.call.failed in:\n${lines.join("\n")}`)
    assert.match(failLine, /status=502/)
    assert.match(failLine, /500/)
    assert.match(failLine, /the provider is busy/)
    assert.equal(lines.join("\n").includes(KEY), false)
  })
})

describe("the calls that take their time", () => {
  it("answers a call that lasts longer than a minute (SRQ-QTP-003)", async (t) => {
    // A model can need longer than a minute for its answer, so quotapus has to wait for
    // the answer as long as its configuration says. Fake timers advance 61s deterministically
    // over a real loopback SSE stream without sleeping a real wall-clock minute.
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "stream"
    standIn.answerInMs = 61_000
    const config = buildConfig({
      upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 120 },
    })
    const { server, port } = await startServer(config)
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
    try {
      const startedAt = Date.now()
      const pending = call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })
      // Wait for real loopback HTTP request + initial SSE chunks to arm the stand-in timer.
      while (standIn.calls === 0) {
        await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      }
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      t.mock.timers.tick(61_000)
      const answer = await pending
      const elapsedMs = Date.now() - startedAt

      assert.equal(answer.status, 200)
      assert.equal(answer.body.choices[0].message.content, "the answer of the stand-in")
      assert.equal(answer.body.choices[0].message.reasoning_content, "the reasoning of the stand-in")
      assert.equal(elapsedMs >= 61_000, true)
    } finally {
      t.mock.timers.reset()
      await server.close()
      await standIn.stop()
    }
  })

  it("cuts a call that passes the time limit of the configuration (SRQ-QTP-003)", async (t) => {
    // The time limit of the configuration covers the reading of the answer of the
    // provider: a provider that keeps writing past the limit ends with the error that
    // names the limit.
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "stream"
    standIn.answerInMs = 30_000
    const config = buildConfig({
      upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
    })
    const { server, port } = await startServer(config)
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
    try {
      const pending = call(port, { caller: "reqoncile", model: "minimax-m3.1-flash", messages: [{}] })
      while (standIn.calls === 0) {
        await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      }
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      t.mock.timers.tick(5_000)
      const answer = await pending

      assert.equal(answer.status, 502)
      assert.equal(answer.body.error.kind, "upstream_unreachable")
      assert.match(answer.body.error.message, /time limit of 5 seconds/)
    } finally {
      t.mock.timers.reset()
      await server.close()
      await standIn.stop()
    }
  })
})
