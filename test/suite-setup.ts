/**
 * The setup of the test run.
 *
 * The registry of the tools of the machine and the live room planner belong to the person
 * who runs the tests, not to the tests: a test run reads a registry of its own and disables
 * automatic Pro extension loading (`QUOTAPUS_EXTENSION=""`), so the entry of quotapus never
 * lands in the machine's registry and no test triggers `rattorney task plan` against the
 * live task store.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.CMONIQ_TOOLS_FILE = join(
  mkdtempSync(join(tmpdir(), "quotapus-suite-tools-")),
  "cmoniq-tools.json",
)
process.env.QUOTAPUS_EXTENSION = ""
process.env.RATTORNEY_STORE_BACKEND = "local"
delete process.env.RATTORNEY_REMOTE_URL
