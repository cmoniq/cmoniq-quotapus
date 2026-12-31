/** CLI command and extension-seam tests for quotapus (WF-QTP-05). */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { runCli as invokeCli } from "../src/cli.js"
import { loadQuotapusExtension } from "../src/extension.js"
import { runCli, scratch } from "./helpers.js"

/** Run `quotapus` CLI in-process while capturing stdout and stderr. */
async function captureCli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  const origOut = process.stdout.write
  const origErr = process.stderr.write
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stderr.write
  try {
    const code = await invokeCli([...args])
    return { code, stdout: out.join(""), stderr: err.join("") }
  } finally {
    process.stdout.write = origOut
    process.stderr.write = origErr
  }
}

/**
 * The levels of the command line of quotapus — the tests of the rows SRQ-HRN-093 and
 * SRQ-HRN-094.
 *
 * The tests walk every level of the command line with `--help` and with `-h`, and they
 * offer the command line a word that it does not know. The command line of quotapus reads
 * no key in these tests: the usage of a level is printed before anything is read.
 */

/** The levels of the command line of quotapus, with the word that names each of them. */
const LEVELS: readonly (readonly string[])[] = [
  [],
  ["serve"],
  ["check"],
  ["limits"],
  ["advise"],
  ["fit"],
  ["advise", "dismiss"],
  ["unreserved"],
  ["sync-activity"],
  ["sync-quota"],
  ["sync-quota", "install"],
  ["sync-quota", "uninstall"],
  ["init"],
  ["update"],
  ["doctor"],
  ["uninstall"],
  ["help"],
  ["version"],
]

test("TST-HRN-093: every level of the command line prints its own usage and does nothing else", async () => {
  for (const level of LEVELS) {
    for (const option of ["--help", "-h"]) {
      const answer = await captureCli([...level, option])
      const name = level.length > 0 ? `quotapus ${level.join(" ")}` : "quotapus"
      if (answer.code !== 0) {
        throw new Error(`${name} ${option} answered with the code ${answer.code}: ${answer.stderr}`)
      }
      if (!answer.stdout.includes(name)) {
        throw new Error(`${name} ${option} printed no usage of its level: ${answer.stdout}`)
      }
      if (answer.stdout.includes("listens on")) {
        throw new Error(`${name} ${option} did more than printing the usage`)
      }
      if (answer.stderr !== "") {
        throw new Error(`${name} ${option} wrote to the error output: ${answer.stderr}`)
      }
    }
  }
})

test("TST-HRN-094: an unknown command is refused, named, and answered with the words of the level", async () => {
  const answer = await captureCli(["bogus"])
  if (answer.code !== 2) {
    throw new Error(`the unknown command answered with the code ${answer.code}: ${answer.stderr}`)
  }
  if (!answer.stderr.includes("unknown command: bogus")) {
    throw new Error(`the unknown command was not named: ${answer.stderr}`)
  }
  if (!answer.stderr.includes("commands of this level:")) {
    throw new Error(`the refusal did not list the words of the level: ${answer.stderr}`)
  }
  // The refusal carries its verdict and its way out (write-good-error-messages).
  if (!answer.stderr.startsWith("REFUSED:")) {
    throw new Error(`the refusal carries no verdict: ${answer.stderr}`)
  }
  if (!answer.stderr.includes("The way out:")) {
    throw new Error(`the refusal carries no way out: ${answer.stderr}`)
  }
  for (const word of ["serve", "check", "limits", "init", "update", "doctor", "uninstall"]) {
    if (!answer.stderr.includes(word)) {
      throw new Error(`the refusal did not list the word ${word}: ${answer.stderr}`)
    }
  }
  if (answer.stdout !== "") {
    throw new Error(`the unknown command printed something: ${answer.stdout}`)
  }
})

test("TST-HRN-094: an unknown flag is refused, named, and answered with the flags of the level", async () => {
  const atRoot = await captureCli(["--bogus"])
  if (atRoot.code !== 2) {
    throw new Error(`the unknown flag answered with the code ${atRoot.code}: ${atRoot.stderr}`)
  }
  if (!atRoot.stderr.includes("unknown flag: --bogus")) {
    throw new Error(`the unknown flag was not named: ${atRoot.stderr}`)
  }

  const atLimits = await captureCli(["limits", "--bogus"])
  if (atLimits.code !== 2) {
    throw new Error(`the unknown flag answered with the code ${atLimits.code}: ${atLimits.stderr}`)
  }
  if (!atLimits.stderr.includes("unknown flag: --bogus")) {
    throw new Error(`the unknown flag was not named: ${atLimits.stderr}`)
  }
  if (
    !atLimits.stderr.includes(
      "flags of this level: --config, --history, --summary, --subscription, --since, --until, --limit, --json",
    )
  ) {
    throw new Error(`the refusal did not list the flags of the level: ${atLimits.stderr}`)
  }
  // The refusal carries its verdict and its way out (write-good-error-messages).
  if (!atLimits.stderr.startsWith("REFUSED:")) {
    throw new Error(`the refusal carries no verdict: ${atLimits.stderr}`)
  }
  if (!atLimits.stderr.includes("The way out:")) {
    throw new Error(`the refusal carries no way out: ${atLimits.stderr}`)
  }
})

