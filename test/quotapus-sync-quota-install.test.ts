/**
 * Tests for Track 2 turnkey workstation quota freshness (SRQ-QTP-026):
 * - Graceful CLI collector auto-detection in `quotapus sync-quota`
 * - `quotapus sync-quota install|uninstall` (Linux systemd + macOS launchd + non-destructive Claude statusLine)
 * - Automatic schedule/statusLine cleanup on `quotapus uninstall`
 * - `quotapus doctor` `quota-freshness` and `rizzstructions` checks
 */

import assert from "node:assert/strict"
import { createServer } from "node:http"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  QUOTAPUS_CLAUDE_STATUSLINE_COMMAND,
  QuotapusServer,
  SYSTEMD_TIMER_ON_ACTIVE_MINUTES,
  SYSTEMD_TIMER_ON_BOOT_MINUTES,
  checkQuotaFreshnessDoctor,
  checkRizzstructionsDoctor,
  createScheduleRouteHandler,
  inspectSyncQuotaSetup,
  inspectSystemdSyncTimer,
  installSyncQuotaSchedule,
  recordQuotaSnapshot,
  renderSystemdSyncTimer,
  runUninstall,
  uninstallSyncQuotaSchedule,
} from "../src/index.js"
import { buildConfigFor, KEY, runCli } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const API_CRED = "invented-install-test-cred-0123456789"
const OK_CMD = () => ({ status: 0, stderr: "" })

function makeSandboxEnv(root: string): NodeJS.ProcessEnv {
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CMONIQ_TOOLS_FILE: join(home, ".config", "cmoniq", "cmoniq-tools.json"),
    CMON_LOG_DIR: join(root, "logs"),
    PATH: join(root, "empty-bin"),
  }
}

