/** Telemetry and feedback CLI tests for quotapus (SRQ-QTP-017, WF-QTP-07). */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  readUsageState,
  resolveTelemetryConfig,
  telemetryUsageStatePath,
  type TelemetryFetch,
} from "@cmoniq/cmoniq-config"
import { runDoctor, runInit, runUpdate } from "../src/lifecycle-commands.js"
import { pushQuotapusRizzplay } from "../src/skills.js"
import {
  maybeDispatchQuotapusDailyPulse,
  maybeDispatchQuotapusUninstallPulse,
  recordQuotapusUsage,
  runQuotapusFeedbackCommand,
  runQuotapusTelemetryCommand,
} from "../src/telemetry.js"
import { runUninstall } from "../src/uninstall-command.js"

function captureStdout(fn: () => number | Promise<number>): Promise<{ code: number; stdout: string }> {
  let stdout = ""
  const orig = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, stdout }))
    .finally(() => {
      process.stdout.write = orig
    })
}

test("quotapus telemetry, feedback, doctor status, pushFunction, pulses, and purge honor SRQ-QTP-017", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quotapus-telemetry-"))
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_STATE_HOME: join(dir, ".local", "state"),
    XDG_CACHE_HOME: join(dir, ".cache"),
  }
  const cfgPath = join(dir, ".config", "quotapus", "config.json")
  try {
    const init = runInit({ configPath: cfgPath, yes: true, env })
    assert.equal(init.ok, true)
    const entry = readCmoniqToolsRegistry(cmoniqToolsPath(env)).tools.quotapus
    assert.equal(entry?.pushFunction?.push, "pushQuotapusRizzplay")
    assert.ok(entry?.pushFunction?.entry.endsWith("/dist/src/skills.js"))

    const pushed = pushQuotapusRizzplay({ env })
    assert.ok(pushed.files.length >= 1)

    const upd = runUpdate({ configPath: cfgPath, env })
    assert.equal(upd.ok, true)
    assert.equal(readCmoniqToolsRegistry(cmoniqToolsPath(env)).tools.quotapus?.pushFunction?.push, "pushQuotapusRizzplay")

    const docBefore = runDoctor({ configPath: cfgPath, env })
    assert.deepEqual(docBefore.telemetry, { dailyPulse: false, checkIns: true })

    let hits = 0
    const fetchImpl: TelemetryFetch = async () => {
      hits += 1
      return new Response(JSON.stringify({ ok: true, recorded: true }), { status: 201 })
    }
    assert.equal((await maybeDispatchQuotapusDailyPulse({ env, fetchImpl })).sent, false)
    assert.equal((await maybeDispatchQuotapusUninstallPulse({ env, fetchImpl })).sent, false)
    assert.equal(hits, 0)

    const preview = await captureStdout(() => runQuotapusTelemetryCommand(["preview", "--json"], { env }))
    assert.equal(preview.code, 0)
    assert.ok(JSON.parse(preview.stdout).tools.quotapus)

    assert.equal((await captureStdout(() => runQuotapusTelemetryCommand(["enable", "--json"], { env }))).code, 0)
    assert.equal(runDoctor({ configPath: cfgPath, env }).telemetry.dailyPulse, true)

    assert.equal((await maybeDispatchQuotapusDailyPulse({ env, now: "2026-12-23T12:00:00Z", fetchImpl })).sent, true)
    assert.equal(hits, 1)

    recordQuotapusUsage({ env, now: "2026-12-23T12:00:00Z", runs: 5, errors: 0 })
    assert.equal(readUsageState(telemetryUsageStatePath(env)).days["2026-12-23"]?.runs, 5)

    const email = ["quota", "example.com"].join("@")
    const dry = await captureStdout(() =>
      runQuotapusFeedbackCommand(
        ["--origin", "agent_assisted", "--category", "cli_error", "--summary", `Room for ${email}`, "--json"],
        { env, fetchImpl },
      ),
    )
    assert.equal(dry.code, 0)
    assert.equal(hits, 1)
    assert.equal(JSON.parse(dry.stdout).payload.summary.includes(email), false)

    const sent = await captureStdout(() =>
      runQuotapusFeedbackCommand(["--rating", "5", "--category", "praise", "--summary", "Steady", "--send", "--json"], { env, fetchImpl }),
    )
    assert.equal(sent.code, 0)
    assert.equal(hits, 2)

    assert.equal((await maybeDispatchQuotapusUninstallPulse({ env, now: "2026-12-23T14:00:00Z", fetchImpl })).sent, true)
    assert.equal(hits, 3)

    runUninstall({ configPath: cfgPath, purge: true, env })
    assert.equal(resolveTelemetryConfig(readCmoniqToolsRegistry(cmoniqToolsPath(env))).installId, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
