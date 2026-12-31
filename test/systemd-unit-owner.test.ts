/**
 * The unit script records who owns the service, and quotapus names the owner's command — SRQ-RZL-014 to SRQ-RZL-016 (WF-QTP-07).
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { cmoniqToolsPath, readCmoniqServiceOwner, readCmoniqToolEntry, upsertCmoniqToolEntry } from "@cmoniq/cmoniq-config"
import { runInit } from "../src/lifecycle-commands.js"
import { QUOTAPUS_TOOL, serviceStartCommand } from "../src/registry.js"

const SCRIPT = fileURLToPath(new URL("../../scripts/install_systemd_unit.sh", import.meta.url))

/** A home of its own whose `systemctl` only writes down what it was asked, or refuses `refusedVerb`. */
function prepareHome(t: TestContext, refusedVerb = "none") {
  const home = mkdtempSync(join(tmpdir(), "quotapus-unit-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, "bin")
  const calls = join(home, "systemctl.log")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/bash\necho "$*" >>"${calls}"\n[[ "$2" != "${refusedVerb}" ]]\n`,
    "utf8",
  )
  chmodSync(join(bin, "systemctl"), 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CMONIQ_TOOLS_FILE: join(home, "cmoniq-tools.json"),
    PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
  }
  const run = (...args: string[]) => spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" })
  const unitFile = join(home, ".config", "systemd", "user", "quotapus.service")
  return { env, run, unitFile, readCalls: () => readFileSync(calls, "utf8") }
}

const UNIT_OWNER = { kind: "systemd-user", unit: "quotapus.service" }

const readServiceOwner = (env: NodeJS.ProcessEnv) => readCmoniqServiceOwner(cmoniqToolsPath(env), QUOTAPUS_TOOL)

test("TST-RZL-016: installing the unit records it as the owner, and removing it gives the service back to the tool", (t) => {
  const { env, run, unitFile, readCalls } = prepareHome(t)
  upsertCmoniqToolEntry(cmoniqToolsPath(env), QUOTAPUS_TOOL, { package: "p", enabled: false })

  const installed = run("--no-start")
  assert.equal(installed.status, 0, installed.stderr)
  assert.deepEqual(readServiceOwner(env), UNIT_OWNER)
  assert.deepEqual(readCmoniqToolEntry(cmoniqToolsPath(env), QUOTAPUS_TOOL), { package: "p", enabled: false, serviceOwner: UNIT_OWNER })
  assert.equal(serviceStartCommand(env), "systemctl --user start quotapus.service")
  assert.ok(runInit({ configPath: join(env["HOME"] ?? "", "config.json"), yes: true, env }).ok)
  assert.deepEqual(readServiceOwner(env), UNIT_OWNER, "a repeated init keeps the unit")

  const removed = run("--remove")
  assert.equal(removed.status, 0, removed.stderr)
  assert.deepEqual(readServiceOwner(env), { kind: "tool" })
  assert.equal(serviceStartCommand(env), "quotapus serve")
  assert.equal(existsSync(unitFile), false)
  assert.match(readCalls(), /--user disable --now quotapus\.service/)
})

test("TST-RZL-016: a unit that is not enabled, or not there to remove changes no owner", (t) => {
  const refused = prepareHome(t, "enable")
  assert.notEqual(refused.run("--no-start").status, 0)
  assert.deepEqual(readServiceOwner(refused.env), { kind: "tool" })

  const untouched = prepareHome(t)
  assert.equal(untouched.run("--remove").status, 1)
  assert.equal(existsSync(untouched.env["CMONIQ_TOOLS_FILE"] ?? ""), false)
})
