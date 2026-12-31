/**
 * Optional extension seam for quotapus Free Core.
 *
 * When a compatible extension package (by default `@cmoniq-pro/quotapus-pro`, with legacy
 * fallback `@cmoniq/cmoniq-quotapus-pro`, `cmoniq-tools.json` `extensionEntry`, and
 * `<XDG data root>/cmoniq/pro/quotapus-pro/`) is installed alongside quotapus, `quotapus serve`
 * loads its `createQuotapusExtension()` factory and starts it alongside the HTTP gateway. When
 * no extension is installed (or `QUOTAPUS_EXTENSION=""`), Free Core serves normally with zero
 * nagging and zero background loops.
 */

import type { Logger } from "@cmoniq/cmoniq-logging"
import type { QuotapusConfig } from "./config.js"
import {
  isExtensionModuleNotFound,
  resolveRegistryExtensionEntry,
  resolveXdgProExtensionEntry,
  toImportSpecifier,
} from "./extension-resolve.js"
import type { LimitsAnswer } from "./limits.js"
import { reportNote, reportWarning } from "./output.js"

/** Canonical package name probed first for the optional Pro scheduling extension. */
export const DEFAULT_EXTENSION_PACKAGE = "@cmoniq-pro/quotapus-pro"

/** Legacy package name probed after `@cmoniq-pro/quotapus-pro` during transition. */
export const LEGACY_EXTENSION_PACKAGE = "@cmoniq/cmoniq-quotapus-pro"

const DEFAULT_PACKAGES = [DEFAULT_EXTENSION_PACKAGE, LEGACY_EXTENSION_PACKAGE] as const

/** Optional dependency-injection hooks for deterministic extension resolution tests. */
export interface QuotapusExtensionLoadOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly importModule?: (specifier: string) => Promise<unknown>
}

/** Read-only runtime handles provided by quotapus Free Core to an installed extension. */
export interface QuotapusExtensionContext {
  /** Current live configuration (tracks hot reloads). */
  readonly getConfig: () => QuotapusConfig
  /** Read current provider limits using the running server's secret resolver. */
  readonly readLimits: () => Promise<LimitsAnswer>
  /** Shared cmon-logging logger for the active run. */
  readonly logger: Logger
  /** Directory holding persisted unreserved windows and multi-machine activity snapshots. */
  readonly stateDir?: string
  /** Subscribe to mutations of schedule inputs (unreserved windows, activity snapshots) for immediate replan. */
  readonly onScheduleChange?: (listener: () => void) => () => void
}

/** An optional runtime extension hosted by `quotapus serve`. */
export interface QuotapusExtension {
  /** Human-readable name of the extension. */
  readonly name: string
  /** Start the extension and return a cleanup callback invoked on server shutdown. */
  start(context: QuotapusExtensionContext): () => void
}

/** Factory exported by an extension package. */
export type QuotapusExtensionFactory = () => QuotapusExtension

function isValidExtension(value: unknown): value is QuotapusExtension {
  if (value === null || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate["name"] === "string" &&
    candidate["name"].trim() !== "" &&
    typeof candidate["start"] === "function"
  )
}

async function tryImportCandidate(
  target: string,
  importModule: (specifier: string) => Promise<unknown>,
): Promise<
  | { readonly status: "loaded"; readonly extension: QuotapusExtension }
  | { readonly status: "absent" }
  | { readonly status: "invalid" }
> {
  let mod: unknown
  try {
    mod = await importModule(toImportSpecifier(target))
  } catch (error) {
    if (isExtensionModuleNotFound(error, target, DEFAULT_PACKAGES)) return { status: "absent" }
    const reason = error instanceof Error ? error.message : String(error)
    reportWarning(
      `WARNING: quotapus could not load extension "${target}": ${reason}. Continuing in Free Core mode.`,
      "quotapus.extension.failed",
      error instanceof Error ? error : undefined,
      { extension: target },
    )
    return { status: "invalid" }
  }

  const factory = (mod as { createQuotapusExtension?: unknown }).createQuotapusExtension
  if (typeof factory !== "function") {
    reportWarning(
      `WARNING: extension "${target}" does not export createQuotapusExtension(). Continuing in Free Core mode.`,
      "quotapus.extension.invalid",
      undefined,
      { extension: target },
    )
    return { status: "invalid" }
  }

  let extension: unknown
  try {
    extension = (factory as QuotapusExtensionFactory)()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    reportWarning(
      `WARNING: extension "${target}" createQuotapusExtension() threw: ${reason}. Continuing in Free Core mode.`,
      "quotapus.extension.invalid",
      error instanceof Error ? error : undefined,
      { extension: target },
    )
    return { status: "invalid" }
  }

  if (!isValidExtension(extension)) {
    reportWarning(
      `WARNING: extension "${target}" createQuotapusExtension() returned an invalid extension descriptor. Continuing in Free Core mode.`,
      "quotapus.extension.invalid",
      undefined,
      { extension: target },
    )
    return { status: "invalid" }
  }

  reportNote(`quotapus loaded extension "${extension.name}"`, "quotapus.extension.loaded", {
    extension: extension.name,
  })
  return { status: "loaded", extension }
}

/**
 * Load an optional quotapus extension module if installed.
 *
 * Precedence:
 * 1. Explicit `specifier` argument or `QUOTAPUS_EXTENSION` env var (`""` disables loading with no fallbacks).
 * 2. Bare `@cmoniq-pro/quotapus-pro`, then legacy `@cmoniq/cmoniq-quotapus-pro`.
 * 3. Existing absolute `tools["quotapus-pro"].extensionEntry` path in `cmoniq-tools.json`.
 * 4. Existing entry inside `<XDG data root>/cmoniq/pro/quotapus-pro/` (`package.json` `main` or `dist/src/index.js`).
 */
export async function loadQuotapusExtension(
  specifier?: string,
  options: QuotapusExtensionLoadOptions = {},
): Promise<QuotapusExtension | undefined> {
  const env = options.env ?? process.env
  // connection: outside — the Pro package of quotapus
  const importModule = options.importModule ?? ((target: string) => import(target))

  const explicit = specifier !== undefined ? specifier : env["QUOTAPUS_EXTENSION"]
  if (explicit !== undefined) {
    if (explicit.trim() === "") return undefined
    const outcome = await tryImportCandidate(explicit, importModule)
    return outcome.status === "loaded" ? outcome.extension : undefined
  }

  const candidates: Array<() => string | undefined> = [
    () => DEFAULT_EXTENSION_PACKAGE,
    () => LEGACY_EXTENSION_PACKAGE,
    () => resolveRegistryExtensionEntry(env),
    () => resolveXdgProExtensionEntry(env),
  ]

  for (const nextCandidate of candidates) {
    const candidate = nextCandidate()
    if (candidate === undefined) continue
    const outcome = await tryImportCandidate(candidate, importModule)
    if (outcome.status === "loaded") return outcome.extension
    if (outcome.status === "invalid") return undefined
  }

  return undefined
}
