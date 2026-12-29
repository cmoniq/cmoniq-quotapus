import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { collectAgyQuota, collectCodexQuota } from "../src/quota-collectors.js"

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function makeTempDir(prefix = "quotapus-win-cmd-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setTempEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(() => {
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  savedEnv.clear()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function createCollectorCmdFixtures(root: string): { readonly binDir: string } {
  const binDir = join(root, "dir with spaces (1)")
  mkdirSync(binDir, { recursive: true })

  const future5hSec = Math.floor((Date.now() + 4 * 3_600_000) / 1000)
  const futureWeekSec = Math.floor((Date.now() + 4 * 86_400_000) / 1000)
  const agyPayload = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.9,
                reset_time: new Date(future5hSec * 1000).toISOString(),
              },
            ],
          },
        ],
      },
    },
  }
  const codexPayload = {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: future5hSec },
      secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: futureWeekSec },
    },
  }

  // Extensionless POSIX stubs alongside .cmd shims matching real npm global installs.
  writeFileSync(join(binDir, "agy"), "#!/bin/sh\necho POSIX-STUB\nexit 99\n")
  writeFileSync(
    join(binDir, "fake-agy.js"),
    `process.stdout.write(${JSON.stringify(JSON.stringify(agyPayload))} + '\\n');\n`,
  )
  writeFileSync(join(binDir, "agy.cmd"), `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-agy.js" %*\r\n`)

  writeFileSync(join(binDir, "codex"), "#!/bin/sh\necho POSIX-STUB\nexit 99\n")
  writeFileSync(
    join(binDir, "fake-codex.js"),
    [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { ok: true } }) + '\\n');",
      `  else if (msg.id === 2 && msg.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ id: 2, result: ${JSON.stringify(codexPayload)} }) + '\\n');`,
      "});",
      "rl.on('close', () => process.exit(0));",
    ].join("\n"),
  )
  writeFileSync(join(binDir, "codex.cmd"), `@ECHO OFF\r\n"${process.execPath}" "%~dp0\\fake-codex.js" %*\r\n`)

  return { binDir }
}

describe("Windows .cmd shim execution in quota collectors (SRQ-QTP-023)", { skip: process.platform !== "win32" }, () => {
  it("runs collectAgyQuota for bare 'agy' and direct agy.cmd paths", async () => {
    const root = makeTempDir()
    const { binDir } = createCollectorCmdFixtures(root)
    setTempEnv("QUOTAPUS_AGY_BIN", undefined)
    setTempEnv("PATH", `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`)
    setTempEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD")

    const bare = await collectAgyQuota({ timeoutMs: 5000 })
    assert.equal(bare.ok, true, bare.ok ? "" : bare.reason)
    if (bare.ok) {
      assert.equal(bare.value.subscription, "google")
      assert.equal(bare.value.windows[0]?.shareLeft, 0.9)
    }

    const direct = await collectAgyQuota({ agyBin: join(binDir, "agy.cmd"), timeoutMs: 5000 })
    assert.equal(direct.ok, true, direct.ok ? "" : direct.reason)
    if (direct.ok) {
      assert.equal(direct.value.subscription, "google")
    }
  })

  it("runs collectCodexQuota for bare 'codex' and direct codex.cmd paths", async () => {
    const root = makeTempDir()
    const { binDir } = createCollectorCmdFixtures(root)
    setTempEnv("QUOTAPUS_CODEX_BIN", undefined)
    setTempEnv("PATH", `${binDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32`)
    setTempEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD")

    const bare = await collectCodexQuota({ timeoutMs: 5000 })
    assert.equal(bare.ok, true, bare.ok ? "" : bare.reason)
    if (bare.ok) {
      assert.equal(bare.value.subscription, "openai")
      const w5h = bare.value.windows.find((w) => w.window === "5h")
      assert.equal(w5h?.shareLeft, 0.85)
    }

    const direct = await collectCodexQuota({ codexBin: join(binDir, "codex.cmd"), timeoutMs: 5000 })
    assert.equal(direct.ok, true, direct.ok ? "" : direct.reason)
    if (direct.ok) {
      assert.equal(direct.value.subscription, "openai")
    }
  })
})
