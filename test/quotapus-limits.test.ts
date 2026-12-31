/**
 * The tests of the room left in the subscriptions (SRQ-QTP-008, WF-QTP-02).
 *
 * Every test runs against the local stand-in of the provider: no test calls a real
 * model, no test spends a token of the subscription and no test holds a real key. The
 * key of the tests is invented — it proves that the key goes into the header of the call
 * and into nothing else.
 *
 * The stand-in answers in the shape of the real answer of MiniMax: the names of the
 * fields were read from a live call on 2026-12-05, and the reader of the token plan
 * knows them.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { describe, it } from "node:test"
import type { LimitsAnswer } from "../src/limits.js"
import { renderLimits } from "../src/limits-report.js"
import { buildConfigFor, call, KEY, scratch, startServer } from "./helpers.js"
import { StandInProvider } from "./stand-in-minimax.js"

/** The built command of the tool: the tests ask it what it would do. */
const CLI = join(import.meta.dirname, "..", "src", "cli.js")

/**
 * Run the built command of the tool and read what it wrote.
 *
 * The command runs beside the tests and not inside them: the server that answers it lives
 * in the process of the test, and a command that waits for it would wait for ever.
 */
function runCli(args: readonly string[]): Promise<{
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        QUOTAPUS_EXTENSION: "",
        CMONIQ_TOOLS_FILE: join(scratch, "limits-cli-tools.json"),
        RATTORNEY_STORE_BACKEND: "local",
        RATTORNEY_SQLITE_PATH: join(scratch, "limits-cli-rattorney.sqlite"),
        RATTORNEY_REMOTE_URL: "",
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

/** A port that is free now — the process of the test serves on it. */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolvePromise) => probe.listen(0, "127.0.0.1", () => resolvePromise()))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolvePromise) => probe.close(() => resolvePromise()))
  return port
}

/** Wait until the server of a child process answers. */
async function waitForHealth(port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      if (response.ok) return true
    } catch {
      // The server is not there yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
  }
  return false
}

/**
 * The file of the invented key of the tests, and the reference that names it.
 *
 * The key is the invented one of the tests: no test ever reads the key of the machine. The
 * file is private (mode 600), because the resolver refuses a file that others may read.
 */
const KEY_FILE = join(scratch, "minimax.key")
writeFileSync(KEY_FILE, `${KEY}\n`, { mode: 0o600 })
const KEY_REFERENCE = `file://${KEY_FILE}`

/** The configuration of a server that serves the address of a stand-in. */
function configOf(port: number, address: string): string {
  return JSON.stringify({
    port,
    upstream: { baseUrl: address, provider: "minimax", timeoutSeconds: 5 },
    allowedModels: ["minimax-m3.1-flash"],
    subscriptionKeys: { minimax: KEY_REFERENCE },
  })
}