test("quotapus version and --version report the version from package.json", async () => {
  const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url))
  const expected = (JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }).version

  const byCommand = await runCli(["version"])
  assert.equal(byCommand.code, 0)
  assert.equal(byCommand.stdout.trim(), expected)

  const byFlag = await captureCli(["--version"])
  assert.equal(byFlag.code, 0)
  assert.equal(byFlag.stdout.trim(), expected)
})

test("loadQuotapusExtension returns undefined when disabled or missing", async () => {
  assert.equal(await loadQuotapusExtension(""), undefined)
  assert.equal(await loadQuotapusExtension("@cmoniq/cmoniq-quotapus-nonexistent-ext"), undefined)
})

test("quotapus uninstall refuses unknown flags even after boolean flags", async () => {
  const answer = await captureCli(["uninstall", "--purge", "--bogus"])
  assert.equal(answer.code, 2)
  assert.match(answer.stderr, /^REFUSED:/)
  assert.match(answer.stderr, /unknown flag: --bogus/)
  assert.match(answer.stderr, /flags of this level: --config, --purge, --json/)
})

test("quotapus uninstall removes only the quotapus registry entry and keeps config unless --purge", async () => {
  const registryPath = join(scratch, "uninstall-registry.json")
  const configPath = join(scratch, "uninstall-config.json")
  writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      tools: {
        quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: true, models: ["MiniMax-M4"] },
        "other-tool": { package: "@cmoniq/cmoniq-other", enabled: true },
      },
    }),
  )
  writeFileSync(configPath, "{}")

  const uninstallHome = join(scratch, "uninstall-home")
  const uninstallEnv = {
    CMONIQ_TOOLS_FILE: registryPath,
    HOME: uninstallHome,
    XDG_CONFIG_HOME: join(uninstallHome, ".config"),
    XDG_STATE_HOME: join(uninstallHome, ".local", "state"),
    CLAUDE_CONFIG_DIR: join(uninstallHome, ".claude"),
  }
  const keepRun = await runCli(["uninstall", "--config", configPath, "--json"], uninstallEnv)
  assert.equal(keepRun.code, 0, keepRun.stderr)
  const keepReport = JSON.parse(keepRun.stdout) as {
    ok: boolean
    registryRemoved: boolean
    kept: string[]
    purged: string[]
  }
  assert.equal(keepReport.ok, true)
  assert.equal(keepReport.registryRemoved, true)
  assert.deepEqual(keepReport.kept, [configPath])
  assert.deepEqual(keepReport.purged, [])
  assert.equal(existsSync(configPath), true)
  const afterKeep = readCmoniqToolsRegistry(registryPath)
  assert.equal(afterKeep.tools["quotapus"], undefined)
  assert.deepEqual(afterKeep.tools["other-tool"], { package: "@cmoniq/cmoniq-other", enabled: true })

  const purgeRun = await runCli(["uninstall", "--config", configPath, "--purge", "--json"], uninstallEnv)
  assert.equal(purgeRun.code, 0, purgeRun.stderr)
  const purgeReport = JSON.parse(purgeRun.stdout) as {
    ok: boolean
    registryRemoved: boolean
    kept: string[]
    purged: string[]
  }
  assert.equal(purgeReport.ok, true)
  assert.equal(purgeReport.registryRemoved, false)
  assert.deepEqual(purgeReport.kept, [])
  assert.deepEqual(purgeReport.purged, [configPath])
  assert.equal(existsSync(configPath), false)
})

