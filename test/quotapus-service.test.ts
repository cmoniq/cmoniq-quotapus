/**
 * The tests of the service and of the key of the subscription (WF-QTP-01).
 *
 * Every test runs against the local stand-in of the provider: no test calls a real model
 * and no test spends a token of the subscription (the chain of PLAN-10 forbids both before
 * the question of step 6 is answered).
 */

import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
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
    try {
      const answer = await call(port, undefined, "/health")

      assert.equal(answer.status, 200)
      assert.equal(answer.body.status, "ok")
      assert.equal(answer.body.service, "quotapus")
    } finally {
      await server.close()
    }
  })

  it("listens on the loopback interface only (SRQ-QTP-005)", async () => {
    // A server that binds 127.0.0.1 is not reachable from another machine (SRQ-QTP-005).
    const { server } = await startServer(buildConfig())
    try {
      assert.equal(server.address?.startsWith("127.0.0.1:"), true)
    } finally {
      await server.close()
    }
  })

  it("answers the question which models it serves (SRQ-QTP-013)", async () => {
    const { server, port } = await startServer(buildConfig())
    try {
      const answer = await call(port, undefined, "/v1/models")

      assert.equal(answer.status, 200)
      assert.equal(answer.body.object, "list")
      // The answer holds the models of the configuration that serves now.
      assert.deepEqual(answer.body.data, [
        { id: "minimax-m3.1-flash", object: "model", owned_by: "quotapus" },
        { id: "MiniMax-M4", object: "model", owned_by: "quotapus" },
      ])
    } finally {
      await server.close()
    }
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
    let holder: ConfigHolder | undefined
    let server: QuotapusServer | undefined
    try {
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

      holder = new ConfigHolder(configPath, loaded.config)
      const refusals: string[] = []
      holder.start((result) => {
        if (!result.ok) refusals.push(result.reason)
      })
      server = new QuotapusServer({ config: () => holder!.config, providerKey: () => KEY })
      const port = await server.listen(0)

      const before = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
      assert.equal(before.status, 400)

      write(["minimax-m3.1-flash", "MiniMax-M4"])
      assert.equal(await waitFor(() => holder!.config.allowedModels.includes("MiniMax-M4")), true)
      const after = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
      assert.equal(after.status, 200)
      assert.equal(standIn.requests[0]?.body.model, "MiniMax-M4")

      // A configuration that cannot be loaded keeps the previous one serving.
      writeFileSync(configPath, "{ this is not json")
      assert.equal(await waitFor(() => refusals.length > 0), true)
      const stillWorking = await call(port, { caller: "reqoncile", model: "MiniMax-M4", messages: [{}] })
      assert.equal(stillWorking.status, 200)
    } finally {
      holder?.stop()
      await server?.close()
      await standIn.stop()
    }
  })

  it("keeps previous models when reload key fails and applies a rotated key when valid (SRQ-QTP-010, SRQ-QTP-013)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const probe = createServer()
    await new Promise<void>((resolvePromise) => probe.listen(0, "127.0.0.1", () => resolvePromise()))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((resolvePromise) => probe.close(() => resolvePromise()))

    const key1Value = ["invented", "reload", "key", "one"].join("-")
    const key2Value = ["invented", "reload", "key", "two"].join("-")
    const key1File = join(scratch, "reload-key-1.key")
    const key2File = join(scratch, "reload-key-2.key")
    const missingKeyFile = join(scratch, "reload-key-missing.key")
    writeFileSync(key1File, `${key1Value}\n`, { mode: 0o600 })
    writeFileSync(key2File, `${key2Value}\n`, { mode: 0o600 })

    const configPath = join(scratch, "serve-reload-key.json")
    const toolsFile = join(scratch, "serve-reload-tools.json")
    const writeCfg = (allowedModels: string[], keyRef: string): void => {
      writeFileSync(
        configPath,
        JSON.stringify({
          port,
          upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
          allowedModels,
          subscriptionKeys: { minimax: keyRef },
        }),
      )
    }
    writeCfg(["minimax-m3.1-flash"], `file://${key1File}`)

    const child = spawn(process.execPath, [CLI, "serve", "--config", configPath], {
      env: {
        ...process.env,
        QUOTAPUS_EXTENSION: "",
        CMONIQ_TOOLS_FILE: toolsFile,
      },
    })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    const closed = new Promise<void>((resolvePromise) => {
      child.once("close", () => resolvePromise())
    })
    const waitUntil = async (fn: () => Promise<boolean>, timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await fn()) return true
        await new Promise((r) => setTimeout(r, 50))
      }
      return false
    }
    try {
      const healthy = await waitUntil(async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`)
          return res.ok
        } catch {
          return false
        }
      }, 10_000)
      assert.equal(healthy, true, `serve did not become healthy: ${stderr}`)

      const completionRequests = () =>
        standIn.requests.filter((entry) => entry.path.endsWith("/chat/completions"))

      // 1. Initial call uses key1 and serves minimax-m3.1-flash
      const firstCall = await call(port, {
        caller: "reqoncile",
        model: "minimax-m3.1-flash",
        messages: [{ role: "user", content: "hi" }],
      })
      assert.equal(firstCall.status, 200)
      assert.equal(completionRequests().at(-1)?.authorization, `Bearer ${key1Value}`)

      // 2. Reload with changed models AND unreadable key must keep previous models AND key1
      writeCfg(["MiniMax-M4"], `file://${missingKeyFile}`)
      const refusedLogged = await waitFor(() => stderr.includes("cannot be read"), 5_000)
      assert.equal(refusedLogged, true, `expected key refusal warning in stderr, got: ${stderr}`)

      const modelsAfterBadReload = await call(port, undefined, "/v1/models")
      assert.deepEqual(
        modelsAfterBadReload.body.data.map((entry: { id: string }) => entry.id),
        ["minimax-m3.1-flash"],
        "rejected key reload must not expose changed models",
      )
      const secondCall = await call(port, {
        caller: "reqoncile",
        model: "minimax-m3.1-flash",
        messages: [{ role: "user", content: "still works" }],
      })
      assert.equal(secondCall.status, 200)
      assert.equal(completionRequests().at(-1)?.authorization, `Bearer ${key1Value}`)

      // 3. Reload with valid new model AND rotated key2 applies both
      writeCfg(["minimax-m3.1-flash", "MiniMax-M4"], `file://${key2File}`)
      const reloadedModels = await waitUntil(async () => {
        const res = await call(port, undefined, "/v1/models")
        return (res.body.data as { id: string }[]).some((entry) => entry.id === "MiniMax-M4")
      }, 5_000)
      assert.equal(reloadedModels, true, `expected MiniMax-M4 after valid reload: ${stderr}`)

      const thirdCall = await call(port, {
        caller: "reqoncile",
        model: "MiniMax-M4",
        messages: [{ role: "user", content: "rotated" }],
      })
      assert.equal(thirdCall.status, 200)
      assert.equal(completionRequests().at(-1)?.authorization, `Bearer ${key2Value}`)
    } finally {
      child.kill("SIGTERM")
      await closed
      await standIn.stop()
    }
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
