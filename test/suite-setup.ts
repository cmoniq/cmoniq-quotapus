/**
 * The setup of the test run.
 *
 * The registry of the tools of the machine, the XDG config/state roots, the live room planner,
 * and running sibling services (rizzstructions, remote quotapus, remote rattorney) belong to the
 * person who runs the tests, not to the tests. A test run therefore uses isolated directories,
 * disables automatic Pro extension loading (`QUOTAPUS_EXTENSION=""`), and removes ambient host
 * service variables so tests never read host config, never enable bearer auth unexpectedly via
 * `QUOTAPUS_API_TOKEN`, and never publish advice or room plans to live host services.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Ambient host service variables cleared before every quotapus test process runs.
 */
export const MACHINE_SERVICE_ENV = [
  "RIZZSTRUCTIONS_SERVICE_URL",
  "RIZZSTRUCTIONS_STATE_DIR",
  "QUOTAPUS_REMOTE_URL",
  "QUOTAPUS_API_TOKEN",
  "QUOTAPUS_CONFIG",
  "QUOTAPUS_STATE_DIR",
  "RATTORNEY_REMOTE_URL",
  "RATTORNEY_COUCHDB_URL",
  "RATTORNEY_API_TOKEN",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
] as const

const suiteDir = mkdtempSync(join(tmpdir(), "quotapus-suite-"))
process.env.XDG_CONFIG_HOME = join(suiteDir, "config")
process.env.XDG_STATE_HOME = join(suiteDir, "state")
process.env.CMONIQ_TOOLS_FILE = join(suiteDir, "cmoniq-tools.json")
process.env.QUOTAPUS_EXTENSION = ""
process.env.RATTORNEY_STORE_BACKEND = "local"
process.env.RATTORNEY_SQLITE_PATH = join(suiteDir, "unused-rattorney.sqlite")

for (const name of MACHINE_SERVICE_ENV) {
  delete process.env[name]
}

process.on("exit", () => {
  rmSync(suiteDir, { recursive: true, force: true })
})
