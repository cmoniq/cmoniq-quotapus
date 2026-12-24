/**
 * Optional extension seam for quotapus Free Core.
 *
 * When a compatible extension package (such as `@cmoniq/cmoniq-quotapus-pro`) is installed
 * alongside quotapus, `quotapus serve` loads its `createQuotapusExtension()` factory and
 * starts it alongside the HTTP gateway. When no extension is installed, Free Core serves
 * normally with zero nagging and zero background loops.
 */

import type { Logger } from "@cmoniq/cmoniq-logging"
import type { QuotapusConfig } from "./config.js"
import type { LimitsAnswer } from "./limits.js"
import { reportNote, reportWarning } from "./output.js"

/** Default package name probed for the Pro scheduling extension. */
export const DEFAULT_EXTENSION_PACKAGE = "@cmoniq/cmoniq-quotapus-pro"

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

/** Determine whether an import failure means the optional package is simply not installed. */
function isModuleNotFound(error: unknown, specifier: string): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false
  return error.message.includes(specifier)
}

/**
 * Load an optional quotapus extension module if installed.
 *
 * Precedence: explicit `specifier` argument > `QUOTAPUS_EXTENSION` env var >
 * `@cmoniq/cmoniq-quotapus-pro`. Setting `specifier` or `QUOTAPUS_EXTENSION` to `""`
 * explicitly disables extension loading.
 */
export async function loadQuotapusExtension(
  specifier?: string,
): Promise<QuotapusExtension | undefined> {
  const target =
    specifier !== undefined
      ? specifier
      : process.env.QUOTAPUS_EXTENSION !== undefined
        ? process.env.QUOTAPUS_EXTENSION
        : DEFAULT_EXTENSION_PACKAGE

  if (target.trim() === "") return undefined

  let mod: unknown
  try {
    mod = await import(target)
  } catch (error) {
    if (isModuleNotFound(error, target)) return undefined
    const reason = error instanceof Error ? error.message : String(error)
    reportWarning(
      `WARNING: quotapus could not load extension "${target}": ${reason}. Continuing in Free Core mode.`,
      "quotapus.extension.failed",
      error instanceof Error ? error : undefined,
      { extension: target },
    )
    return undefined
  }

  const factory = (mod as { createQuotapusExtension?: unknown }).createQuotapusExtension
  if (typeof factory !== "function") {
    reportWarning(
      `WARNING: extension "${target}" does not export createQuotapusExtension(). Continuing in Free Core mode.`,
      "quotapus.extension.invalid",
      undefined,
      { extension: target },
    )
    return undefined
  }

  const extension = (factory as QuotapusExtensionFactory)()
  reportNote(`quotapus loaded extension "${extension.name}"`, "quotapus.extension.loaded", {
    extension: extension.name,
  })
  return extension
}
