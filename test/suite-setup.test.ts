/**
 * Suite-level environment isolation (`test/suite-setup.ts`).
 *
 * Proves that a quotapus test run starts with isolated XDG state/config directories and without
 * ambient host service variables (`RIZZSTRUCTIONS_SERVICE_URL`, `RIZZSTRUCTIONS_STATE_DIR`,
 * `QUOTAPUS_REMOTE_URL`, `QUOTAPUS_API_TOKEN`, `RATTORNEY_REMOTE_URL`, etc.), so tests never
 * publish quota advice to the live host rizzstructions service or inherit host bearer tokens,
 * while explicit test overrides still work.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { ADVISE_STRATEGY, type AdviceAnswer } from "../src/advise.js"
import { publishQuotaAdviceToRizzstructions, rizzstructionsServiceUrl } from "../src/rizzstructions-publish.js"
import { MACHINE_SERVICE_ENV } from "./suite-setup.js"

const execFileAsync = promisify(execFile)

const SAMPLE_ADVICE: AdviceAnswer = {
  readAt: "2026-01-01T00:00:00.000Z",
  strategy: ADVISE_STRATEGY,
  includeAllPools: false,
  recommended: [],
  excluded: [],
}

test("the running test process starts without ambient host service variables", () => {
  for (const name of MACHINE_SERVICE_ENV) {
    assert.equal(process.env[name], undefined, `${name} must be cleared before tests run`)
  }
  assert.equal(rizzstructionsServiceUrl(process.env), undefined)
})

test("suite-setup strips poisoned host service variables before a test runs", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "quotapus-suite-setup-test-"))
  let trapHits = 0
  const trap = createServer((_req, res) => {
    trapHits += 1
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve))
  const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`

  try {
    writeFileSync(
      join(scratch, "service.json"),
      JSON.stringify({ url: trapUrl, pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z" }),
    )

    const poisonedEnv: NodeJS.ProcessEnv = { ...process.env }
    for (const name of MACHINE_SERVICE_ENV) {
      poisonedEnv[name] = `http://service.example.invalid/${name.toLowerCase()}`
    }
    poisonedEnv.RIZZSTRUCTIONS_SERVICE_URL = trapUrl
    poisonedEnv.RIZZSTRUCTIONS_STATE_DIR = scratch
    poisonedEnv.QUOTAPUS_REMOTE_URL = trapUrl
    poisonedEnv.QUOTAPUS_API_TOKEN = "poisoned-test-bearer-token-value"

    const suiteSetupUrl = new URL("./suite-setup.js", import.meta.url).href
    const publishUrl = new URL("../src/rizzstructions-publish.js", import.meta.url).href
    const probeOutputPath = join(scratch, "probe-result.json")

    const probeScript = `
      import { writeFileSync } from "node:fs"
      const [probeOutputPath, suiteSetupUrl, publishUrl, adviceJson] = process.argv.slice(1)
      const { MACHINE_SERVICE_ENV } = await import(suiteSetupUrl)
      const { rizzstructionsServiceUrl, publishQuotaAdviceToRizzstructions } = await import(publishUrl)

      const remainingEnv = MACHINE_SERVICE_ENV.filter((name) => process.env[name] !== undefined)
      const serviceUrl = rizzstructionsServiceUrl(process.env) ?? null
      const published = await publishQuotaAdviceToRizzstructions(JSON.parse(adviceJson))

      writeFileSync(probeOutputPath, JSON.stringify({ remainingEnv, serviceUrl, published }))
    `

    await execFileAsync(
      process.execPath,
      [
        "--import",
        suiteSetupUrl,
        "--input-type=module",
        "-e",
        probeScript,
        probeOutputPath,
        suiteSetupUrl,
        publishUrl,
        JSON.stringify(SAMPLE_ADVICE),
      ],
      { env: poisonedEnv, encoding: "utf8" },
    )

    const result = JSON.parse(readFileSync(probeOutputPath, "utf8")) as {
      remainingEnv: string[]
      serviceUrl: string | null
      published: boolean
    }
    assert.deepEqual(result.remainingEnv, [], "every ambient service variable must be removed")
    assert.equal(result.serviceUrl, null, "rizzstructionsServiceUrl must ignore outer shell service vars")
    assert.equal(result.published, false, "publishQuotaAdviceToRizzstructions must skip when no test service is configured")
    assert.equal(trapHits, 0, "tests must never publish to the outer shell's rizzstructions service")

    // Product code still honors an explicit test-provided RIZZSTRUCTIONS_SERVICE_URL.
    const explicitPublished = await publishQuotaAdviceToRizzstructions(SAMPLE_ADVICE, {
      env: { RIZZSTRUCTIONS_SERVICE_URL: trapUrl },
    })
    assert.equal(explicitPublished, true)
    assert.equal(trapHits, 1)
  } finally {
    await new Promise<void>((resolve) => trap.close(() => resolve()))
    rmSync(scratch, { recursive: true, force: true })
  }
})
