/**
 * The tests of the service and of the key of the subscription.
 *
 * Every test runs against the local stand-in of the provider: no test calls a real model
 * and no test spends a token of the subscription (the chain of PLAN-10 forbids both before
 * the question of step 6 is answered).
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { ConfigHolder, parseConfig } from "../src/config.js"
import { createSecretReader, SecretError } from "../src/secrets.js"
import { QuotapusServer } from "../src/server.js"
import { buildConfig, call, KEY, scratch, startServer, waitFor } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

/** The built command of the tool: the tests ask it what it would do (SRQ-QTP-007). */
const CLI = join(import.meta.dirname, "..", "src", "cli.js")

describe("the service", () => {
  it("answers the question whether it runs (SRQ-QTP-009)", async () => {
    const { server, port } = await startServer(buildConfig())

    const answer = await call(port, undefined, "/health")

    assert.equal(answer.status, 200)
    assert.equal(answer.body.status, "ok")
    assert.equal(answer.body.service, "quotapus")

    await server.close()
  })

  it("listens on the loopback interface only (SRQ-QTP-005)", async () => {
    // A server that binds 127.0.0.1 is not reachable from another machine (SRQ-QTP-005).
    const { server } = await startServer(buildConfig())

    assert.equal(server.address?.startsWith("127.0.0.1:"), true)

    await server.close()
  })

  it("answers the question which models it serves (SRQ-QTP-013)", async () => {
    const { server, port } = await startServer(buildConfig())

    const answer = await call(port, undefined, "/v1/models")

    assert.equal(answer.status, 200)
    assert.equal(answer.body.object, "list")
    // The answer holds the models of the configuration that serves now.
    assert.deepEqual(answer.body.data, [
      { id: "minimax-m3.1-flash", object: "model", owned_by: "quotapus" },
      { id: "MiniMax-M4", object: "model", owned_by: "quotapus" },
    ])

    await server.close()
  })

  it("answers the changed models after a change of the configuration (SRQ-QTP-013)", async () => {
    const configPath = join(scratch, "models.json")
    const write = (allowedModels: string[]): void => {
      writeFileSync(
        configPath,
        JSON.stringify({
          port: 8791,
          upstream: { baseUrl: "http://127.0.0.1:1/v1", provider: "minimax", timeoutSeconds: 5 },
          allowedModels,
          subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
        }),
      )
    }
    write(["minimax-m3.1-flash"])
    const loaded = parseConfig(readFileSync(configPath, "utf8"))
    assert.equal(loaded.ok, true)
    if (!loaded.ok) return

    // The registry of the tools of the machine stays as it is: the holder of the
    // configuration writes its entry into the scratch directory of the test.
    const registryOfTheTest = join(scratch, "cmoniq-tools.json")
    const registryBefore = process.env.CMONIQ_TOOLS_FILE
    process.env.CMONIQ_TOOLS_FILE = registryOfTheTest
    const holder = new ConfigHolder(configPath, loaded.config)
    holder.start(() => {})
    const server = new QuotapusServer({ config: () => holder.config, providerKey: () => KEY })
    const port = await server.listen(0)

    try {
      const before = await call(port, undefined, "/v1/models")
      assert.deepEqual(
        before.body.data.map((entry: { id: string }) => entry.id),
        ["minimax-m3.1-flash"],
      )

      write(["MiniMax-M4", "minimax-m3.1-flash"])
      assert.equal(await waitFor(() => holder.config.allowedModels.includes("MiniMax-M4")), true)

      const after = await call(port, undefined, "/v1/models")
      assert.deepEqual(
        after.body.data.map((entry: { id: string }) => entry.id),
        ["MiniMax-M4", "minimax-m3.1-flash"],
      )
    } finally {
      holder.stop()
      await server.close()
      if (registryBefore === undefined) delete process.env.CMONIQ_TOOLS_FILE
      else process.env.CMONIQ_TOOLS_FILE = registryBefore
    }
  })

  it("takes a changed configuration for the next request (SRQ-QTP-010, SRQ-QTP-007)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const configPath = join(scratch, "reload.json")
    const write = (allowedModels: string[]): void => {
      writeFileSync(
        configPath,
        JSON.stringify({
          port: 8791,
          upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
          allowedModels,
          subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
        }),
      )
    }
    write(["minimax-m3.1-flash"])
    const loaded = parseConfig(readFileSync(configPath, "utf8"))
    assert.equal(loaded.ok, true)
    if (!loaded.ok) return

    const holder = new ConfigHolder(configPath, loaded.config)
    const refusals: string[] = []
    holder.start((result) => {
      if (!result.ok) refusals.push(result.reason)
    })
    const server = new QuotapusServer({ config: () => holder.config, providerKey: () => KEY })
    const port = await server.listen(0)

    const before = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
    assert.equal(before.status, 400)

    write(["minimax-m3.1-flash", "MiniMax-M4"])
    assert.equal(await waitFor(() => holder.config.allowedModels.includes("MiniMax-M4")), true)
    const after = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
    assert.equal(after.status, 200)
    assert.equal(standIn.requests[0]?.body.model, "MiniMax-M4")

    // A configuration that cannot be loaded keeps the previous one serving.
    writeFileSync(configPath, "{ this is not json")
    assert.equal(await waitFor(() => refusals.length > 0), true)
    const stillWorking = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
    assert.equal(stillWorking.status, 200)

    holder.stop()
    await server.close()
    await standIn.stop()
  })

  it("refuses a configuration that is not valid (SRQ-QTP-007)", () => {
    const refused = parseConfig("{ not json")
    assert.equal(refused.ok, false)
    assert.equal(refused.ok === false && refused.reason.includes("JSON"), true)

    const noPort = parseConfig(
      JSON.stringify({ upstream: { baseUrl: "https://x/v1", provider: "minimax" } }),
    )
    assert.equal(noPort.ok, false)

    const noModels = parseConfig(
      JSON.stringify({
        port: 8791,
        upstream: { baseUrl: "https://x/v1", provider: "minimax" },
        allowedModels: [],
        subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
      }),
    )
    assert.equal(noModels.ok, false)
    assert.equal(noModels.ok === false && noModels.reason.includes("allowed models"), true)
  })
})