describe("SRQ-QTP-026: turnkey workstation quota freshness and doctor checks", () => {
  it("auto-detects installed CLI collectors and skips absent binaries unless --provider is explicit", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-autodetect-"))
    const stateDir = join(tempDir, "state")
    const fakeBinDir = join(tempDir, "bin")
    mkdirSync(fakeBinDir, { recursive: true })

    const future5hIso = new Date(Date.now() + 4 * 3_600_000).toISOString()
    const futureWeekIso = new Date(Date.now() + 4 * 86_400_000).toISOString()
    const agyPayload = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.85, reset_time: futureWeekIso },
                { id: "gemini-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.9, reset_time: future5hIso },
              ],
            },
          ],
        },
      },
    }
    const fakeAgy = join(fakeBinDir, "agy")
    writeFileSync(fakeAgy, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(agyPayload))});\n`)
    chmodSync(fakeAgy, 0o755)

    const pushedStates: Array<{ namespace?: string; scope?: string }> = []
    const fakeRizz = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8") })
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/state") {
          pushedStates.push(JSON.parse(body) as { namespace?: string; scope?: string })
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((resolve) => fakeRizz.listen(0, "127.0.0.1", resolve))
    const rizzAddr = fakeRizz.address()
    const rizzUrl = typeof rizzAddr === "object" && rizzAddr ? `http://127.0.0.1:${rizzAddr.port}` : ""

    const provider = new StandInProvider()
    try {
      const providerUrl = await provider.start()
      const server = new QuotapusServer({
        config: () => buildConfigFor(providerUrl),
        providerKey: () => KEY,
        subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
        apiToken: API_CRED,
        stateDir: () => stateDir,
        extraRoute: createScheduleRouteHandler({ stateDir: () => stateDir, onScheduleChange: () => {} }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseEnv = {
        ...makeSandboxEnv(tempDir),
        QUOTAPUS_REMOTE_URL: `http://127.0.0.1:${port}`,
        QUOTAPUS_API_TOKEN: API_CRED,
        RIZZSTRUCTIONS_SERVICE_URL: rizzUrl,
      }

      try {
        // 1. Neither agy nor codex installed -> skips both (exit 0) and still pushes advice to rizzstructions.
        const noneRun = await runCli(["sync-quota", "--machine", "devbox", "--json"], {
          ...baseEnv,
          QUOTAPUS_AGY_BIN: join(tempDir, "missing-agy"),
          QUOTAPUS_CODEX_BIN: join(tempDir, "missing-codex"),
        })
        assert.equal(noneRun.code, 0, noneRun.stderr)
        const noneJson = JSON.parse(noneRun.stdout) as { results: Array<{ provider: string; ok: boolean; skipped?: boolean }> }
        assert.equal(noneJson.results.length, 2)
        assert.equal(noneJson.results.every((r) => r.ok && r.skipped === true), true)
        assert.ok(pushedStates.some((s) => s.namespace === "quota-advice" && s.scope === "machine"))

        // 2. Only agy installed -> syncs google, skips openai cleanly.
        const partialRun = await runCli(["sync-quota", "--machine", "devbox", "--json"], {
          ...baseEnv,
          PATH: fakeBinDir,
          QUOTAPUS_AGY_BIN: "",
          QUOTAPUS_CODEX_BIN: join(tempDir, "missing-codex"),
        })
        assert.equal(partialRun.code, 0, partialRun.stderr)
        const partialJson = JSON.parse(partialRun.stdout) as { results: Array<{ provider: string; ok: boolean; skipped?: boolean }> }
        assert.equal(partialJson.results.find((r) => r.provider === "google")?.skipped, undefined)
        assert.equal(partialJson.results.find((r) => r.provider === "google")?.ok, true)
        assert.equal(partialJson.results.find((r) => r.provider === "openai")?.skipped, true)

        // 3. Explicit --provider openai with missing codex fails loudly (exit 1).
        const explicitMissing = await runCli(["sync-quota", "--provider", "openai", "--json"], {
          ...baseEnv,
          QUOTAPUS_CODEX_BIN: join(tempDir, "missing-codex"),
        })
        assert.equal(explicitMissing.code, 1)
        const explicitJson = JSON.parse(explicitMissing.stdout) as { results: Array<{ ok: boolean; skipped?: boolean }> }
        assert.equal(explicitJson.results[0]?.ok, false)
        assert.equal(explicitJson.results[0]?.skipped, undefined)
      } finally {
        await server.close()
      }
    } finally {
      await new Promise<void>((resolve) => fakeRizz.close(() => resolve()))
      await provider.stop()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("refuses sync-quota install without --yes and rejects out-of-range --interval", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-install-refuse-"))
    const env = makeSandboxEnv(tempDir)
    try {
      const noYes = await runCli(["sync-quota", "install", "--json"], env)
      assert.equal(noYes.code, 1)
      const parsed = JSON.parse(noYes.stdout) as { ok: boolean; wayOut: string }
      assert.equal(parsed.ok, false)
      assert.match(parsed.wayOut, /quotapus sync-quota install --yes/)
      assert.equal(inspectSyncQuotaSetup(env, "linux").scheduleInstalled, false)

      for (const badInterval of ["0", "61", "abc", "-5"]) {
        const res = await runCli(["sync-quota", "install", "--yes", "--interval", badInterval], env)
        assert.equal(res.code, 2, `expected exit 2 for --interval ${badInterval}`)
      }
      assert.equal((await runCli(["sync-quota", "install", "--yes", "--interval"], env)).code, 2)

      const winRefusal = installSyncQuotaSchedule({ yes: true, platform: "win32", env })
      assert.equal(winRefusal.ok, false)
      if (!winRefusal.ok) {
        assert.equal(winRefusal.exitCode, 1)
        assert.match(winRefusal.message, /win32/)
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("installs and uninstalls Linux systemd timer and macOS launchd plist cleanly", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-schedule-os-"))
    const env = makeSandboxEnv(tempDir)
    try {
      const remoteEnvPath = join(env.XDG_CONFIG_HOME!, "quotapus", "remote.env")
      mkdirSync(join(env.XDG_CONFIG_HOME!, "quotapus"), { recursive: true })
      writeFileSync(remoteEnvPath, "QUOTAPUS_REMOTE_URL=http://127.0.0.1:8791\n", "utf8")

      const linuxCalls: string[] = []
      const linuxInstall = installSyncQuotaSchedule({
        yes: true,
        intervalMinutes: 15,
        platform: "linux",
        env,
        nodePath: "/usr/bin/node",
        entryPath: "/opt/quotapus/cli.js",
        runCmd: (cmd, args) => {
          linuxCalls.push(`${cmd} ${args.join(" ")}`)
          return { status: 0, stderr: "" }
        },
      })
      assert.equal(linuxInstall.ok, true)
      if (!linuxInstall.ok) return
      assert.equal(linuxInstall.result.activated, true)
      assert.equal(linuxInstall.result.envFile, remoteEnvPath)
      const [servicePath, timerPath] = linuxInstall.result.filesWritten
      const timerText = readFileSync(timerPath!, "utf8")
      assert.match(readFileSync(servicePath!, "utf8"), /ExecStart=\/usr\/bin\/node \/opt\/quotapus\/cli\.js sync-quota/)
      assert.match(readFileSync(servicePath!, "utf8"), /EnvironmentFile=-/)
      assert.match(timerText, new RegExp(`OnBootSec=${SYSTEMD_TIMER_ON_BOOT_MINUTES}min`))
      assert.match(timerText, new RegExp(`OnActiveSec=${SYSTEMD_TIMER_ON_ACTIVE_MINUTES}min`))
      assert.match(timerText, /OnUnitActiveSec=15min/)
      assert.equal(inspectSyncQuotaSetup(env, "linux").scheduleInstalled, true)
      assert.ok(linuxCalls.some((c) => c.includes("enable --now quotapus-sync-quota.timer")))
      assert.ok(linuxCalls.some((c) => c.includes("restart quotapus-sync-quota.timer")))

      const linuxRemoved = uninstallSyncQuotaSchedule({ platform: "linux", env, runCmd: OK_CMD })
      assert.equal(linuxRemoved.filesRemoved.length, 2)
      assert.equal(existsSync(servicePath!), false)
      assert.equal(existsSync(timerPath!), false)

      const darwinInstall = installSyncQuotaSchedule({
        yes: true,
        intervalMinutes: 10,
        platform: "darwin",
        env,
        envFile: remoteEnvPath,
        nodePath: "/usr/local/bin/node",
        entryPath: "/opt/quotapus/cli.js",
        runCmd: () => ({ status: 1, stderr: "launchctl unavailable" }),
      })
      assert.equal(darwinInstall.ok, true)
      if (!darwinInstall.ok) return
      assert.equal(darwinInstall.result.activated, false)
      assert.match(darwinInstall.result.activationNote ?? "", /launchctl load/)
      const [plistPath] = darwinInstall.result.filesWritten
      const plistText = readFileSync(plistPath!, "utf8")
      assert.match(plistText, /eu\.cmoniq\.quotapus\.sync-quota/)
      assert.match(plistText, /<integer>600<\/integer>/)
      assert.equal(inspectSyncQuotaSetup(env, "darwin").scheduleInstalled, true)

      const darwinRemoved = uninstallSyncQuotaSchedule({ platform: "darwin", env, runCmd: OK_CMD })
      assert.deepEqual(darwinRemoved.filesRemoved, [plistPath!])
      assert.equal(existsSync(plistPath!), false)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("wires Claude Code statusLine non-destructively and cleans up on sync-quota uninstall and quotapus uninstall", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-claude-sl-"))
    const env = makeSandboxEnv(tempDir)
    const settingsPath = join(env.CLAUDE_CONFIG_DIR!, "settings.json")
    const configPath = join(env.XDG_CONFIG_HOME!, "quotapus", "config.json")
    try {
      mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true })
      writeFileSync(settingsPath, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`, "utf8")

      const first = installSyncQuotaSchedule({ yes: true, claudeStatusLine: true, platform: "linux", env, runCmd: OK_CMD })
      assert.equal(first.ok, true)
      if (!first.ok) return
      assert.equal(first.result.claudeStatusLine, "written")
      const wiredJson = JSON.parse(readFileSync(settingsPath, "utf8")) as { theme: string; statusLine?: { command: string } }
      assert.equal(wiredJson.theme, "dark")
      assert.equal(wiredJson.statusLine?.command, QUOTAPUS_CLAUDE_STATUSLINE_COMMAND)

      const second = installSyncQuotaSchedule({ yes: true, claudeStatusLine: true, platform: "linux", env, runCmd: OK_CMD })
      assert.equal(second.ok, true)
      if (second.ok) assert.equal(second.result.claudeStatusLine, "unchanged")

      const cliUninstall = await runCli(["sync-quota", "uninstall", "--json"], env)
      assert.equal(cliUninstall.code, 0, cliUninstall.stderr)
      const cliReport = JSON.parse(cliUninstall.stdout) as { filesRemoved: string[]; claudeStatusLineRemoved: boolean }
      assert.equal(cliReport.filesRemoved.length, 2)
      assert.equal(cliReport.claudeStatusLineRemoved, true)
      const afterCli = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
      assert.equal(afterCli.theme, "dark")
      assert.equal(afterCli.statusLine, undefined)

      installSyncQuotaSchedule({ yes: true, claudeStatusLine: true, platform: "linux", env, runCmd: OK_CMD })
      const uninstallCmds: string[] = []
      const fullUninstall = runUninstall({
        configPath,
        env,
        runCmd: (cmd, args) => {
          uninstallCmds.push(`${cmd} ${args.join(" ")}`)
          return { status: 0, stderr: "" }
        },
      })
      assert.equal(fullUninstall.scheduleRemoved.length, 2)
      assert.equal(fullUninstall.claudeStatusLineRemoved, true)
      assert.ok(uninstallCmds.some((c) => c.includes("disable --now quotapus-sync-quota.timer")))
      assert.ok(uninstallCmds.some((c) => c.includes("daemon-reload")))
      assert.equal((JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>).statusLine, undefined)

      // Custom user statusLine is never overwritten by install and never removed by uninstall.
      const customRaw = `${JSON.stringify({ statusLine: { type: "command", command: "my-custom-status" } }, null, 2)}\n`
      writeFileSync(settingsPath, customRaw, "utf8")
      const refusedCustom = installSyncQuotaSchedule({ yes: true, claudeStatusLine: true, platform: "linux", env, runCmd: OK_CMD })
      assert.equal(refusedCustom.ok, false)
      assert.equal(readFileSync(settingsPath, "utf8"), customRaw)
      const safeUninstall = runUninstall({ configPath, env, runCmd: OK_CMD })
      assert.equal(safeUninstall.claudeStatusLineRemoved, false)
      assert.equal(readFileSync(settingsPath, "utf8"), customRaw)

      // Default command runner passes options.env (isolated PATH) rather than host process.env.
      const sentinelBin = join(tempDir, "sentinel-bin")
      const sentinelLog = join(tempDir, "sentinel-systemctl.log")
      mkdirSync(sentinelBin, { recursive: true })
      const fakeSystemctl = join(sentinelBin, "systemctl")
      writeFileSync(
        fakeSystemctl,
        `#!${process.execPath}\nconst fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(sentinelLog)}, process.argv.slice(2).join(" ") + "\\n");\n`,
        "utf8",
      )
      chmodSync(fakeSystemctl, 0o755)
      const envWithSentinel: NodeJS.ProcessEnv = { ...env, PATH: sentinelBin }
      installSyncQuotaSchedule({ yes: true, platform: "linux", env: envWithSentinel, runCmd: OK_CMD })
      const isolatedUninstall = uninstallSyncQuotaSchedule({ platform: "linux", env: envWithSentinel })
      assert.equal(isolatedUninstall.filesRemoved.length, 2)
      const recordedCalls = readFileSync(sentinelLog, "utf8")
      assert.match(recordedCalls, /--user disable --now quotapus-sync-quota\.timer/)
      assert.match(recordedCalls, /--user daemon-reload/)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("reports quota-freshness and rizzstructions reachability in quotapus doctor", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quotapus-doctor-fresh-"))
    const env = makeSandboxEnv(tempDir)
    const stateDir = join(tempDir, "state")
    const registryPath = env.CMONIQ_TOOLS_FILE!
    const now = new Date("2026-12-25T18:00:00.000Z")
    try {
      const empty = checkQuotaFreshnessDoctor({ stateDir, env, now, platform: "linux" })
      assert.equal(empty.ok, true)
      assert.equal(empty.remediation, undefined)

      const fakeBin = join(tempDir, "bin")
      mkdirSync(fakeBin, { recursive: true })
      const fakeAgy = join(fakeBin, "agy")
      writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n")
      chmodSync(fakeAgy, 0o755)
      const withCli = checkQuotaFreshnessDoctor({ stateDir, env: { ...env, PATH: fakeBin }, now, platform: "linux" })
      assert.equal(withCli.ok, true)
      assert.equal(withCli.remediation, "quotapus sync-quota install --yes")

      recordQuotaSnapshot(stateDir, {
        subscription: "google",
        label: "Google",
        source: "agy-cli",
        readAt: "2026-12-25T17:10:00.000Z",
        windows: [{ model: "gemini", window: "week", shareLeft: 0.8, resetAt: "2026-12-30T00:00:00.000Z" }],
      })
      const allStale = checkQuotaFreshnessDoctor({ stateDir, env, now, platform: "linux" })
      assert.equal(allStale.ok, false)
      assert.match(allStale.detail, /stale \(>30m\)/)

      // Remote mode (remote.env / QUOTAPUS_REMOTE_URL) skips stale local-file warnings and sanitizes URL origin.
      const remoteDir = join(env.XDG_CONFIG_HOME!, "quotapus")
      mkdirSync(remoteDir, { recursive: true })
      writeFileSync(
        join(remoteDir, "remote.env"),
        'QUOTAPUS_REMOTE_URL="http://192.0.2.10:8791"\nQUOTAPUS_MARKER="do-not-leak-marker"\n',
        "utf8",
      )
      const viaRemoteEnv = checkQuotaFreshnessDoctor({ stateDir, env: { ...env, PATH: fakeBin }, now, platform: "linux" })
      assert.equal(viaRemoteEnv.ok, true)
      assert.match(viaRemoteEnv.detail, /remote gateway configured at http:\/\/192\.0\.2\.10:8791 \(via remote\.env\)/)
      assert.equal(viaRemoteEnv.detail.includes("stale"), false)
      assert.equal(viaRemoteEnv.detail.includes("do-not-leak-marker"), false)
      assert.equal(viaRemoteEnv.remediation, "quotapus sync-quota install --yes")

      // Installed Linux systemd timer is verified for active/sub-state & enabled state even in remote mode.
      installSyncQuotaSchedule({ yes: true, platform: "linux", env, runCmd: OK_CMD })
      const timerActive = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, PATH: fakeBin },
        now,
        platform: "linux",
        runCmd: (_cmd, args) => ({
          status: 0,
          stdout: args.includes("show") ? "ActiveState=active\nSubState=waiting" : "enabled",
          stderr: "",
        }),
      })
      assert.equal(timerActive.ok, true)
      assert.match(timerActive.detail, /periodic sync timer active/)
      assert.equal(timerActive.remediation, undefined)

      const timerElapsed = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, PATH: fakeBin },
        now,
        platform: "linux",
        runCmd: (_cmd, args) => ({
          status: 0,
          stdout: args.includes("show") ? "ActiveState=active\nSubState=elapsed" : "enabled",
          stderr: "",
        }),
      })
      assert.equal(timerElapsed.ok, false)
      assert.match(timerElapsed.detail, /active \(elapsed\)/)
      assert.equal(
        timerElapsed.remediation,
        "quotapus sync-quota install --yes && systemctl --user start quotapus-sync-quota.service",
      )

      const timerInactiveDisabled = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, PATH: fakeBin },
        now,
        platform: "linux",
        runCmd: (_cmd, args) =>
          args.includes("show")
            ? { status: 0, stdout: "ActiveState=inactive\nSubState=dead", stderr: "" }
            : { status: 1, stdout: "disabled", stderr: "" },
      })
      assert.equal(timerInactiveDisabled.ok, false)
      assert.match(timerInactiveDisabled.detail, /inactive and disabled/)
      assert.match(
        timerInactiveDisabled.remediation ?? "",
        /systemctl --user enable --now quotapus-sync-quota\.timer && quotapus sync-quota/,
      )

      const timerActiveDisabled = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, PATH: fakeBin },
        now,
        platform: "linux",
        runCmd: (_cmd, args) =>
          args.includes("show")
            ? { status: 0, stdout: "ActiveState=active\nSubState=waiting", stderr: "" }
            : { status: 1, stdout: "disabled", stderr: "" },
      })
      assert.equal(timerActiveDisabled.ok, false)
      assert.match(timerActiveDisabled.detail, /active but disabled/)
      assert.equal(timerActiveDisabled.remediation, "systemctl --user enable quotapus-sync-quota.timer")

      const timerUnreachableBus = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, PATH: fakeBin },
        now,
        platform: "linux",
        runCmd: () => ({ status: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" }),
      })
      assert.equal(timerUnreachableBus.ok, true)
      assert.match(timerUnreachableBus.detail, /periodic sync installed/)
      uninstallSyncQuotaSchedule({ platform: "linux", env, runCmd: OK_CMD })

      const viaEnvVar = checkQuotaFreshnessDoctor({
        stateDir,
        env: {
          ...env,
          QUOTAPUS_REMOTE_URL: ["https://", "alice", ":", "hidden", "@", "quota.example.test:8791/extra?k=v"].join(""),
        },
        now,
        platform: "linux",
      })
      assert.equal(viaEnvVar.ok, true)
      assert.match(viaEnvVar.detail, /https:\/\/quota\.example\.test:8791 \(via env\)/)
      assert.equal(viaEnvVar.detail.includes("hidden"), false)

      // Loopback QUOTAPUS_REMOTE_URL still inspects local snapshots normally.
      const viaLoopback = checkQuotaFreshnessDoctor({
        stateDir,
        env: { ...env, QUOTAPUS_REMOTE_URL: "http://127.0.0.1:8791" },
        now,
        platform: "linux",
      })
      assert.equal(viaLoopback.ok, false)
      rmSync(join(remoteDir, "remote.env"))

      recordQuotaSnapshot(stateDir, {
        subscription: "claude",
        label: "Claude",
        source: "claude-statusline",
        readAt: "2026-12-25T17:55:00.000Z",
        windows: [{ model: "claude", window: "5h", shareLeft: 0.7, resetAt: "2026-12-25T22:00:00.000Z" }],
      })
      const mixed = checkQuotaFreshnessDoctor({ stateDir, env, now, platform: "linux" })
      assert.equal(mixed.ok, true)
      assert.match(mixed.detail, /fresh snapshots: claude/)
      assert.match(mixed.detail, /stale: google/)

      // Even when local snapshots are currently fresh, an elapsed systemd timer fails doctor with remediation.
      installSyncQuotaSchedule({ yes: true, platform: "linux", env, runCmd: OK_CMD })
      const freshButElapsed = checkQuotaFreshnessDoctor({
        stateDir,
        env,
        now,
        platform: "linux",
        runCmd: (_cmd, args) => ({
          status: 0,
          stdout: args.includes("show") ? "ActiveState=active\nSubState=elapsed" : "enabled",
          stderr: "",
        }),
      })
      assert.equal(freshButElapsed.ok, false)
      assert.match(freshButElapsed.detail, /active \(elapsed\)/)
      assert.equal(
        freshButElapsed.remediation,
        "quotapus sync-quota install --yes && systemctl --user start quotapus-sync-quota.service",
      )
      uninstallSyncQuotaSchedule({ platform: "linux", env, runCmd: OK_CMD })

      assert.match(checkRizzstructionsDoctor({ env, registryPath }).detail, /not installed/)

      mkdirSync(join(env.XDG_CONFIG_HOME!, "cmoniq"), { recursive: true })
      writeFileSync(registryPath, JSON.stringify({ version: 1, tools: { rizzstructions: { enabled: true } } }), "utf8")
      const rizzPaused = checkRizzstructionsDoctor({ env, registryPath })
      assert.equal(rizzPaused.ok, true)
      assert.equal(rizzPaused.remediation, "rizzstructions doctor")

      const rizzStateDir = join(env.XDG_STATE_HOME!, "rizzstructions")
      mkdirSync(rizzStateDir, { recursive: true })
      writeFileSync(join(rizzStateDir, "service.json"), JSON.stringify({ url: "http://127.0.0.1:43123", pid: process.pid }), "utf8")
      assert.match(checkRizzstructionsDoctor({ env, registryPath }).detail, /reachable at http:\/\/127\.0\.0\.1:43123/)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("renders OnActiveSec= in systemd timer and detects SubState=elapsed in inspectSystemdSyncTimer", () => {
    const rendered = renderSystemdSyncTimer(10)
    assert.match(rendered, new RegExp(`^OnBootSec=${SYSTEMD_TIMER_ON_BOOT_MINUTES}min$`, "m"))
    assert.match(rendered, new RegExp(`^OnActiveSec=${SYSTEMD_TIMER_ON_ACTIVE_MINUTES}min$`, "m"))
    assert.match(rendered, /^OnUnitActiveSec=10min$/m)

    const recordedCalls: Array<readonly string[]> = []
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => {
        recordedCalls.push(args)
        return {
          status: 0,
          stdout: args.includes("show") ? "ActiveState=active\nSubState=waiting" : "enabled",
          stderr: "",
        }
      }),
      "active",
    )
    assert.deepEqual(recordedCalls[0], [
      "--user",
      "show",
      "-p",
      "ActiveState",
      "-p",
      "SubState",
      "quotapus-sync-quota.timer",
    ])
    assert.deepEqual(recordedCalls[1], ["--user", "is-enabled", "quotapus-sync-quota.timer"])

    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: 0,
        stdout: args.includes("show") ? "ActiveState=active\nSubState=running" : "enabled",
        stderr: "",
      })),
      "active",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: 0,
        stdout: args.includes("show") ? "ActiveState=active\nSubState=elapsed" : "enabled",
        stderr: "",
      })),
      "elapsed",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: args.includes("show") ? 0 : 1,
        stdout: args.includes("show") ? "ActiveState=active\nSubState=elapsed" : "disabled",
        stderr: "",
      })),
      "elapsed",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: args.includes("show") ? 0 : 1,
        stdout: args.includes("show") ? "ActiveState=active\nSubState=waiting" : "disabled",
        stderr: "",
      })),
      "disabled",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: 0,
        stdout: args.includes("show") ? "ActiveState=inactive\nSubState=dead" : "enabled",
        stderr: "",
      })),
      "inactive",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, (_cmd, args) => ({
        status: args.includes("show") ? 0 : 1,
        stdout: args.includes("show") ? "ActiveState=inactive\nSubState=dead" : "disabled",
        stderr: "",
      })),
      "inactive-disabled",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, () => ({
        status: 1,
        stdout: "",
        stderr: "Failed to connect to bus: No medium found",
      })),
      "unverified",
    )
    assert.equal(
      inspectSystemdSyncTimer({}, () => ({
        status: 0,
        stdout: "",
        stderr: "",
      })),
      "unverified",
    )
  })
})
