/**
 * Filesystem and registry fallback resolution helpers for the optional quotapus Pro extension seam.
 */
import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { cmoniqToolsPath, homeDir, readCmoniqToolEntry, xdgDataHome } from "@cmoniq/cmoniq-config"

const PRO_TOOL_KEY = "quotapus-pro"
const DEFAULT_PRO_ENTRY = join("dist", "src", "index.js")

export function toImportSpecifier(specifier: string): string {
  if (specifier.startsWith("file://")) return specifier
  if (isAbsolute(specifier) || specifier.startsWith("./") || specifier.startsWith("../")) {
    return pathToFileURL(resolve(specifier)).href
  }
  return specifier
}

function missingTargetFromError(message: string): string | null {
  const match = /Cannot find (?:package|module) '([^']+)'/.exec(message)
  return match ? match[1] : null
}

/** Determine whether an import failure means the optional package itself is absent. */
export function isExtensionModuleNotFound(
  error: unknown,
  specifier: string,
  defaultPackages: readonly string[],
): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false
  const missing = missingTargetFromError(error.message)
  if (missing === null) return error.message.includes(specifier)
  if (missing === specifier) return true
  if (specifier.startsWith("file://")) {
    try {
      if (fileURLToPath(specifier) === missing) return true
    } catch {
      // Malformed file URL is treated as an import failure.
    }
  } else if (
    (isAbsolute(specifier) || specifier.startsWith("./") || specifier.startsWith("../")) &&
    resolve(specifier) === missing
  ) {
    return true
  }
  if (
    defaultPackages.includes(specifier) &&
    missing.replace(/\\/g, "/").endsWith("/quotapus-pro/dist/src/index.js")
  ) {
    return true
  }
  return false
}

/** Resolve an existing absolute `extensionEntry` recorded on `tools["quotapus-pro"]` in `cmoniq-tools.json`. */
export function resolveRegistryExtensionEntry(env: NodeJS.ProcessEnv): string | undefined {
  let entry: Record<string, unknown> | undefined
  try {
    entry = readCmoniqToolEntry(cmoniqToolsPath(env), PRO_TOOL_KEY)
  } catch {
    return undefined
  }
  const raw = entry?.["extensionEntry"]
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const expanded =
    trimmed === "~"
      ? homeDir(env)
      : trimmed.startsWith("~/")
        ? join(homeDir(env), trimmed.slice(2))
        : trimmed
  if (!isAbsolute(expanded)) return undefined
  return existsSync(expanded) ? expanded : undefined
}

/** Resolve an existing entry inside `<XDG data root>/cmoniq/pro/quotapus-pro/`. */
export function resolveXdgProExtensionEntry(env: NodeJS.ProcessEnv): string | undefined {
  const proDir = resolve(xdgDataHome(env), "cmoniq", "pro", PRO_TOOL_KEY)
  const pkgPath = join(proDir, "package.json")
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { main?: unknown }
      if (typeof parsed.main === "string" && parsed.main.trim() !== "") {
        const candidate = resolve(proDir, parsed.main.trim())
        if (candidate === proDir || candidate.startsWith(proDir + sep)) {
          return existsSync(candidate) ? candidate : undefined
        }
        return undefined
      }
    } catch {
      return undefined
    }
  }
  const fallback = join(proDir, DEFAULT_PRO_ENTRY)
  return existsSync(fallback) ? fallback : undefined
}
