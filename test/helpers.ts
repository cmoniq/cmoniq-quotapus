/**
 * The fixtures of the tests of quotapus.
 *
 * Every test runs against the local stand-in of the provider: no test calls a real model
 * and no test spends a token of the subscription (the chain of PLAN-10 forbids both before
 * the question of step 6 is answered).
 *
 * The value of the key in the tests is invented. It is not a credential: it proves that
 * the key goes into the header of the call and into nothing else.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { after } from "node:test"
import { type QuotapusConfig } from "../src/config.js"
import { closeLogger, createQuotapusLogger, setLogger } from "../src/logger.js"
import { QuotapusServer } from "../src/server.js"

/** The invented key of the tests — not a credential. */
export const KEY = "the-invented-key-of-the-test"

/** The scratch directory of the tests: every test writes its files there and nowhere else. */
export const scratch = mkdtempSync(join(tmpdir(), "quotapus-test-"))

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** Counter for isolated cmon-logging archive directories in tests. */
let logCounter = 0

/** A configuration that serves the tests. */
export function buildConfig(overrides: Partial<QuotapusConfig> = {}): QuotapusConfig {
  return {
    port: 0,
    upstream: { baseUrl: "http://127.0.0.1:1/v1", provider: "minimax", timeoutSeconds: 5 },
    allowedModels: ["minimax-m3.1-flash", "MiniMax-M4"],
    subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
    batchRooms: { minimax: { fiveHourMax: 0.2, room: "general", windowOrder: "latest-first" } },
    ...overrides,
  }
}

/** Attach an isolated cmon-logging archive directory for a test and return its path. */
export function useScratchLogger(): string {
  logCounter += 1
  const dir = join(scratch, `logs-${logCounter}`)
  closeLogger()
  setLogger(createQuotapusLogger({ logDir: dir, console: false }))
  return dir
}

/** Read all archived cmon-logging lines written under `logDir`. */
export function readArchiveLines(logDir: string): string[] {
  closeLogger()
  try {
    const files = readdirSync(logDir)
      .filter((f) => f.endsWith(".log"))
      .sort()
    return files.flatMap((f) =>
      readFileSync(join(logDir, f), "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0),
    )
  } catch {
    return []
  }
}

/**
 * The fields of a text line of the archive.
 *
 * The line of the archive holds its columns separated by " | ": the fields are the tokens
 * of the sixth column. A value with a space in it is written between quotes.
 */
export function fieldsOfLine(line: string): Record<string, string> {
  const column = line.split(" | ")[5] ?? ""
  const fields: Record<string, string> = {}
  for (const match of column.matchAll(/(?:^|\s)([a-z_]+)=("(?:[^"\\]|\\.)*"|[^\s]+)/g)) {
    fields[match[1]] = match[2]
  }
  return fields
}

/**
 * Assert that the line names every field of the list, and that no field of it is missing.
 *
 * A field that the program never gave is written as `missing`: the line of a piece of work
 * that waits for its caller names every field of its list.
 */
export function assertEveryField(line: string, fields: readonly string[]): void {
  const values = fieldsOfLine(line)
  for (const field of fields) {
    assert.ok(field in values, `the line has no field ${field}:\n${line}`)
    assert.notEqual(values[field], "missing", `the field ${field} is missing:\n${line}`)
  }
}

/** The entry of the built command line of quotapus. */
const CLI_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js")

/** The answer of a run of the command line of quotapus. */
export interface CliAnswer {
  /** The code the process ended with. */
  readonly code: number
  /** What the process wrote to the output. */
  readonly stdout: string
  /** What the process wrote to the error output. */
  readonly stderr: string
}

/**
 * Run the command line of quotapus and give the answer of the process.
 *
 * The process is the real one: the test speaks to the built command line as a developer
 * does. The warnings of the runtime are silenced: the planning of the batch tasks reads a
 * database of the experimental module of node, and its warning would drown the answer of
 * the command line.
 *
 * The environment of the run is the environment of the test, with the changes of the
 * caller. The archive of the run follows `TMPDIR`: a test that names a folder of its own
 * keeps the archive of the run out of the folder of the machine.
 */
export async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<CliAnswer> {
  const child = spawn(process.execPath, ["--no-warnings", CLI_ENTRY, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      QUOTAPUS_EXTENSION: "",
      CMONIQ_TOOLS_FILE: join(scratch, "cli-tools.json"),
      RATTORNEY_STORE_BACKEND: "local",
      RATTORNEY_SQLITE_PATH: join(scratch, "cli-rattorney.sqlite"),
      RATTORNEY_REMOTE_URL: "",
      ...env,
    },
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

/**
 * The folder in which the archive of a test run of quotapus is written.
 *
 * The library sends the archive of a test run below the temp folder (SRQ-CLG-019): the
 * folder of the machine keeps no line of a test.
 */
export function archiveFolderOfTestRun(tempDir: string): string {
  return join(tempDir, "cmon-logging-tests", "quotapus")
}

/** A configuration whose upstream is the address of a stand-in. */
export function buildConfigFor(address: string): QuotapusConfig {
  return buildConfig({ upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 } })
}

/** Call the server and read the answer. */
export async function call(
  port: number,
  body: unknown,
  path = "/v1/chat/completions",
): Promise<{ status: number; body: any }> {
  const withoutBody = body === undefined
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: withoutBody ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(withoutBody ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text.length > 0 ? JSON.parse(text) : undefined }
}

/** Wait until a condition holds, or give up. */
export async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25))
  }
  return condition()
}

/** A server that answers the calls of the tests. */
export async function startServer(
  config: QuotapusConfig,
  options: { readonly subscriptionKey?: (name: string) => string | undefined } = {},
): Promise<{ server: QuotapusServer; port: number }> {
  const server = new QuotapusServer({
    config: () => config,
    providerKey: () => KEY,
    ...(options.subscriptionKey ? { subscriptionKey: options.subscriptionKey } : {}),
  })
  const port = await server.listen(0)
  return { server, port }
}
