/**
 * Full 4-command lifecycle tests for quotapus: init, update, doctor --json, uninstall --purge.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url))

function makeMachine() {
  const root = mkdtempSync(join(tmpdir(), "quotapus-lifecycle-"))
  const home = join(root, "home")
  const xdgConfig = join(home, ".config")
  const configPath = join(xdgConfig, "quotapus", "config.json")
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: join(home, ".local", "state"),
    CMONIQ_TOOLS_FILE: join(xdgConfig, "cmoniq", "cmoniq-tools.json"),
    CMON_LOG_DIR: join(root, "logs"),
    MINIMAX_API_KEY: "test-key-not-real",
  }
  mkdirSync(home, { recursive: true })
  return {
    root,
    configPath,
    registryPath: env.CMONIQ_TOOLS_FILE!,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function run(env: NodeJS.ProcessEnv, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env })
}

test("quotapus init, doctor --json, update, and uninstall --purge obey the 4-command contract", () => {
  const machine = makeMachine()
  try {
    const refused = run(machine.env, ["init", "--json"])
    assert.equal(refused.status, 1)
    assert.equal(existsSync(machine.configPath), false, "init without --yes must write nothing")
    const refusedPayload = JSON.parse(refused.stdout) as { ok: boolean; wayOut: string }
    assert.equal(refusedPayload.ok, false)
    assert.match(refusedPayload.wayOut, /quotapus init --yes/)

    const beforeUpdate = run(machine.env, ["update", "--json"])
    assert.equal(beforeUpdate.status, 1)

    const init = run(machine.env, ["init", "--yes", "--json"])
    assert.equal(init.status, 0, init.stderr)
    const initPayload = JSON.parse(init.stdout) as { command: string; ok: boolean; configWritten: boolean }
    assert.equal(initPayload.command, "init")
    assert.equal(initPayload.ok, true)
    assert.equal(initPayload.configWritten, true)
    assert.equal(existsSync(machine.configPath), true)

    const doctorOk = run(machine.env, ["doctor", "--json"])
    assert.equal(doctorOk.status, 0, doctorOk.stderr)
    const doctorPayload = JSON.parse(doctorOk.stdout) as {
      command: string
      ok: boolean
      checks: Array<{ name: string; ok: boolean }>
    }
    assert.equal(doctorPayload.command, "doctor")
    assert.equal(doctorPayload.ok, true)
    assert.deepEqual(doctorPayload.checks.map((c) => c.name), ["config", "secret", "registry"])

    const parsed = JSON.parse(readFileSync(machine.configPath, "utf8")) as { allowedModels: string[] }
    parsed.allowedModels = ["minimax-m3.1-flash", "minimax-m3.1-pro"]
    writeFileSync(machine.configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8")

    const update = run(machine.env, ["update", "--json"])
    assert.equal(update.status, 0, update.stderr)
    const updatePayload = JSON.parse(update.stdout) as { command: string; ok: boolean; models: string[] }
    assert.equal(updatePayload.command, "update")
    assert.equal(updatePayload.ok, true)
    assert.deepEqual(updatePayload.models, ["minimax-m3.1-flash", "minimax-m3.1-pro"])

    const registry = JSON.parse(readFileSync(machine.registryPath, "utf8")) as {
      tools: { quotapus?: { models?: string[] } }
    }
    assert.deepEqual(registry.tools.quotapus?.models, ["minimax-m3.1-flash", "minimax-m3.1-pro"])

    const uninstallKeep = run(machine.env, ["uninstall", "--json"])
    assert.equal(uninstallKeep.status, 0, uninstallKeep.stderr)
    assert.equal(existsSync(machine.configPath), true)

    const doctorAfter = run(machine.env, ["doctor", "--json"])
    assert.equal(doctorAfter.status, 1)

    const uninstallPurge = run(machine.env, ["uninstall", "--purge", "--json"])
    assert.equal(uninstallPurge.status, 0, uninstallPurge.stderr)
    assert.equal(existsSync(machine.configPath), false)
  } finally {
    machine.cleanup()
  }
})
