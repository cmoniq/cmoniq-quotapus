import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { loadQuotapusExtension } from "../src/extension.js"
import { runCli } from "./helpers.js"

/**
 * The levels of the command line of quotapus — the tests of the rows SRQ-HRN-093 and
 * SRQ-HRN-094.
 *
 * The tests walk every level of the command line with `--help` and with `-h`, and they
 * offer the command line a word that it does not know. The command line of quotapus reads
 * no key in these tests: the usage of a level is printed before anything is read.
 */

/** The levels of the command line of quotapus, with the word that names each of them. */
const LEVELS: readonly (readonly string[])[] = [[], ["serve"], ["check"], ["limits"], ["help"], ["version"]]

test("TST-HRN-093: every level of the command line prints its own usage and does nothing else", async () => {
  for (const level of LEVELS) {
    for (const option of ["--help", "-h"]) {
      const answer = await runCli([...level, option])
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
  const answer = await runCli(["bogus"])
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
  for (const word of ["serve", "check", "limits"]) {
    if (!answer.stderr.includes(word)) {
      throw new Error(`the refusal did not list the word ${word}: ${answer.stderr}`)
    }
  }
  if (answer.stdout !== "") {
    throw new Error(`the unknown command printed something: ${answer.stdout}`)
  }
})

test("TST-HRN-094: an unknown flag is refused, named, and answered with the flags of the level", async () => {
  const atRoot = await runCli(["--bogus"])
  if (atRoot.code !== 2) {
    throw new Error(`the unknown flag answered with the code ${atRoot.code}: ${atRoot.stderr}`)
  }
  if (!atRoot.stderr.includes("unknown flag: --bogus")) {
    throw new Error(`the unknown flag was not named: ${atRoot.stderr}`)
  }

  const atLimits = await runCli(["limits", "--bogus"])
  if (atLimits.code !== 2) {
    throw new Error(`the unknown flag answered with the code ${atLimits.code}: ${atLimits.stderr}`)
  }
  if (!atLimits.stderr.includes("unknown flag: --bogus")) {
    throw new Error(`the unknown flag was not named: ${atLimits.stderr}`)
  }
  if (!atLimits.stderr.includes("flags of this level: --config, --json")) {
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

  const byFlag = await runCli(["--version"])
  assert.equal(byFlag.code, 0)
  assert.equal(byFlag.stdout.trim(), expected)
})

test("loadQuotapusExtension returns undefined when disabled or missing", async () => {
  assert.equal(await loadQuotapusExtension(""), undefined)
  assert.equal(await loadQuotapusExtension("@cmoniq/cmoniq-quotapus-nonexistent-ext"), undefined)
})
