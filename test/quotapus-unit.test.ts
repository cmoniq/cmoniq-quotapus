/** Systemd user unit installation tests for quotapus (SRQ-QTP-009, WF-QTP-07). */
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"

/**
 * The unit of quotapus — the tests of the row SRQ-QTP-009.
 *
 * The unit runs the process with the session of the user. The process has no shell to
 * inherit the path of the session from, so the unit names the path of the tools of the
 * user itself: the planning of the batch tasks runs `rattorney`, and without the path the
 * planning failed every 15 minutes on 2026-12-10 with "spawn rattorney ENOENT".
 *
 * The tests write the unit into a scratch file: they touch no unit of the machine.
 */

const here = dirname(fileURLToPath(import.meta.url))
const writer = join(here, "..", "..", "scripts", "write_unit_file.sh")
const scratch = mkdtempSync(join(tmpdir(), "quotapus-unit-test-"))
const FAKE_HOME = "/home/developer"

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** The answers of the writer of the unit. */
async function writeUnit(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn("bash", [writer, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: FAKE_HOME },
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk
  })
  const code = await new Promise<number>((resolve) => {
    child.on("close", (value: number | null) => resolve(value ?? 0))
  })
  return { code, stdout, stderr }
}

test("the unit of quotapus names the path of the tools of the user", async () => {
  const unitFile = join(scratch, "quotapus.service")
  const answer = await writeUnit([
    "--unit-file",
    unitFile,
    "--node",
    "/usr/local/bin/node",
    "--entry",
    "/opt/quotapus/dist/src/cli.js",
    "--config",
    "/home/developer/.config/quotapus/config.json",
  ])
  if (answer.code !== 0) {
    throw new Error(`the writer of the unit answered with the code ${answer.code}: ${answer.stderr}`)
  }
  const unit = readFileSync(unitFile, "utf8")

  if (!unit.includes("ExecStart=/usr/local/bin/node /opt/quotapus/dist/src/cli.js serve --config /home/developer/.config/quotapus/config.json")) {
    throw new Error(`the unit does not run the tool as it was told to:\n${unit}`)
  }
  if (!unit.includes(`Environment="PATH=${FAKE_HOME}/.local/bin:`)) {
    throw new Error(`the unit does not name the local bin of the home in its path:\n${unit}`)
  }
  rmSync(unitFile, { force: true })
})

test("the writer of the unit refuses to write without the file of the unit", async () => {
  const answer = await writeUnit(["--node", "/usr/local/bin/node", "--entry", "/opt/quotapus/dist/src/cli.js"])
  if (answer.code === 0) {
    throw new Error("the writer of the unit wrote a unit without being told where")
  }
  if (!answer.stderr.includes("--unit-file")) {
    throw new Error(`the refusal of the writer does not name the way out: ${answer.stderr}`)
  }
})