test("quotapus --help hides multi-machine commands in solo mode and reveals them with --all or remote/Pro config", async () => {
  const soloHome = join(scratch, "help-solo-home")
  const soloEnv = {
    HOME: soloHome,
    XDG_CONFIG_HOME: join(soloHome, ".config"),
    XDG_DATA_HOME: join(soloHome, ".local", "share"),
    CMONIQ_TOOLS_FILE: join(soloHome, ".config", "cmoniq", "cmoniq-tools.json"),
    QUOTAPUS_REMOTE_URL: "",
    QUOTAPUS_EXTENSION: "",
  }

  // Default solo help omits unreserved and sync-activity while listing all local solo commands.
  const soloHelp = await runCli(["--help"], soloEnv)
  assert.equal(soloHelp.code, 0, soloHelp.stderr)
  for (const cmd of ["init", "doctor", "check", "serve", "limits", "advise", "sync-quota", "update", "uninstall"]) {
    assert.match(soloHelp.stdout, new RegExp(`quotapus ${cmd}\\b`), `expected solo command ${cmd} in --help`)
  }
  assert.doesNotMatch(soloHelp.stdout, /\bunreserved\b/)
  assert.doesNotMatch(soloHelp.stdout, /\bsync-activity\b/)

  // Explicit --help --all and help --all reveal both commands.
  const allFlagHelp = await runCli(["--help", "--all"], soloEnv)
  assert.equal(allFlagHelp.code, 0, allFlagHelp.stderr)
  assert.match(allFlagHelp.stdout, /quotapus unreserved\b/)
  assert.match(allFlagHelp.stdout, /quotapus sync-activity\b/)

  const helpAllCmd = await runCli(["help", "--all"], soloEnv)
  assert.equal(helpAllCmd.code, 0, helpAllCmd.stderr)
  assert.match(helpAllCmd.stdout, /quotapus unreserved\b/)
  assert.match(helpAllCmd.stdout, /quotapus sync-activity\b/)

  // QUOTAPUS_REMOTE_URL reveals both commands automatically.
  const remoteUrlHelp = await runCli(["--help"], {
    ...soloEnv,
    QUOTAPUS_REMOTE_URL: "https://quotapus.example.com",
  })
  assert.equal(remoteUrlHelp.code, 0, remoteUrlHelp.stderr)
  assert.match(remoteUrlHelp.stdout, /quotapus unreserved\b/)
  assert.match(remoteUrlHelp.stdout, /quotapus sync-activity\b/)

  // ~/.config/quotapus/remote.env reveals both commands automatically when QUOTAPUS_REMOTE_URL is unset.
  const remoteEnvHome = join(scratch, "help-remote-env-home")
  const remoteEnvDir = join(remoteEnvHome, ".config", "quotapus")
  mkdirSync(remoteEnvDir, { recursive: true })
  writeFileSync(join(remoteEnvDir, "remote.env"), "QUOTAPUS_REMOTE_URL=https://remote.example.com\n", "utf8")
  const remoteFileHelp = await runCli(["--help"], {
    HOME: remoteEnvHome,
    XDG_CONFIG_HOME: join(remoteEnvHome, ".config"),
    XDG_DATA_HOME: join(remoteEnvHome, ".local", "share"),
    CMONIQ_TOOLS_FILE: join(remoteEnvHome, ".config", "cmoniq", "cmoniq-tools.json"),
    QUOTAPUS_EXTENSION: "",
  })
  assert.equal(remoteFileHelp.code, 0, remoteFileHelp.stderr)
  assert.match(remoteFileHelp.stdout, /quotapus unreserved\b/)
  assert.match(remoteFileHelp.stdout, /quotapus sync-activity\b/)

  // quotapus-pro registered in cmoniq-tools.json reveals both commands automatically.
  const proHome = join(scratch, "help-pro-home")
  const proToolsPath = join(proHome, ".config", "cmoniq", "cmoniq-tools.json")
  mkdirSync(join(proHome, ".config", "cmoniq"), { recursive: true })
  writeFileSync(
    proToolsPath,
    JSON.stringify({ version: 1, tools: { "quotapus-pro": { enabled: true } } }),
    "utf8",
  )
  const proHelp = await runCli(["--help"], {
    ...soloEnv,
    HOME: proHome,
    XDG_CONFIG_HOME: join(proHome, ".config"),
    XDG_DATA_HOME: join(proHome, ".local", "share"),
    CMONIQ_TOOLS_FILE: proToolsPath,
  })
  assert.equal(proHelp.code, 0, proHelp.stderr)
  assert.match(proHelp.stdout, /quotapus unreserved\b/)
  assert.match(proHelp.stdout, /quotapus sync-activity\b/)

  // Direct invocation of unreserved and sync-activity works identically in solo mode.
  const unreservedHelp = await runCli(["unreserved", "--help"], soloEnv)
  assert.equal(unreservedHelp.code, 0, unreservedHelp.stderr)
  assert.match(unreservedHelp.stdout, /quotapus unreserved/)

  const syncActivityHelp = await runCli(["sync-activity", "--help"], soloEnv)
  assert.equal(syncActivityHelp.code, 0, syncActivityHelp.stderr)
  assert.match(syncActivityHelp.stdout, /quotapus sync-activity/)
})
