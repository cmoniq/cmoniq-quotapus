/**
 * The tests of the configuration that quotapus ships.
 *
 * The installation copies `config/default.json` into `~/.config/quotapus/config.json`: the
 * file is the first configuration a developer gets, and it decides which models the tool
 * may call. The technical reference shows the same file as its example, so the reader of
 * the page and the installation of the tool agree.
 *
 * The tests read the files of the package as they are shipped: a change of the shipped
 * default that no test sees is a change that reaches the machine of a developer.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { parseConfig } from "../src/config.js"

/** The root of the package: the tests run from `dist/test`, the files live above it. */
const TOOL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** The configuration that the tool ships. */
const SHIPPED_PATH = join(TOOL_ROOT, "config", "default.json")

/** The technical reference that shows the configuration that the tool ships. */
const REFERENCE_PATH = join(TOOL_ROOT, "docs", "reference.md")

/** The model that the subscription of the machine serves. */
const THE_MODEL = "minimax-m3.1-flash"

/** The model that is not allowed any more. */
const THE_RETIRED_MODEL = "MiniMax-M4"

/** The example of the configuration that the technical reference shows. */
function readExampleOfTheReference(): unknown {
  const reference = readFileSync(REFERENCE_PATH, "utf8")
  const section = reference.split("## Configuration & Hot Reload")[1]
  assert.ok(section !== undefined, "docs/reference.md has no section about the configuration")
  const block = section.split("```json")[1]?.split("```")[0]
  assert.ok(block !== undefined, "docs/reference.md shows no example of the configuration")
  return JSON.parse(block)
}

describe("the configuration that is shipped", () => {
  it(`allows only ${THE_MODEL}`, () => {
    const text = readFileSync(SHIPPED_PATH, "utf8")
    const loaded = parseConfig(text)
    assert.equal(loaded.ok, true, "the configuration that is shipped cannot be loaded")
    if (!loaded.ok) return
    assert.deepEqual(loaded.config.allowedModels, [THE_MODEL])
    assert.equal(
      text.includes(THE_RETIRED_MODEL),
      false,
      `the configuration that is shipped names ${THE_RETIRED_MODEL}`,
    )
  })

  it("is the example that docs/reference.md shows", () => {
    const shipped = JSON.parse(readFileSync(SHIPPED_PATH, "utf8"))
    assert.deepEqual(readExampleOfTheReference(), shipped)
  })
})
