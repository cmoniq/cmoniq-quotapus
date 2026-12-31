/**
 * The lines of quotapus: the outcome line of a call and the failure that ends one (WF-QTP-01).
 *
 * Every test writes its archive in the scratch of the tests: the archive of the machine is
 * never written by a test.
 */

import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { CALL_FIELDS } from "../src/call-outcome.js"
import {
  archiveFolderOfTestRun,
  assertEveryField,
  buildConfigFor,
  call,
  fieldsOfLine,
  readArchiveLines,
  runCli,
  startServer,
  useScratchLogger,
} from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

describe("the outcome line of a call", () => {
  it("names every field of the row when the call is answered (SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "reqoncile",
      model: "minimax-m3.1-flash",
      messages: [{ role: "user", content: "audit this" }],
    })

    assert.equal(answer.status, 200)
    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const line = lines.find((entry) => entry.includes("quotapus.call.answered"))
    assert.ok(line, `expected quotapus.call.answered in:\n${lines.join("\n")}`)
    assertEveryField(line, CALL_FIELDS)
    assert.doesNotMatch(line, /=missing/)
    assert.equal(fieldsOfLine(line).event, "quotapus.call.answered")
  })

  it("names every field of the row when the call is refused (SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "reqoncile",
      model: "unconfigured-model",
      messages: [{}],
    })

    assert.equal(answer.status, 400)
    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const line = lines.find((entry) => entry.includes("quotapus.call.refused"))
    assert.ok(line, `expected quotapus.call.refused in:\n${lines.join("\n")}`)
    assertEveryField(line, CALL_FIELDS)
    assert.doesNotMatch(line, /=missing/)
    assert.equal(fieldsOfLine(line).event, "quotapus.call.refused")
  })
})

describe("the failure of a call", () => {
  it("is an ERROR line with its event and its cause (SRQ-QTP-006)", async () => {
    const logDir = useScratchLogger()
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.mode = "server_error"
    const { server, port } = await startServer(buildConfigFor(address))

    const answer = await call(port, {
      caller: "reqoncile",
      model: "minimax-m3.1-flash",
      messages: [{}],
    })

    assert.equal(answer.status, 502)
    await server.close()
    await standIn.stop()

    const lines = readArchiveLines(logDir)
    const line = lines.find((entry) => entry.includes("quotapus.call.failed"))
    assert.ok(line, `expected quotapus.call.failed in:\n${lines.join("\n")}`)
    assert.match(line, /\| ERROR/)
    assert.equal(fieldsOfLine(line).event, "quotapus.call.failed")
    assert.match(fieldsOfLine(line).reason ?? "", /the provider is busy/)
    assertEveryField(line, CALL_FIELDS)
  })
})

describe("the run of the command line", () => {
  it("writes the refusal as an ERROR line with its event and its cause (SRQ-QTP-007)", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "quotapus-run-"))
    const answer = await runCli(["bogus"], { TMPDIR: scratch })

    assert.equal(answer.code, 2)
    const lines = readArchiveLines(archiveFolderOfTestRun(scratch))
    const line = lines.find((entry) => entry.includes("quotapus.command.refused"))
    assert.ok(line, `expected quotapus.command.refused in:\n${lines.join("\n")}`)
    assert.match(line, /\| ERROR/)
    assert.equal(fieldsOfLine(line).event, "quotapus.command.refused")
    // The cause of the refusal travels in the line: the word that was not known.
    assert.match(line, /bogus/)
    assert.doesNotMatch(line, /=missing/)
  })

  it("ends with the exit code of the run (SRQ-QTP-007)", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "quotapus-run-"))
    const answer = await runCli(["bogus"], { TMPDIR: scratch })

    assert.equal(answer.code, 2)
    const lines = readArchiveLines(archiveFolderOfTestRun(scratch))
    const line = lines.find((entry) => entry.includes("quotapus.run.finished"))
    assert.ok(line, `expected quotapus.run.finished in:\n${lines.join("\n")}`)
    assert.equal(fieldsOfLine(line).exit_code, "2")
  })
})