describe("the room left in the subscriptions", () => {
  it("answers, for every window, with the share left, the reset and the time of the reading", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    const answer = await call(port, undefined, "/limits")

    assert.equal(answer.status, 200)
    const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimax.state, "known")
    // Two models of the subscription, two windows of every model.
    assert.equal(minimax.windows.length, 4)
    const plan = standIn.tokenPlan as any
    const record = plan.model_remains.find((entry: any) => entry.model_name === "general")
    const fiveHours = minimax.windows.find(
      (window: any) => window.window === "5h" && window.model === "general",
    )
    assert.equal(fiveHours.state, "known")
    // The share of the window of five hours is a percent of the provider.
    assert.equal(fiveHours.shareLeft, 0.6)
    // The window holds no limit of counts, so it carries no count.
    assert.equal(fiveHours.total, undefined)
    assert.equal(fiveHours.used, undefined)
    assert.equal(fiveHours.resetAt, new Date(record.end_time).toISOString())
    assert.equal(fiveHours.status, 1)
    assert.equal(fiveHours.readAt, answer.body.readAt)
    const week = minimax.windows.find(
      (window: any) => window.window === "week" && window.model === "general",
    )
    assert.equal(week.shareLeft, 0.57)
    assert.equal(week.resetAt, new Date(record.weekly_end_time).toISOString())
    // The window of the video model holds a limit of counts.
    const video = minimax.windows.find(
      (window: any) => window.window === "week" && window.model === "video",
    )
    assert.equal(video.total, 21)
    assert.equal(video.used, 0)
    assert.equal(video.left, 21)
    assert.equal(video.shareLeft, 1)

    await server.close()
    await standIn.stop()
  })

  it("names the tracked subscriptions with the reason that it cannot know them", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    const answer = await call(port, undefined, "/limits")

    for (const id of ["claude", "google"]) {
      const subscription = answer.body.subscriptions.find((entry: any) => entry.id === id)
      assert.equal(subscription.state, "unknown")
      assert.equal(subscription.windows.length, 0)
      assert.match(subscription.reason, /tracked/)
    }

    await server.close()
    await standIn.stop()
  })

  it("asks the provider for the token plan with the key of the subscription", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    await call(port, undefined, "/limits")

    const request = standIn.requests.find((entry) => entry.path.endsWith("/token_plan/remains"))
    assert.ok(request, "the provider was asked for the token plan")
    assert.equal(request.authorization, `Bearer ${KEY}`)

    await server.close()
    await standIn.stop()
  })

  it("never carries the key in its answer", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    const answer = await call(port, undefined, "/limits")

    assert.equal(JSON.stringify(answer.body).includes(KEY), false)

    await server.close()
    await standIn.stop()
  })

  it("names the subscription unknown when its key cannot be read", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => undefined,
    })

    const answer = await call(port, undefined, "/limits")

    const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimax.state, "unknown")
    assert.match(minimax.reason, /cannot be read/)
    assert.equal(standIn.calls, 0)

    await server.close()
    await standIn.stop()
  })

  it("names the subscription unknown when the provider refuses the key", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.remainsStatus = 401
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    const answer = await call(port, undefined, "/limits")

    const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimax.state, "unknown")
    assert.match(minimax.reason, /refused the key/)

    await server.close()
    await standIn.stop()
  })

  it("names the fields it does not understand when the answer carries no room", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    standIn.tokenPlan = {
      model_remains: [{ model_name: "general", foo_5h: 12, bar_5h: 20 }],
      base_resp: { status_code: 0, status_msg: "success" },
    }
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    const answer = await call(port, undefined, "/limits")

    const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimax.state, "unknown")
    assert.match(minimax.reason, /foo_5h/)
    assert.match(minimax.reason, /bar_5h/)

    await server.close()
    await standIn.stop()
  })

  it("marks subscription unknown when MiniMax code 2056 omits windows and preserves windows when present (SRQ-QTP-008)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    standIn.tokenPlan = {
      base_resp: { status_code: 2056, status_msg: "insufficient resources" },
    }
    const noWindows = await call(port, undefined, "/limits")
    const minimaxNoWindows = noWindows.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimaxNoWindows.state, "unknown")
    assert.equal(minimaxNoWindows.windows.length, 0)
    assert.match(minimaxNoWindows.reason, /2056/)

    const reset5h = Date.now() + 2 * 60 * 60 * 1000
    const resetWeek = Date.now() + 3 * 24 * 60 * 60 * 1000
    standIn.tokenPlan = {
      base_resp: { status_code: 2056, status_msg: "insufficient resources" },
      model_remains: [
        {
          model_name: "general",
          current_interval_remaining_percent: 0,
          current_weekly_remaining_percent: 12,
          end_time: reset5h,
          weekly_end_time: resetWeek,
          current_interval_status: 2,
          current_weekly_status: 1,
        },
      ],
    }
    const withWindows = await call(port, undefined, "/limits")
    const minimaxWithWindows = withWindows.body.subscriptions.find((entry: any) => entry.id === "minimax")
    assert.equal(minimaxWithWindows.state, "known")
    assert.equal(minimaxWithWindows.windows.length, 2)
    assert.match(minimaxWithWindows.note, /2056/)
    const w5h = minimaxWithWindows.windows.find((w: any) => w.window === "5h")
    assert.equal(w5h.shareLeft, 0)

    await server.close()
    await standIn.stop()
  })

  it("shows the room left on the command line without reading a key", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })
    const configPath = join(scratch, "limits.json")
    writeFileSync(configPath, configOf(port, address))

    const shown = await runCli(["limits", "--config", configPath])

    assert.equal(shown.status, 0, shown.stderr)
    assert.match(shown.stdout, /MiniMax/)
    assert.match(shown.stdout, /60% left/)
    assert.match(shown.stdout, /Claude \(claude\): unknown/)
    assert.equal(shown.stdout.includes(KEY), false)

    await server.close()
    await standIn.stop()
  })

  it("reads the key of the subscription when the server serves as its own process", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const port = await freePort()
    const configPath = join(scratch, "served.json")
    writeFileSync(configPath, configOf(port, address))

    // Canary on PATH proves test-spawned `quotapus serve` disables Pro auto-loading and never
    // calls live `rattorney task plan` against the developer's or host's task store.
    const canaryBinDir = join(scratch, "canary-bin")
    const canaryMarker = join(scratch, "rattorney-canary.log")
    const toolsFile = join(scratch, "served-tools.json")
    const unusedRattorneyStore = join(scratch, "unused-rattorney.sqlite")
    mkdirSync(canaryBinDir, { recursive: true })
    const canaryRattorney = join(canaryBinDir, "rattorney")
    writeFileSync(
      canaryRattorney,
      `#!/bin/sh\necho "$@" >> ${JSON.stringify(canaryMarker)}\nexit 1\n`,
    )
    chmodSync(canaryRattorney, 0o755)

    const child = spawn(process.execPath, [CLI, "serve", "--config", configPath], {
      env: {
        ...process.env,
        QUOTAPUS_EXTENSION: "",
        CMONIQ_TOOLS_FILE: toolsFile,
        RATTORNEY_STORE_BACKEND: "local",
        RATTORNEY_SQLITE_PATH: unusedRattorneyStore,
        RATTORNEY_REMOTE_URL: "",
        PATH: `${canaryBinDir}:${process.env.PATH ?? ""}`,
      },
    })
    const closed = new Promise<void>((resolvePromise) => {
      child.once("close", () => resolvePromise())
    })
    try {
      assert.equal(await waitForHealth(port), true, "the server of the child process answers")
      const answer = await call(port, undefined, "/limits")

      const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
      assert.equal(minimax.state, "known")
      const fiveHours = minimax.windows.find(
        (window: any) => window.window === "5h" && window.model === "general",
      )
      assert.equal(fiveHours.shareLeft, 0.6)
      // The key of the subscription went into the header of the call and into nothing else.
      const request = standIn.requests.find((entry) => entry.path.endsWith("/token_plan/remains"))
      assert.equal(request?.authorization, `Bearer ${KEY}`)
      assert.equal(JSON.stringify(answer.body).includes(KEY), false)
      assert.equal(
        existsSync(canaryMarker),
        false,
        "quotapus serve test must not load quotapus-pro or invoke rattorney",
      )
      assert.equal(existsSync(toolsFile), true, "served test wrote its isolated registry file")
      assert.equal(existsSync(unusedRattorneyStore), false, "served test did not invoke rattorney planning")
    } finally {
      child.kill("SIGTERM")
      await closed
      await standIn.stop()
    }
  })

  it("populates readAt, known-window shareLeft, and unknown-window reason on partial provider payloads (SRQ-QTP-008)", async () => {
    const standIn = new StandInProvider()
    const address = await standIn.start()
    const reset5h = Date.now() + 2 * 60 * 60 * 1000
    standIn.tokenPlan = {
      model_remains: [
        {
          model_name: "general",
          current_interval_remaining_percent: 45,
          end_time: reset5h,
          // Weekly window intentionally omits remaining percent so it becomes unknown with a reason.
        },
      ],
      base_resp: { status_code: 0, status_msg: "success" },
    }
    const { server, port } = await startServer(buildConfigFor(address), {
      subscriptionKey: () => KEY,
    })

    try {
      const answer = await call(port, undefined, "/limits")
      assert.equal(answer.status, 200)
      assert.equal(typeof answer.body.readAt, "string")
      assert.ok(answer.body.readAt.trim().length > 0)

      const minimax = answer.body.subscriptions.find((entry: any) => entry.id === "minimax")
      assert.equal(minimax.state, "known")
      const w5h = minimax.windows.find((w: any) => w.window === "5h")
      assert.equal(w5h.state, "known")
      assert.equal(w5h.shareLeft, 0.45)
      const wWeek = minimax.windows.find((w: any) => w.window === "week")
      assert.equal(wWeek.state, "unknown")
      assert.equal(typeof wWeek.reason, "string")
      assert.ok(wWeek.reason.trim().length > 0)

      const rendered = renderLimits(answer.body)
      assert.match(rendered, new RegExp(`read at ${answer.body.readAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
      assert.match(rendered, /general 5h: 45% left, resets at /)
      assert.match(rendered, /general week: unknown — the answer names no share/)
      assert.doesNotMatch(rendered, /an unknown moment|\? left|no reason/)
    } finally {
      await server.close()
      await standIn.stop()
    }
  })

  it("renders valid limits reports with explicit readAt, known shares, and unknown reasons (SRQ-QTP-008)", () => {
    const valid: LimitsAnswer = {
      readAt: "2026-12-27T20:00:00.000Z",
      subscriptions: [
        {
          id: "minimax",
          label: "MiniMax",
          state: "known",
          source: "minimax-api",
          windows: [
            {
              id: "general:5h",
              model: "general",
              window: "5h",
              state: "known",
              shareLeft: 0.6,
              resetAt: "2026-12-27T23:00:00.000Z",
              readAt: "2026-12-27T20:00:00.000Z",
            },
            {
              id: "general:week",
              model: "general",
              window: "week",
              state: "known",
              shareLeft: 1,
              readAt: "2026-12-27T20:00:00.000Z",
            },
            {
              id: "video:week",
              model: "video",
              window: "week",
              state: "unknown",
              reason: "the answer names no share that is left for the window",
              readAt: "2026-12-27T20:00:00.000Z",
            },
          ],
        },
        {
          id: "claude",
          label: "Claude",
          state: "unknown",
          reason: "no quota snapshot has been reported yet",
          windows: [],
        },
      ],
    }

    const rendered = renderLimits(valid)
    assert.match(rendered, /read at 2026-12-27T20:00:00\.000Z/)
    assert.match(rendered, /general 5h: 60% left, resets at 2026-12-27T23:00:00\.000Z/)
    assert.match(rendered, /general week: 100% left, window idle/)
    assert.match(rendered, /video week: unknown — the answer names no share that is left for the window/)
    assert.match(rendered, /Claude \(claude\): unknown/)
    assert.match(rendered, /no quota snapshot has been reported yet/)
    assert.doesNotMatch(rendered, /an unknown moment|\? left|no reason/)
  })

  it("refuses malformed limits payloads in renderLimits instead of falling back to placeholders (SRQ-QTP-008)", () => {
    const validWindow = {
      id: "general:5h",
      model: "general",
      window: "5h",
      state: "known",
      shareLeft: 0.5,
      resetAt: "2026-12-27T23:00:00.000Z",
      readAt: "2026-12-27T20:00:00.000Z",
    }

    assert.throws(() => renderLimits(null), /JSON object|object/i)
    assert.throws(() => renderLimits({ subscriptions: [] }), /readAt/)
    assert.throws(() => renderLimits({ readAt: "   ", subscriptions: [] }), /readAt/)
    assert.throws(() => renderLimits({ readAt: "2026-12-27T20:00:00.000Z" }), /subscriptions/)

    assert.throws(
      () =>
        renderLimits({
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [{ ...validWindow, shareLeft: undefined }],
            },
          ],
        }),
      /shareLeft/,
    )

    assert.throws(
      () =>
        renderLimits({
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [{ ...validWindow, shareLeft: Number.NaN }],
            },
          ],
        }),
      /shareLeft/,
    )

    assert.throws(
      () =>
        renderLimits({
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [
                {
                  id: "general:week",
                  model: "general",
                  window: "week",
                  state: "unknown",
                  readAt: "2026-12-27T20:00:00.000Z",
                },
              ],
            },
          ],
        }),
      /reason/,
    )

    assert.throws(
      () =>
        renderLimits({
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "claude",
              label: "Claude",
              state: "unknown",
              reason: "   ",
              windows: [],
            },
          ],
        }),
      /reason/,
    )
  })

  it("refuses incomplete server /limits payloads cleanly on the CLI without printing placeholders (SRQ-QTP-008)", async () => {
    const cases: readonly { readonly name: string; readonly body: unknown; readonly expectedField: RegExp }[] = [
      {
        name: "missing readAt",
        body: { subscriptions: [] },
        expectedField: /readAt/,
      },
      {
        name: "known window missing shareLeft",
        body: {
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [{ model: "general", window: "5h", state: "known" }],
            },
          ],
        },
        expectedField: /shareLeft/,
      },
      {
        name: "unknown window missing reason",
        body: {
          readAt: "2026-12-27T20:00:00.000Z",
          subscriptions: [
            {
              id: "minimax",
              label: "MiniMax",
              state: "known",
              windows: [{ model: "general", window: "5h", state: "unknown" }],
            },
          ],
        },
        expectedField: /reason/,
      },
    ]

    let currentPayload: unknown = { subscriptions: [] }
    const badServer = createServer((req, res) => {
      if (req.url === "/limits") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(currentPayload))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolvePromise) => badServer.listen(0, "127.0.0.1", () => resolvePromise()))
    const badPort = (badServer.address() as AddressInfo).port
    const configPath = join(scratch, "bad-limits-server.json")
    writeFileSync(configPath, configOf(badPort, "http://127.0.0.1:1/v1"))

    try {
      for (const testCase of cases) {
        currentPayload = testCase.body
        for (const extraArgs of [[], ["--json"]]) {
          const shown = await runCli(["limits", "--config", configPath, ...extraArgs])
          assert.equal(shown.status, 1, `expected exit 1 for ${testCase.name} (${extraArgs.join(" ") || "text"}), got stderr: ${shown.stderr}`)
          assert.match(shown.stderr, /^ERROR:/m, `expected ERROR diagnostic for ${testCase.name}`)
          assert.match(shown.stderr, testCase.expectedField, `expected ${testCase.expectedField} in stderr for ${testCase.name}`)
          assert.equal(shown.stdout.trim(), "", `expected empty stdout on malformed payload for ${testCase.name}`)
        }
      }
    } finally {
      badServer.closeAllConnections()
      await new Promise<void>((resolvePromise) => badServer.close(() => resolvePromise()))
    }
  })
})
