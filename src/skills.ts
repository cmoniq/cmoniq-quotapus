/**
 * Bundled rizzdeck skill delivery, drift checking, and cleanup for quotapus.
 *
 * Delegates compilation and IDE/rizzplay placement to `@cmoniq/cmoniq-rizzler`.
 */
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { xdgConfigHome, type CmoniqPushFunction } from "@cmoniq/cmoniq-config"
import {
  checkToolSkills,
  installToolSkills,
  loadRizzdeck,
  pushRizzplay,
  removeToolSkills,
  validateRizzdeck,
  type PushRizzplayOptions,
  type PushRizzplayReport,
  type ToolCheckReport,
  type ToolRemoveReport,
} from "@cmoniq/cmoniq-rizzler"
import { QUOTAPUS_TOOL } from "./registry.js"

/** Folder holding the bundled rizzdeck inside the quotapus package. */
const DECK_FOLDER_NAME = "rizzdeck"

/** Manifest filename inside the rizzdeck folder. */
const DECK_FILE_NAME = "rizzdeck.json"

/** Maximum parent hops when locating the package root from `src/` or `dist/src/`. */
const MAX_PACKAGE_SEARCH_DEPTH = 6

/** Locate the bundled `rizzdeck/` directory shipped inside the quotapus package. */
export function quotapusDeckFolder(
  start: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  let folder = start
  for (let depth = 0; depth < MAX_PACKAGE_SEARCH_DEPTH; depth += 1) {
    const candidate = join(folder, DECK_FOLDER_NAME)
    if (existsSync(join(candidate, DECK_FILE_NAME))) return candidate
    const parent = dirname(folder)
    if (parent === folder) return undefined
    folder = parent
  }
  return undefined
}

/** Load and validate quotapus's bundled rizzdeck or fail loudly if missing. */
function loadBundledDeck(): { readonly deckFolder: string; readonly deck: ReturnType<typeof loadRizzdeck> } {
  const deckFolder = quotapusDeckFolder()
  if (deckFolder === undefined) {
    throw new Error(
      `ERROR: the bundled rizzdeck of ${QUOTAPUS_TOOL} is missing (expected ${DECK_FOLDER_NAME}/${DECK_FILE_NAME}).`,
    )
  }
  const deck = loadRizzdeck(deckFolder)
  validateRizzdeck(deck)
  return { deckFolder, deck }
}

/** Resolve the pushFunction record for `tools.quotapus` in `cmoniq-tools.json`. */
export function quotapusPushFunction(deckFolder: string): CmoniqPushFunction {
  return { entry: resolve(deckFolder, "../dist/src/skills.js"), push: "pushQuotapusRizzplay" }
}

/** Rizzplay push function invoked by rizzstructions to refresh quotapus's compiled rizzplay. */
export function pushQuotapusRizzplay(options: PushRizzplayOptions = {}): PushRizzplayReport {
  const deckFolder = quotapusDeckFolder()
  const env = options.env ?? process.env
  const activeConfig = env.QUOTAPUS_CONFIG?.trim() || join(xdgConfigHome(env), "quotapus", "config.json")
  return pushRizzplay({
    tool: QUOTAPUS_TOOL,
    ...(deckFolder === undefined ? {} : { deckFolder }),
    configFiles: [activeConfig],
    env,
    dryRun: options.dryRun,
    base: options.base,
  })
}

/** Deliver quotapus's bundled skills (or rizzplay when governed by rizzstructions). */
export function deliverQuotapusSkills(options: {
  readonly configPath: string
  readonly env?: NodeJS.ProcessEnv
}): readonly string[] {
  const { deckFolder, deck } = loadBundledDeck()
  const report = installToolSkills({
    tool: QUOTAPUS_TOOL,
    deck,
    deckFolder,
    configFiles: [options.configPath],
    pushFunction: quotapusPushFunction(deckFolder),
    env: options.env ?? process.env,
  })
  return [...report.written, ...report.rizzplays]
}

/** Check installed quotapus skills against the bundled rizzdeck without writing disk. */
export function checkQuotapusSkills(options: {
  readonly configPath: string
  readonly env?: NodeJS.ProcessEnv
}): ToolCheckReport {
  const { deckFolder, deck } = loadBundledDeck()
  return checkToolSkills({
    tool: QUOTAPUS_TOOL,
    deck,
    deckFolder,
    configFiles: [options.configPath],
    env: options.env ?? process.env,
  })
}

/** Remove rizzler-managed quotapus skills and rizzplays recorded in the tools registry. */
export function removeQuotapusSkills(
  options: { readonly env?: NodeJS.ProcessEnv } = {},
): ToolRemoveReport {
  return removeToolSkills({
    tool: QUOTAPUS_TOOL,
    env: options.env ?? process.env,
  })
}
