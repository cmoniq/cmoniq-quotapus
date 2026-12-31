/**
 * The tests of the entry of quotapus in the registry of the tools of the machine (WF-QTP-01).
 *
 * Every test writes into a registry of its own: the registry of the machine belongs to the
 * person who runs the tests, and the entry of quotapus belongs to the quotapus of this machine.
 */

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { ConfigHolder, parseConfig } from "../src/config.js"
import { scratch, waitFor } from "./helpers.js"

/** The registry of the machine before the tests: the one of the test run. */
const REGISTRY_OF_THE_RUN = process.env.CMONIQ_TOOLS_FILE

after(() => {
  if (REGISTRY_OF_THE_RUN !== undefined) process.env.CMONIQ_TOOLS_FILE = REGISTRY_OF_THE_RUN
})

/** Write a configuration that serves the given models. */
function writeConfig(path: string, models: readonly string[]): void {
  writeFileSync(
    path,
    JSON.stringify({
      port: 8791,
      upstream: { baseUrl: "http://127.0.0.1:1/v1", provider: "minimax", timeoutSeconds: 5 },
      allowedModels: models,
      subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
    }),
  )
}

/** Read the models of quotapus out of a registry. */
function modelsIn(registryPath: string): unknown {
  return readCmoniqToolsRegistry(registryPath).tools["quotapus"]?.["models"]
}

describe("the entry of quotapus in the registry of the tools", () => {
  it("names the models that quotapus serves when it starts (SRQ-QTP-015)", () => {
    const registryPath = join(scratch, "registry-start.json")
    process.env.CMONIQ_TOOLS_FILE = registryPath
    const configPath = join(scratch, "registry-start-config.json")
    // The same model twice: the registry names every model once.
    writeConfig(configPath, ["minimax-m3.1-flash", "MiniMax-M4", "minimax-m3.1-flash"])
    const loaded = parseConfig(readFileSync(configPath, "utf8"))
    assert.equal(loaded.ok, true)
    if (!loaded.ok) return

    const holder = new ConfigHolder(configPath, loaded.config)
    holder.start(() => {})
    try {
      const entry = readCmoniqToolsRegistry(registryPath).tools["quotapus"]
      assert.deepEqual(entry?.["models"], ["MiniMax-M4", "minimax-m3.1-flash"])
      assert.equal(entry?.package, "@cmoniq/cmoniq-quotapus")
      assert.equal(entry?.enabled, true)
    } finally {
      holder.stop()
    }
  })

  it("names the models of a changed configuration (SRQ-QTP-015)", async () => {
    const registryPath = join(scratch, "registry-reload.json")
    process.env.CMONIQ_TOOLS_FILE = registryPath
    const configPath = join(scratch, "registry-reload-config.json")
    writeConfig(configPath, ["minimax-m3.1-flash"])
    const loaded = parseConfig(readFileSync(configPath, "utf8"))
    assert.equal(loaded.ok, true)
    if (!loaded.ok) return

    const holder = new ConfigHolder(configPath, loaded.config)
    holder.start(() => {})
    try {
      assert.deepEqual(modelsIn(registryPath), ["minimax-m3.1-flash"])

      writeConfig(configPath, ["MiniMax-M4"])
      const changed = await waitFor(() => {
        const models = modelsIn(registryPath)
        return Array.isArray(models) && models.includes("MiniMax-M4")
      })
      assert.equal(changed, true)
      assert.deepEqual(modelsIn(registryPath), ["MiniMax-M4"])
    } finally {
      holder.stop()
    }
  })

  it("keeps every other tool of the registry (SRQ-QTP-015)", () => {
    const registryPath = join(scratch, "registry-others.json")
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        tools: { "other-tool": { package: "@cmoniq/cmoniq-other", enabled: false } },
      }),
    )
    process.env.CMONIQ_TOOLS_FILE = registryPath
    const configPath = join(scratch, "registry-others-config.json")
    writeConfig(configPath, ["minimax-m3.1-flash"])
    const loaded = parseConfig(readFileSync(configPath, "utf8"))
    assert.equal(loaded.ok, true)
    if (!loaded.ok) return

    const holder = new ConfigHolder(configPath, loaded.config)
    holder.start(() => {})
    try {
      const registry = readCmoniqToolsRegistry(registryPath)
      assert.deepEqual(registry.tools["other-tool"], {
        package: "@cmoniq/cmoniq-other",
        enabled: false,
      })
      assert.deepEqual(registry.tools["quotapus"]?.["models"], ["minimax-m3.1-flash"])
    } finally {
      holder.stop()
    }
  })
})
