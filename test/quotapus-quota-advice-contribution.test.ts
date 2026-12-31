/**
 * Advice id, commands, wording, rizzplay compilation, tip cadence, and generic
 * contribution publisher tests (`t-2a66c8`, `SRQ-QTP-025`, `SRQ-RIZ-079`, `SRQ-RIZ-109`).
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { compileRizzplay, loadRizzdeck } from "@cmoniq/cmoniq-rizzler"
import type { AdviceAnswer } from "../src/advise.js"
import { ADVISE_STRATEGY } from "../src/advise.js"
import {
  QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION,
  QUOTA_ADVICE_CONTRIBUTION_ID,
  QUOTA_ADVICE_CONTRIBUTION_REF,
} from "../src/quota-advice-contribution.js"
import {
  QUOTA_ADVICE_MAX_AGE_MS,
  QUOTA_ADVICE_RULE_ID,
  buildQuotaAdviceFacts,
  evaluateQuotaSwitchNudge,
  renderQuotaAdviceInstruction,
  type QuotaAdviceContributionFacts,
  type QuotaAdviceSnapshot,
} from "../src/quota-advice-policy.js"
import {
  QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME,
  QUOTA_ADVICE_NAMESPACE,
  publishQuotaAdviceToRizzstructions,
  readBundledQuotaAdviceContributionRef,
  rizzstructionsServiceInfo,
} from "../src/rizzstructions-publish.js"
import { quotapusDeckFolder } from "../src/skills.js"

const BASE_NOW_MS = Date.parse("2026-12-30T16:00:00.000Z")

function isoOffset(deltaMs: number, baseMs = BASE_NOW_MS): string {
  return new Date(baseMs + deltaMs).toISOString()
}

function makeSnapshot(baseMs = BASE_NOW_MS): QuotaAdviceSnapshot {
  return {
    readAt: new Date(baseMs).toISOString(),
    recommended: [
      {
        rank: 1,
        subscription: "claude",
        label: "Claude",
        pool: "general",
        primaryUrgency: 2.5,
        reason: "57% week left (resets in 1d 16h, 1.49%/h)",
        week: { resetAt: isoOffset(40 * 3_600_000, baseMs) },
        fiveHour: { resetAt: isoOffset(3 * 3_600_000, baseMs) },
      },
      {
        rank: 2,
        subscription: "google",
        label: "Google",
        pool: "gemini",
        primaryUrgency: 1.5,
        reason: "95% week left (resets in 3d 1h, 0.89%/h)",
        week: { resetAt: isoOffset(73 * 3_600_000, baseMs) },
        fiveHour: { resetAt: isoOffset(3 * 3_600_000, baseMs) },
      },
    ],
  }
}

function makeAdviceAnswer(overrides: Partial<AdviceAnswer> = {}, baseMs = BASE_NOW_MS): AdviceAnswer {
  const snap = makeSnapshot(baseMs)
  return {
    readAt: snap.readAt!,
    strategy: ADVISE_STRATEGY,
    includeAllPools: false,
    recommended: snap.recommended!.map((candidate, index) => ({
      rank: index + 1,
      subscription: candidate.subscription,
      label: candidate.label,
      pool: candidate.pool,
      usableShareLeft: 0.5,
      primaryUrgency: candidate.primaryUrgency,
      fiveHourActive: true,
      ...(candidate.week?.resetAt
        ? { week: { window: "week", shareLeft: 0.5, resetAt: candidate.week.resetAt, hoursUntilReset: 40, idle: false } }
        : {}),
      ...(candidate.fiveHour?.resetAt
        ? {
            fiveHour: {
              window: "5h",
              shareLeft: 0.5,
              resetAt: candidate.fiveHour.resetAt,
              hoursUntilReset: 3,
              idle: false,
            },
          }
        : {}),
      reason: candidate.reason,
    })),
    excluded: [],
    ...overrides,
  }
}

function interpolateTemplate(template: string, facts: QuotaAdviceContributionFacts): string {
  const record = facts as unknown as Record<string, string>
  return template.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_full, key: string) =>
    Object.hasOwn(record, key) ? record[key]! : "",
  )
}

function writeToolsRegistry(dir: string, doc: unknown): NodeJS.ProcessEnv {
  const file = join(dir, "cmoniq-tools.json")
  writeFileSync(file, JSON.stringify(doc, null, 2), "utf8")
  return { CMONIQ_TOOLS_FILE: file }
}

async function startMockRizzstructions(options: {
  readonly staleOnceRevision?: number
} = {}): Promise<{
  readonly url: string
  readonly requests: Array<Record<string, unknown>>
  readonly close: () => Promise<void>
}> {
  const requests: Array<Record<string, unknown>> = []
  let rejectedStaleOnce = false
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/state") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        requests.push(parsed)
        if (!rejectedStaleOnce && options.staleOnceRevision !== undefined && parsed.contribute !== undefined) {
          rejectedStaleOnce = true
          res.writeHead(400, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                kind: "bad-request",
                reason: "stale-revision",
                field: "contribute.revision",
                hint: `Current revision for "${QUOTA_ADVICE_CONTRIBUTION_REF}" is ${options.staleOnceRevision}; publish revision >= ${options.staleOnceRevision}.`,
              },
            }),
          )
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("quota-advice id, commands, wording, rizzplay, and tip cadence compatibility (t-2a66c8)", () => {
  it("preserves advice id, commands, wording, and zero drift between rizzdeck and compiled rizzplay", () => {
    assert.equal(QUOTA_ADVICE_RULE_ID, "quota-advice")
    assert.equal(QUOTA_ADVICE_CONTRIBUTION_ID, "quota-advice")
    assert.equal(QUOTA_ADVICE_CONTRIBUTION_REF, "quotapus/quota-advice")

    const deckFolder = quotapusDeckFolder()
    assert.ok(deckFolder, "bundled quotapus rizzdeck must exist")
    const compiled = compileRizzplay(loadRizzdeck(deckFolder))
    const compiledContribution = compiled.contributions?.find((c) => c.ref === QUOTA_ADVICE_CONTRIBUTION_REF)
    assert.ok(compiledContribution, "compiled rizzplay must declare quotapus/quota-advice contribution")

    assert.deepEqual(readBundledQuotaAdviceContributionRef(), {
      ref: compiledContribution.ref,
      digest: compiledContribution.digest,
    })

    // Contract metadata preserves historical id, event moment, priority, cadence, and settlement.
    assert.equal(compiledContribution.wireId, "quota-advice")
    assert.equal(compiledContribution.supersedesLegacyRuleId, "quota-advice")
    assert.deepEqual(compiledContribution.on, ["prompt"])
    assert.equal(compiledContribution.priority, "low")
    assert.deepEqual(compiledContribution.pace, { perRevision: true })
    assert.equal(compiledContribution.maxAgeMs, QUOTA_ADVICE_MAX_AGE_MS)
    assert.ok(
      compiledContribution.settledBy?.some(
        (rule) =>
          typeof rule.commandMatches === "string" &&
          new RegExp(rule.commandMatches).test("quotapus advise dismiss --subscription claude"),
      ),
      "settledBy must match quotapus advise dismiss",
    )

    // Wording rendered directly AND via compiled rizzplay templates must match legacy rizzstructions byte-for-byte.
    const advice = makeSnapshot(BASE_NOW_MS)
    const activeMatch = evaluateQuotaSwitchNudge({ program: "antigravity", advice }, BASE_NOW_MS)!
    const directForms = renderQuotaAdviceInstruction(activeMatch)
    const facts = buildQuotaAdviceFacts(activeMatch)
    const templatedForms = {
      full: interpolateTemplate(compiledContribution.forms.full, facts),
      brief: interpolateTemplate(compiledContribution.forms.brief, facts),
      nudge: interpolateTemplate(compiledContribution.forms.nudge, facts),
    }

    const expectedBrief =
      `Mention once in one short line at the start of your reply (do not block the user's task): ` +
      `Quota tip — Claude / general (57% week left (resets in 1d 16h, 1.49%/h)) outranks google right now; ` +
      `run \`quotapus advise\` for details, or say "dismiss" (runs \`quotapus advise dismiss --subscription claude\`) to snooze this nudge.`
    const expectedFull =
      `${expectedBrief}\n` +
      `Active subscription context: google (95% week left (resets in 3d 1h, 0.89%/h)). ` +
      `If the developer replies "dismiss" or asks to stop nudging, run \`quotapus advise dismiss --subscription claude\` (or \`quotapus advise dismiss\` to snooze all) and continue normally.`
    const expectedNudge =
      `Quota tip (mention in 1 line, non-blocking): Claude / general (57% week left (resets in 1d 16h, 1.49%/h)) outranks google; ` +
      `dismiss with \`quotapus advise dismiss --subscription claude\`.`

    assert.deepEqual(directForms, { full: expectedFull, brief: expectedBrief, nudge: expectedNudge })
    assert.deepEqual(templatedForms, directForms)

    // Exhausted/absent active subscription wording also matches legacy rizzstructions byte-for-byte.
    const exhaustedMatch = evaluateQuotaSwitchNudge({ program: "codex", advice }, BASE_NOW_MS)!
    const exhaustedDirect = renderQuotaAdviceInstruction(exhaustedMatch)
    const exhaustedTemplated = {
      full: interpolateTemplate(compiledContribution.forms.full, buildQuotaAdviceFacts(exhaustedMatch)),
      brief: interpolateTemplate(compiledContribution.forms.brief, buildQuotaAdviceFacts(exhaustedMatch)),
      nudge: interpolateTemplate(compiledContribution.forms.nudge, buildQuotaAdviceFacts(exhaustedMatch)),
    }
    assert.match(exhaustedDirect.full, /Active subscription context: openai \(currently unavailable or lower priority\)\./)
    assert.deepEqual(exhaustedTemplated, exhaustedDirect)

    // Tip cadence: same target suppressed; different target fires.
    assert.equal(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice, nudgedTarget: "claude/general" }, BASE_NOW_MS),
      undefined,
    )
    assert.ok(
      evaluateQuotaSwitchNudge({ program: "antigravity", advice, nudgedTarget: "minimax/general" }, BASE_NOW_MS),
    )
  })

  it("publishes generic contributions when contributionContract=1, preserves per-target revision cadence, withdraws on suppression, and falls back to legacy on older services", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quotapus-contrib-pub-"))
    const rizzStateDir = join(dir, "rizz-state")
    const quotapusStateDir = join(dir, "quotapus-state")
    const toolsEnv = writeToolsRegistry(dir, {
      version: 1,
      tools: { quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: true } },
    })
    const mock = await startMockRizzstructions()
    try {
      // 1. Older rizzstructions (service.json without contributionContract) -> legacy namespace ONLY.
      const legacyDir = join(dir, "legacy-rizz-state")
      mkdirSync(legacyDir, { recursive: true })
      writeFileSync(join(legacyDir, "service.json"), JSON.stringify({ url: mock.url, pid: process.pid }), "utf8")
      const legacyEnv: NodeJS.ProcessEnv = { ...toolsEnv, RIZZSTRUCTIONS_STATE_DIR: legacyDir }
      assert.equal(rizzstructionsServiceInfo(legacyEnv)?.contributionContract, undefined)

      const advice1 = makeAdviceAnswer({}, BASE_NOW_MS)
      assert.equal(await publishQuotaAdviceToRizzstructions(advice1, { env: legacyEnv, nowMs: BASE_NOW_MS }), true)
      assert.equal(mock.requests.length, 1)
      assert.equal(mock.requests[0]!.namespace, QUOTA_ADVICE_NAMESPACE)
      assert.equal(mock.requests[0]!.contribute, undefined)

      // 2. Contract-v1 rizzstructions (service.json advertises contributionContract: 1).
      mkdirSync(rizzStateDir, { recursive: true })
      writeFileSync(
        join(rizzStateDir, "service.json"),
        JSON.stringify({ url: mock.url, pid: process.pid, contributionContract: QUOTA_ADVICE_CONTRIBUTION_CONTRACT_VERSION }),
        "utf8",
      )
      const v1Env: NodeJS.ProcessEnv = { ...toolsEnv, RIZZSTRUCTIONS_STATE_DIR: rizzStateDir }
      assert.equal(rizzstructionsServiceInfo(v1Env)?.contributionContract, 1)

      mock.requests.length = 0
      assert.equal(
        await publishQuotaAdviceToRizzstructions(advice1, { env: v1Env, nowMs: BASE_NOW_MS, stateDir: quotapusStateDir }),
        true,
      )
      const contrib1 = mock.requests.find((r) => r.contribute !== undefined)
      const legacyDual1 = mock.requests.find((r) => r.namespace === QUOTA_ADVICE_NAMESPACE)
      assert.ok(contrib1, "must publish generic contribution when contributionContract=1")
      assert.equal(legacyDual1, undefined, "contributionContract=1 service must receive only the generic contribution after cutover")
      assert.equal(mock.requests.length, 1)
      const env1 = contrib1.contribute as Record<string, unknown>
      assert.equal(env1.owner, "quotapus")
      assert.equal(env1.id, "quota-advice")
      assert.equal(env1.revision, 1)
      assert.equal(env1.contract, 1)
      assert.deepEqual(env1.content, readBundledQuotaAdviceContributionRef())
      assert.deepEqual(env1.match, { excludePrograms: ["claude-code"] })

      // 3. Periodic refresh with SAME #1 target keeps revision=1 (cadence preserved!).
      mock.requests.length = 0
      const adviceSameTarget = makeAdviceAnswer(
        {
          recommended: [
            { ...advice1.recommended[0]!, reason: "56% week left (resets in 1d 15h, 1.49%/h)" },
            advice1.recommended[1]!,
          ],
        },
        BASE_NOW_MS + 60_000,
      )
      await publishQuotaAdviceToRizzstructions(adviceSameTarget, {
        env: v1Env,
        nowMs: BASE_NOW_MS + 60_000,
        stateDir: quotapusStateDir,
      })
      const contribSame = mock.requests.find((r) => r.contribute !== undefined)!.contribute as Record<string, unknown>
      assert.equal(contribSame.revision, 1, "same #1 target refresh must not bump revision")

      // 4. Target switches to google/gemini -> bumps revision to 2!
      mock.requests.length = 0
      const adviceNewTarget = makeAdviceAnswer(
        {
          recommended: [
            { ...advice1.recommended[1]!, rank: 1, primaryUrgency: 3.2 },
            { ...advice1.recommended[0]!, rank: 2, primaryUrgency: 1.0 },
          ],
        },
        BASE_NOW_MS + 120_000,
      )
      await publishQuotaAdviceToRizzstructions(adviceNewTarget, {
        env: v1Env,
        nowMs: BASE_NOW_MS + 120_000,
        stateDir: quotapusStateDir,
      })
      const contribNew = mock.requests.find((r) => r.contribute !== undefined)!.contribute as Record<string, unknown>
      assert.equal(contribNew.revision, 2, "target change must bump revision")
      assert.equal((contribNew.facts as Record<string, unknown>).targetKey, "google/gemini")
      assert.deepEqual(contribNew.match, { excludePrograms: ["antigravity"] })

      // 5. Dismissal sends withdraw: true at revision 3; repeated dismissal stays at revision 3.
      mock.requests.length = 0
      const dismissed = makeAdviceAnswer(
        {
          recommended: adviceNewTarget.recommended,
          dismissals: [{ subscription: "google", dismissedAt: isoOffset(0), until: isoOffset(4 * 3_600_000) }],
        },
        BASE_NOW_MS + 180_000,
      )
      await publishQuotaAdviceToRizzstructions(dismissed, {
        env: v1Env,
        nowMs: BASE_NOW_MS + 180_000,
        stateDir: quotapusStateDir,
      })
      const contribWithdraw = mock.requests.find((r) => r.contribute !== undefined)!.contribute as Record<string, unknown>
      assert.equal(contribWithdraw.withdraw, true)
      assert.equal(contribWithdraw.revision, 3)

      mock.requests.length = 0
      await publishQuotaAdviceToRizzstructions(dismissed, {
        env: v1Env,
        nowMs: BASE_NOW_MS + 240_000,
        stateDir: quotapusStateDir,
      })
      const contribWithdrawAgain = mock.requests.find((r) => r.contribute !== undefined)!.contribute as Record<string, unknown>
      assert.equal(contribWithdrawAgain.withdraw, true)
      assert.equal(contribWithdrawAgain.revision, 3)

      // 6. Clearing dismissal re-publishes active tip at revision 4 and persists stateDir revision.
      mock.requests.length = 0
      await publishQuotaAdviceToRizzstructions(adviceNewTarget, {
        env: v1Env,
        nowMs: BASE_NOW_MS + 300_000,
        stateDir: quotapusStateDir,
      })
      const contribResumed = mock.requests.find((r) => r.contribute !== undefined)!.contribute as Record<string, unknown>
      assert.equal(contribResumed.withdraw, undefined)
      assert.equal(contribResumed.revision, 4)
      const persisted = JSON.parse(
        readFileSync(join(quotapusStateDir, QUOTA_ADVICE_CONTRIBUTION_STATE_FILENAME), "utf8"),
      ) as { revision: number; action: string; targetKey: string }
      assert.deepEqual(persisted, { revision: 4, action: "publish", targetKey: "google/gemini" })

      // 7. Disabled owner sends withdraw: true at revision 5 and skips legacy push.
      mock.requests.length = 0
      const disabledEnv: NodeJS.ProcessEnv = {
        ...writeToolsRegistry(dir, {
          version: 1,
          tools: { quotapus: { package: "@cmoniq/cmoniq-quotapus", enabled: false } },
        }),
        RIZZSTRUCTIONS_STATE_DIR: rizzStateDir,
      }
      await publishQuotaAdviceToRizzstructions(adviceNewTarget, {
        env: disabledEnv,
        nowMs: BASE_NOW_MS + 360_000,
        stateDir: quotapusStateDir,
      })
      assert.equal(mock.requests.length, 1, "disabled owner must only withdraw contribution and skip legacy push")
      const contribDisabledEntry = mock.requests.find((r) => r.contribute !== undefined)
      assert.ok(contribDisabledEntry, "disabled owner must publish withdrawal envelope")
      const contribDisabled = contribDisabledEntry.contribute as Record<string, unknown>
      assert.equal(contribDisabled.withdraw, true)
      assert.equal(contribDisabled.revision, 5)
    } finally {
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("recovers cleanly from stale-revision 400 responses across processes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quotapus-stale-rev-"))
    const mock = await startMockRizzstructions({ staleOnceRevision: 7 })
    try {
      const env: NodeJS.ProcessEnv = {
        RIZZSTRUCTIONS_SERVICE_URL: mock.url,
        CMONIQ_TOOLS_FILE: join(dir, "missing-tools.json"),
      }
      const ok = await publishQuotaAdviceToRizzstructions(makeAdviceAnswer({}, BASE_NOW_MS), {
        env,
        nowMs: BASE_NOW_MS,
        contributionContract: 1,
      })
      assert.equal(ok, true)
      const contribReqs = mock.requests
        .filter((r) => r.contribute !== undefined)
        .map((r) => (r.contribute as { revision: number }).revision)
      assert.deepEqual(contribReqs, [1, 8])
    } finally {
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