describe("the start of the process", () => {
  it("refuses to start with a configuration that cannot be loaded (SRQ-QTP-007)", () => {
    // At a start, a refused configuration stops quotapus and names the reason
    // (SRQ-QTP-007).
    const configPath = join(scratch, "broken.json")
    writeFileSync(configPath, "{ not json")

    const refused = spawnSync("node", [CLI, "check", "--config", configPath], { encoding: "utf8" })

    assert.equal(refused.status, 1)
    // The refusal carries its verdict, its cause with the values that caused it and its
    // way out.
    assert.match(refused.stderr, /^REFUSED:/m)
    assert.equal(refused.stderr.includes("does not start with that configuration"), true)
    assert.equal(refused.stderr.includes("JSON"), true)
    assert.equal(refused.stderr.includes("The way out:"), true)
  })

  it("refuses to start with a key that cannot be read (SRQ-QTP-007)", () => {
    // The reference of the test names a variable that is not set: the test touches no
    // credential of the machine.
    const configPath = join(scratch, "no-key.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        port: 8791,
        upstream: { baseUrl: "http://127.0.0.1:1/v1", provider: "minimax", timeoutSeconds: 5 },
        allowedModels: ["minimax-m3.1-flash"],
        subscriptionKeys: { minimax: "env://QUOTAPUS_KEY_THAT_IS_NOT_SET" },
      }),
    )
    const env = { ...process.env }
    delete env.QUOTAPUS_KEY_THAT_IS_NOT_SET

    const refused = spawnSync("node", [CLI, "check", "--config", configPath], {
      encoding: "utf8",
      env,
    })

    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /^REFUSED:/m)
    assert.equal(refused.stderr.includes("does not start with that configuration"), true)
    assert.equal(refused.stderr.includes("env://QUOTAPUS_KEY_THAT_IS_NOT_SET"), true)
    assert.equal(refused.stderr.includes("The way out:"), true)
  })
})

describe("the key of the subscription", () => {
  it("is read through the resolver of the secrets (PRQ-QTP-003)", () => {
    // The file of the test is a private file in the scratch directory with an invented value
    // in it: the test touches no credential of the machine.
    const path = join(scratch, "minimax.key")
    writeFileSync(path, `${KEY}\n`, { mode: 0o600 })
    process.env.QUOTAPUS_KEY_OF_THE_TEST = KEY
    try {
      const reader = createSecretReader()

      assert.equal(reader.read(`file://${path}`), KEY)
      assert.equal(reader.read("env://QUOTAPUS_KEY_OF_THE_TEST"), KEY)
      assert.throws(() => reader.read(`file://${join(scratch, "gone.key")}`), SecretError)
      assert.throws(() => reader.read("minimax/api.key"), SecretError)
    } finally {
      delete process.env.QUOTAPUS_KEY_OF_THE_TEST
    }
  })

  it("names the reference and never the value of a key it cannot read (SRQ-QTP-004)", () => {
    const reader = createSecretReader()

    try {
      reader.read("env://QUOTAPUS_KEY_THAT_IS_NOT_SET")
      assert.fail("the reader returned a value for a variable that is not set")
    } catch (err) {
      assert.equal(err instanceof SecretError, true)
      const message = err instanceof Error ? err.message : String(err)
      assert.equal(message.includes("env://QUOTAPUS_KEY_THAT_IS_NOT_SET"), true)
      assert.equal(message.includes(KEY), false)
    }
  })
})
