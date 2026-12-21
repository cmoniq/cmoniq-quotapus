import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The version of quotapus, read from package.json so the server and CLI always agree.
 */

/** Maximum directory levels walked upward from this module to locate package.json. */
const MAX_PACKAGE_LEVELS_UP = 5

/** Fallback version used only if package.json cannot be located or parsed. */
const FALLBACK_VERSION = "0.0.0"

/** Read the package version from the nearest ancestor package.json. */
export function readPackageVersion(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < MAX_PACKAGE_LEVELS_UP; depth += 1) {
    const candidate = join(directory, "package.json")
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown }
        if (typeof parsed.version === "string" && parsed.version.trim() !== "") {
          return parsed.version.trim()
        }
      } catch {
        // Keep walking upward if an intermediate directory holds an unreadable manifest.
      }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return FALLBACK_VERSION
}

/** The version of the tool. */
export const VERSION = readPackageVersion()
