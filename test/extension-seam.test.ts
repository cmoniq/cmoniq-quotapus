/**
 * Pro extension fallback resolution tests for quotapus Free Core (WF-QTP-05).
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import {
  DEFAULT_EXTENSION_PACKAGE,
  LEGACY_EXTENSION_PACKAGE,
  loadQuotapusExtension,
} from "../src/index.js"

const workDir = mkdtempSync(join(tmpdir(), "quotapus-extension-seam-"))

function writeStubExtension(filePath: string, name: string): string {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(
    filePath,
    `export function createQuotapusExtension() { return { name: ${JSON.stringify(name)}, start() { return () => {} } } }\n`,
    "utf8",
  )
  return filePath
}

function notFoundError(specifier: string): NodeJS.ErrnoException {
  const err = new Error(`Cannot find package '${specifier}' imported from extension.js`) as NodeJS.ErrnoException
  err.code = "ERR_MODULE_NOT_FOUND"
  return err
}

function stubImportMissingBare(
  availableBare: Record<string, string> = {},
): { readonly tried: string[]; readonly importModule: (specifier: string) => Promise<unknown> } {
  const tried: string[] = []
  return {
    tried,
    async importModule(specifier: string): Promise<unknown> {
      tried.push(specifier)
      if (specifier.startsWith("file://")) return import(specifier)
      if (Object.hasOwn(availableBare, specifier)) return import(availableBare[specifier]!)
      throw notFoundError(specifier)
    },
  }
}

after(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe("quotapus Pro extension fallback resolution", () => {
  it("probes @cmoniq-pro/quotapus-pro before legacy @cmoniq/cmoniq-quotapus-pro", async () => {
    const proPath = writeStubExtension(join(workDir, "bare-pro.mjs"), "new-pro-pkg")
    const legacyPath = writeStubExtension(join(workDir, "bare-legacy.mjs"), "legacy-pro-pkg")
    const env = { HOME: join(workDir, "empty-home"), XDG_DATA_HOME: join(workDir, "empty-data") }

    const both = stubImportMissingBare({
      [DEFAULT_EXTENSION_PACKAGE]: `file://${proPath}`,
      [LEGACY_EXTENSION_PACKAGE]: `file://${legacyPath}`,
    })
    const loadedPro = await loadQuotapusExtension(undefined, { env, importModule: both.importModule })
    assert.equal(loadedPro?.name, "new-pro-pkg")
    assert.deepEqual(both.tried, [DEFAULT_EXTENSION_PACKAGE])

    const legacyOnly = stubImportMissingBare({ [LEGACY_EXTENSION_PACKAGE]: `file://${legacyPath}` })
    const loadedLegacy = await loadQuotapusExtension(undefined, { env, importModule: legacyOnly.importModule })
    assert.equal(loadedLegacy?.name, "legacy-pro-pkg")
    assert.deepEqual(legacyOnly.tried, [DEFAULT_EXTENSION_PACKAGE, LEGACY_EXTENSION_PACKAGE])
  })

  it("loads tools['quotapus-pro'].extensionEntry from cmoniq-tools.json with tilde expansion before XDG fallback", async () => {
    const home = join(workDir, "home-reg")
    const regEntry = writeStubExtension(join(home, "custom-pro", "index.mjs"), "registry-quotapus-pro")
    const xdgData = join(workDir, "xdg-reg")
    writeStubExtension(join(xdgData, "cmoniq", "pro", "quotapus-pro", "dist", "src", "index.js"), "xdg-quotapus-pro")
    const toolsFile = join(workDir, "tools-reg.json")
    writeFileSync(
      toolsFile,
      JSON.stringify({ version: 1, tools: { "quotapus-pro": { extensionEntry: "~/custom-pro/index.mjs" } } }),
      "utf8",
    )

    const env = { HOME: home, XDG_DATA_HOME: xdgData, CMONIQ_TOOLS_FILE: toolsFile }
    const stub = stubImportMissingBare()
    const loaded = await loadQuotapusExtension(undefined, { env, importModule: stub.importModule })
    assert.equal(loaded?.name, "registry-quotapus-pro")
    assert.equal(stub.tried.length, 3)
    assert.equal(stub.tried[2], `file://${regEntry}`)
  })

  it("ignores relative or missing registry extensionEntry and falls back to XDG pro dir (dist/src/index.js and package.json main)", async () => {
    const xdgDefault = join(workDir, "xdg-default")
    writeStubExtension(join(xdgDefault, "cmoniq", "pro", "quotapus-pro", "dist", "src", "index.js"), "xdg-default-pro")
    const badToolsFile = join(workDir, "tools-relative.json")
    writeFileSync(
      badToolsFile,
      JSON.stringify({ version: 1, tools: { "quotapus-pro": { extensionEntry: "./relative/evil.mjs" } } }),
      "utf8",
    )

    const loadedDefault = await loadQuotapusExtension(undefined, {
      env: { HOME: workDir, XDG_DATA_HOME: xdgDefault, CMONIQ_TOOLS_FILE: badToolsFile },
      importModule: stubImportMissingBare().importModule,
    })
    assert.equal(loadedDefault?.name, "xdg-default-pro")

    const xdgMain = join(workDir, "xdg-main")
    const proDir = join(xdgMain, "cmoniq", "pro", "quotapus-pro")
    writeStubExtension(join(proDir, "lib", "entry.mjs"), "xdg-pkg-main-pro")
    writeFileSync(join(proDir, "package.json"), JSON.stringify({ main: "./lib/entry.mjs" }), "utf8")

    const loadedMain = await loadQuotapusExtension(undefined, {
      env: { HOME: workDir, XDG_DATA_HOME: xdgMain, CMONIQ_TOOLS_FILE: join(workDir, "missing-tools.json") },
      importModule: stubImportMissingBare().importModule,
    })
    assert.equal(loadedMain?.name, "xdg-pkg-main-pro")
  })

  it("rejects package.json main escaping the XDG pro directory and suppresses all fallbacks when QUOTAPUS_EXTENSION is set", async () => {
    const escapedPath = writeStubExtension(join(workDir, "escaped-pro.mjs"), "escaped-evil")
    const xdgEscape = join(workDir, "xdg-escape")
    const proDir = join(xdgEscape, "cmoniq", "pro", "quotapus-pro")
    mkdirSync(proDir, { recursive: true })
    writeFileSync(join(proDir, "package.json"), JSON.stringify({ main: "../../../../escaped-pro.mjs" }), "utf8")

    const escaped = await loadQuotapusExtension(undefined, {
      env: { HOME: workDir, XDG_DATA_HOME: xdgEscape, CMONIQ_TOOLS_FILE: join(workDir, "none.json") },
      importModule: stubImportMissingBare().importModule,
    })
    assert.equal(escaped, undefined)

    const xdgValid = join(workDir, "xdg-disabled")
    writeStubExtension(join(xdgValid, "cmoniq", "pro", "quotapus-pro", "dist", "src", "index.js"), "should-not-load")
    const disabled = await loadQuotapusExtension(undefined, {
      env: { HOME: workDir, XDG_DATA_HOME: xdgValid, QUOTAPUS_EXTENSION: "" },
      importModule: stubImportMissingBare().importModule,
    })
    assert.equal(disabled, undefined)

    const missingExplicit = await loadQuotapusExtension(undefined, {
      env: { HOME: workDir, XDG_DATA_HOME: xdgValid, QUOTAPUS_EXTENSION: "@cmoniq-pro/explicit-missing" },
      importModule: stubImportMissingBare().importModule,
    })
    assert.equal(missingExplicit, undefined)

    const directPath = await loadQuotapusExtension(escapedPath, { env: { HOME: workDir } })
    assert.equal(directPath?.name, "escaped-evil")
  })

  it("warns and returns undefined without throwing when a resolved extension throws or returns an invalid shape", async () => {
    const throwingFactory = join(workDir, "throwing-factory.mjs")
    writeFileSync(throwingFactory, 'export function createQuotapusExtension() { throw new Error("factory boom") }\n', "utf8")
    const badShape = join(workDir, "bad-shape.mjs")
    writeFileSync(badShape, 'export function createQuotapusExtension() { return { name: "" } }\n', "utf8")
    const missingTransitive = join(workDir, "missing-dep.mjs")
    writeFileSync(missingTransitive, 'import "./nonexistent-dep-file.mjs"\n', "utf8")

    const xdgBroken = join(workDir, "xdg-broken")
    writeStubExtension(join(xdgBroken, "cmoniq", "pro", "quotapus-pro", "dist", "src", "index.js"), "should-not-reach")
    const toolsBroken = join(workDir, "tools-broken.json")
    writeFileSync(
      toolsBroken,
      JSON.stringify({ version: 1, tools: { "quotapus-pro": { extensionEntry: throwingFactory } } }),
      "utf8",
    )

    assert.equal(
      await loadQuotapusExtension(undefined, {
        env: { HOME: workDir, XDG_DATA_HOME: xdgBroken, CMONIQ_TOOLS_FILE: toolsBroken },
        importModule: stubImportMissingBare().importModule,
      }),
      undefined,
    )
    assert.equal(await loadQuotapusExtension(badShape, { env: { HOME: workDir } }), undefined)
    assert.equal(await loadQuotapusExtension(missingTransitive, { env: { HOME: workDir } }), undefined)
  })
})
