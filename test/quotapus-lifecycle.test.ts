/**
 * Full 4-command lifecycle tests for quotapus: init, update, doctor --json, uninstall --purge (WF-QTP-07).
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
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    OPENCODE_CONFIG_DIR: join(xdgConfig, "opencode"),
    CODEX_HOME: join(home, ".codex"),
    ANTIGRAVITY_WINDOWS_CONFIG_DIR: "",
    CMONIQ_TOOLS_FILE: join(xdgConfig, "cmoniq", "cmoniq-tools.json"),
    CMON_LOG_DIR: join(root, "logs"),
    MINIMAX_API_KEY: "test-key-not-real",
  }
  mkdirSync(home, { recursive: true })
  return {
    root,
    home,
    configPath,
    claudeSkill: join(home, ".claude", "skills", "use-quotapus", "SKILL.md"),
    opencodeSkill: join(xdgConfig, "opencode", "skills", "use-quotapus", "SKILL.md"),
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
    assert.deepEqual(
      doctorPayload.checks.map((c) => c.name),
      ["config", "secret", "registry", "skills", "quota-freshness", "rizzstructions"],
    )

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

test("quotapus init delivers bundled skills, doctor detects drift, update repairs, and uninstall cleans up", () => {
  const machine = makeMachine()
  try {
    mkdirSync(join(machine.home, ".claude", "plugins"), { recursive: true })
    mkdirSync(join(machine.home, ".config", "opencode", "plugins"), { recursive: true })

    const init = run(machine.env, ["init", "--yes", "--json"])
    assert.equal(init.status, 0, init.stderr)
    const initPayload = JSON.parse(init.stdout) as { skillsWritten: string[] }
    assert.ok(initPayload.skillsWritten.includes(machine.claudeSkill), init.stdout)
    assert.ok(initPayload.skillsWritten.includes(machine.opencodeSkill), init.stdout)
    assert.equal(existsSync(machine.claudeSkill), true)
    assert.match(readFileSync(machine.claudeSkill, "utf8"), /name:\s*"use-quotapus"/)

    const doctorOk = run(machine.env, ["doctor", "--json"])
    assert.equal(doctorOk.status, 0, doctorOk.stderr)
    const okDoc = JSON.parse(doctorOk.stdout) as { checks: Array<{ name: string; ok: boolean }> }
    assert.equal(okDoc.checks.find((c) => c.name === "skills")?.ok, true)

    // Introduce drift
    writeFileSync(machine.claudeSkill, "# drifted skill\n", "utf8")
    const doctorDrifted = run(machine.env, ["doctor", "--json"])
    assert.equal(doctorDrifted.status, 1)
    const driftedDoc = JSON.parse(doctorDrifted.stdout) as {
      checks: Array<{ name: string; ok: boolean; detail: string; remediation?: string }>
    }
    const skillsCheck = driftedDoc.checks.find((c) => c.name === "skills")
    assert.equal(skillsCheck?.ok, false)
    assert.match(skillsCheck?.detail ?? "", /outdated/)
    assert.match(skillsCheck?.remediation ?? "", /quotapus update/)

    // Repair via update
    const updated = run(machine.env, ["update", "--json"])
    assert.equal(updated.status, 0, updated.stderr)
    const updatePayload = JSON.parse(updated.stdout) as { skillsWritten: string[] }
    assert.ok(updatePayload.skillsWritten.includes(machine.claudeSkill))
    assert.equal(run(machine.env, ["doctor", "--json"]).status, 0)

    // Uninstall removes managed skills while keeping config unless --purge
    const uninstalled = run(machine.env, ["uninstall", "--json"])
    assert.equal(uninstalled.status, 0, uninstalled.stderr)
    const uninstallPayload = JSON.parse(uninstalled.stdout) as { skillsRemoved: string[] }
    assert.ok(uninstallPayload.skillsRemoved.includes(machine.claudeSkill))
    assert.ok(uninstallPayload.skillsRemoved.includes(machine.opencodeSkill))
    assert.equal(existsSync(machine.claudeSkill), false)
    assert.equal(existsSync(machine.opencodeSkill), false)
  } finally {
    machine.cleanup()
  }
})

test("quotapus init and uninstall never overwrite or remove a developer-authored skill", () => {
  const machine = makeMachine()
  const custom = "# custom developer skill\n"
  try {
    mkdirSync(join(machine.home, ".claude", "plugins"), { recursive: true })
    mkdirSync(join(machine.home, ".claude", "skills", "use-quotapus"), { recursive: true })
    mkdirSync(join(machine.home, ".config", "opencode", "plugins"), { recursive: true })
    writeFileSync(machine.claudeSkill, custom, "utf8")

    const init = run(machine.env, ["init", "--yes", "--json"])
    assert.equal(init.status, 0, init.stderr)
    assert.equal(readFileSync(machine.claudeSkill, "utf8"), custom)

    const uninstalled = run(machine.env, ["uninstall", "--json"])
    assert.equal(uninstalled.status, 0, uninstalled.stderr)
    assert.equal(readFileSync(machine.claudeSkill, "utf8"), custom)
    assert.equal(existsSync(machine.opencodeSkill), false)
  } finally {
    machine.cleanup()
  }
})
