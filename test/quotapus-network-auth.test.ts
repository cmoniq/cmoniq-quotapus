/**
 * Tests for non-loopback binding, fail-closed token authentication, enriched `/limits`
 * weekly-equivalent capacity, schedule management routes (`/v1/unreserved-windows` and
 * `/v1/activity/:machineId`), and remote CLI commands (SRQ-QTP-018, SRQ-QTP-019, SRQ-QTP-020).
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  QuotapusServer,
  createScheduleRouteHandler,
  parseConfig,
  parseMachineActivitySnapshot,
  readGlobalSubscriptionActivity,
  resolveServerBind,
} from "../src/index.js"
import { buildConfigFor, KEY } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

const CLI = join(import.meta.dirname, "..", "src", "cli.js")
const TEST_TOKEN = "invented-board-quotapus-token-0123456789"
const WRONG_TOKEN = "wrong-token-0000000000000000"

function runCliWithEnv(
  args: readonly string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        QUOTAPUS_EXTENSION: "",
        ...extraEnv,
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
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
  })
}

describe("SRQ-QTP-018: network binding, fail-closed bearer auth, and enriched /limits", () => {
  it("refuses non-loopback bind without a >=16-char QUOTAPUS_API_TOKEN", () => {
    const missing = resolveServerBind({ bindHost: "0.0.0.0" }, {})
    assert.equal(missing.ok, false)
    assert.match(missing.ok ? "" : missing.reason, /QUOTAPUS_API_TOKEN/)

    const short = resolveServerBind({}, { QUOTAPUS_HOST: "0.0.0.0", QUOTAPUS_API_TOKEN: "secret-xyz" })
    assert.equal(short.ok, false)
    assert.match(short.ok ? "" : short.reason, /too short/)
    assert.doesNotMatch(short.ok ? "" : short.reason, /secret-xyz/, "must never leak token value")

    const valid = resolveServerBind({}, { QUOTAPUS_HOST: "0.0.0.0", QUOTAPUS_API_TOKEN: TEST_TOKEN })
    assert.equal(valid.ok, true)
    if (valid.ok) {
      assert.equal(valid.host, "0.0.0.0")
      assert.equal(valid.apiToken, TEST_TOKEN)
    }

    const loopbackDefault = resolveServerBind({}, {})
    assert.equal(loopbackDefault.ok, true)
    if (loopbackDefault.ok) {
      assert.equal(loopbackDefault.host, "127.0.0.1")
      assert.equal(loopbackDefault.apiToken, undefined)
    }
  })

  it("validates fitSafetyFactor and batchPriorities in config.json", () => {
    const base = {
      port: 8791,
      upstream: { baseUrl: "https://api.minimax.io/v1", provider: "minimax", timeoutSeconds: 60 },
      allowedModels: ["minimax-m3.1-flash"],
      subscriptionKeys: { minimax: "env://MINIMAX_API_KEY" },
    }
    const defaults = parseConfig(JSON.stringify(base))
    assert.equal(defaults.ok, true)
    if (defaults.ok) assert.equal(defaults.config.fitSafetyFactor, 1.05)

    const badFactor = parseConfig(JSON.stringify({ ...base, fitSafetyFactor: 0.9 }))
    assert.equal(badFactor.ok, false)
    assert.match(badFactor.ok ? "" : badFactor.reason, /fitSafetyFactor/)

    const badPriority = parseConfig(JSON.stringify({ ...base, batchPriorities: [{}] }))
    assert.equal(badPriority.ok, false)
    assert.match(badPriority.ok ? "" : badPriority.reason, /batchPriorities\[0\]/)

    const validPriorities = parseConfig(
      JSON.stringify({
        ...base,
        fitSafetyFactor: 1.08,
        batchPriorities: [{ chain: "batch-delivery" }, { chain: "audit-plans", project: "reqoncile" }],
      }),
    )
    assert.equal(validPriorities.ok, true)
    if (validPriorities.ok) {
      assert.equal(validPriorities.config.fitSafetyFactor, 1.08)
      assert.equal(validPriorities.config.batchPriorities?.length, 2)
    }
  })

  it("enforces bearer auth on all routes except /health and enriches /limits with weeklyEquivalentLeft", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "quotapus-auth-state-"))
    const provider = new StandInProvider()
    let scheduleChanges = 0
    try {
      const providerUrl = await provider.start()
      const baseCfg = buildConfigFor(providerUrl)
      const config = {
        ...baseCfg,
        batchRooms: {
          minimax: { fiveHourMax: 0.33, room: "general", windowOrder: "latest-first" as const },
        },
        fitSafetyFactor: 1.05,
      }
      const server = new QuotapusServer({
        config: () => config,
        providerKey: () => KEY,
        subscriptionKey: (name) => (name === "minimax" ? KEY : undefined),
        apiToken: TEST_TOKEN,
        extraRoute: createScheduleRouteHandler({
          stateDir: () => stateDir,
          onScheduleChange: () => {
            scheduleChanges += 1
          },
        }),
      })
      const port = await server.listen(0, "127.0.0.1")
      const baseUrl = `http://127.0.0.1:${port}`
      try {
        // /health is open without auth
        const health = await fetch(`${baseUrl}/health`)
        assert.equal(health.status, 200)

        // Protected routes reject missing or wrong tokens with 401
        for (const path of ["/limits", "/v1/models", "/v1/unreserved-windows", "/v1/activity"]) {
          const unauth = await fetch(`${baseUrl}${path}`)
          assert.equal(unauth.status, 401, `${path} must refuse missing auth`)
          const wrong = await fetch(`${baseUrl}${path}`, {
            headers: { authorization: `Bearer ${WRONG_TOKEN}` },
          })
          assert.equal(wrong.status, 401, `${path} must refuse wrong auth`)
        }

        // Authorized /limits includes fiveHourMax, weeklyEquivalentLeft, and fitSafetyFactor
        const limitsRes = await fetch(`${baseUrl}/limits`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(limitsRes.status, 200)
        const limitsBody = (await limitsRes.json()) as {
          fitSafetyFactor: number
          subscriptions: Array<{
            id: string
            windows: Array<{
              id: string
              shareLeft?: number
              fiveHourMax?: number
              weeklyEquivalentLeft?: number
            }>
          }>
        }
        assert.equal(limitsBody.fitSafetyFactor, 1.05)
        const minimax = limitsBody.subscriptions.find((s) => s.id === "minimax")
        assert.ok(minimax)
        const w5h = minimax.windows.find((w) => w.id === "general:5h")
        assert.ok(w5h)
        assert.equal(w5h.fiveHourMax, 0.33)
        assert.ok(
          Math.abs((w5h.weeklyEquivalentLeft ?? 0) - 0.6 * 0.33) < 1e-6,
          `expected weeklyEquivalentLeft ~0.198, got ${w5h.weeklyEquivalentLeft}`,
        )

        // Remote CLI `quotapus limits --json` works via QUOTAPUS_REMOTE_URL + QUOTAPUS_API_TOKEN without local config
        const cliLimits = await runCliWithEnv(["limits", "--json"], {
          QUOTAPUS_REMOTE_URL: baseUrl,
          QUOTAPUS_API_TOKEN: TEST_TOKEN,
          QUOTAPUS_CONFIG: join(stateDir, "does-not-exist.json"),
        })
        assert.equal(cliLimits.status, 0, cliLimits.stderr)
        const parsedCli = JSON.parse(cliLimits.stdout) as { fitSafetyFactor: number }
        assert.equal(parsedCli.fitSafetyFactor, 1.05)

        // Remote CLI `quotapus unreserved add / list / remove` triggers schedule change notifications
        const startIso = new Date(Date.now() + 60_000).toISOString()
        const endIso = new Date(Date.now() + 7_200_000).toISOString()
        const cliAdd = await runCliWithEnv(
          [
            "unreserved",
            "add",
            "--id",
            "xmas-test",
            "--start",
            startIso,
            "--end",
            endIso,
            "--reason",
            "Holiday sprint",
            "--priority",
            "chain=batch-delivery",
            "--priority",
            "chain=audit-plans,project=reqoncile",
            "--json",
          ],
          { QUOTAPUS_REMOTE_URL: baseUrl, QUOTAPUS_API_TOKEN: TEST_TOKEN },
        )
        assert.equal(cliAdd.status, 0, cliAdd.stderr)
        assert.equal(scheduleChanges, 1)

        const cliList = await runCliWithEnv(["unreserved", "list", "--json"], {
          QUOTAPUS_REMOTE_URL: baseUrl,
          QUOTAPUS_API_TOKEN: TEST_TOKEN,
        })
        assert.equal(cliList.status, 0, cliList.stderr)
        const listed = JSON.parse(cliList.stdout) as { windows: Array<{ id: string; priorities: unknown[] }> }
        assert.equal(listed.windows.length, 1)
        assert.equal(listed.windows[0]?.id, "xmas-test")
        assert.equal(listed.windows[0]?.priorities.length, 2)

        // Multi-machine activity union via PUT /v1/activity/:machineId (rejects extra text fields!)
        const hourA = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString()
        const hourB = new Date(Math.floor((Date.now() - 3_600_000) / 3_600_000) * 3_600_000).toISOString()
        const badAct = await fetch(`${baseUrl}/v1/activity/laptop`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriptions: ["minimax"],
            activeHours: [hourA],
            promptText: "forbidden company text",
          }),
        })
        assert.equal(badAct.status, 400, "extra keys must be rejected per PRQ-BRD-003")

        const putA = await fetch(`${baseUrl}/v1/activity/laptop`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ subscriptions: ["minimax"], activeHours: [hourA] }),
        })
        assert.equal(putA.status, 200)
        const putB = await fetch(`${baseUrl}/v1/activity/desktop`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ subscriptions: ["minimax"], activeHours: [hourA, hourB] }),
        })
        assert.equal(putB.status, 200)

        const globalUnion = readGlobalSubscriptionActivity(stateDir, "minimax")
        assert.deepEqual(globalUnion.machineIds, ["desktop", "laptop"])
        assert.equal(globalUnion.times.length, 2, "set union deduplicates shared active hours across machines")

        // Verify GET /v1/activity list schema and GET /v1/activity/:machineId snapshot schema (SRQ-QTP-020)
        const getListRes = await fetch(`${baseUrl}/v1/activity`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(getListRes.status, 200)
        const getListBody = (await getListRes.json()) as {
          machines: Array<{
            machineId: string
            subscriptions: string[]
            activeHourCount: number
            updatedAt: string
          }>
        }
        assert.deepEqual(
          getListBody.machines.map((m) => ({
            machineId: m.machineId,
            subscriptions: m.subscriptions,
            activeHourCount: m.activeHourCount,
          })),
          [
            { machineId: "desktop", subscriptions: ["minimax"], activeHourCount: 2 },
            { machineId: "laptop", subscriptions: ["minimax"], activeHourCount: 1 },
          ],
        )
        assert.ok(getListBody.machines.every((m) => !Number.isNaN(Date.parse(m.updatedAt))))

        const getOneRes = await fetch(`${baseUrl}/v1/activity/desktop`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(getOneRes.status, 200)
        const getOneBody = (await getOneRes.json()) as {
          snapshot: { machineId: string; subscriptions: string[]; activeHours: string[]; updatedAt: string }
        }
        assert.equal(getOneBody.snapshot.machineId, "desktop")
        assert.deepEqual(getOneBody.snapshot.subscriptions, ["minimax"])
        assert.deepEqual(getOneBody.snapshot.activeHours, [hourB, hourA])

        const getMissingRes = await fetch(`${baseUrl}/v1/activity/no-such-host`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
        })
        assert.equal(getMissingRes.status, 404)

        // Future hour timestamps must be rejected strictly (even <1h ahead of now)
        const fixedNow = new Date("2026-12-25T14:30:00.000Z")
        const nextHour = parseMachineActivitySnapshot(
          "laptop",
          { subscriptions: ["minimax"], activeHours: ["2026-12-25T15:00:00.000Z"] },
          fixedNow,
        )
        assert.equal(nextHour.ok, false, "future hour 30m ahead must be refused")
        assert.match(nextHour.ok ? "" : nextHour.reason, /future/)

        const currentHour = parseMachineActivitySnapshot(
          "laptop",
          { subscriptions: ["minimax"], activeHours: ["2026-12-25T14:00:00.000Z"] },
          fixedNow,
        )
        assert.equal(currentHour.ok, true, "current truncated hour (<= now) remains accepted")

        const cliRemove = await runCliWithEnv(["unreserved", "remove", "xmas-test", "--json"], {
          QUOTAPUS_REMOTE_URL: baseUrl,
          QUOTAPUS_API_TOKEN: TEST_TOKEN,
        })
        assert.equal(cliRemove.status, 0, cliRemove.stderr)
      } finally {
        await server.close()
      }
    } finally {
      await provider.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
