/**
 * The setup of the test run.
 *
 * The registry of the tools of the machine belongs to the person who runs the tests, not to
 * the tests: a test run reads a registry of its own, so the entry of quotapus never lands in
 * the registry of the machine.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CMONIQ_TOOLS_FILE = join(
  mkdtempSync(join(tmpdir(), "quotapus-suite-tools-")),
  "cmoniq-tools.json",
)
