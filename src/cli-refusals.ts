/**
 * The refusals of quotapus.
 *
 * Every refusal that stops something carries the same parts in the same order: the verdict
 * on the first line, the cause with the values that caused it, the nearest match when
 * quotapus knows one, and the way out as a command that works as it is printed.
 *
 * A refusal is logged as ERROR and ends the run with an exit code that is not 0. A warning
 * carries the same parts, says what continues anyway, and ends the run with 0.
 */

import type { LevelNode } from "./cli-levels.js"

/**
 * A value of the caller, as a message shows it.
 *
 * A value that carries a line break would split the refusal into two texts, and the second
 * one would lose the verdict.
 */
export function asOneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim()
}

/** Migration hints for retired IDE-specific flags that moved out of quotapus into ide-adapter. */
const RETIRED_FLAG_MIGRATION_HINTS: Readonly<Record<string, string>> = {
  "sync-quota:--from-claude-statusline":
    "IDE-specific quota parsing moved to ide-adapter. Run: ide-adapter quota ingest --ide claude-code --format statusline --print-status (or pipe normalized JSON to: quotapus sync-quota --from-stdin)",
  "sync-quota:--from-claude-stream-json":
    "IDE-specific quota parsing moved to ide-adapter. Run: ide-adapter quota ingest --ide claude-code --format stream-json (or pipe normalized JSON to: quotapus sync-quota --from-stdin)",
  "sync-quota:--print-status":
    "Status-bar formatting moved to ide-adapter. Run: ide-adapter quota ingest --ide claude-code --format statusline --print-status",
  "sync-quota install:--claude-statusline":
    "IDE statusLine settings wiring moved to ide-adapter. Run: ide-adapter quota wire --ide claude-code",
}

/**
 * The refusal of a command line that names a word that the level does not know.
 *
 * The refusal names the word that was given, the level it was looked up in, the words and
 * the flags of that level, and the way out.
 */
export function unknownWordRefusal(
  tool: string,
  path: readonly string[],
  level: LevelNode,
  word: string,
  kind: "command" | "flag",
): string {
  const command = `${tool}${path.length > 0 ? ` ${path.join(" ")}` : ""}`
  const cleanWord = asOneLine(word)
  const lines = [
    kind === "command"
      ? `REFUSED: the command line names an unknown command: ${cleanWord}.`
      : `REFUSED: the command line names an unknown flag: ${cleanWord}.`,
    `The level of the command line: ${command}`,
  ]
  const migrationHint =
    kind === "flag" ? RETIRED_FLAG_MIGRATION_HINTS[`${path.join(" ")}:${cleanWord}`] : undefined
  if (migrationHint) lines.push(`Migration: ${migrationHint}`)
  const commands = level.children.map((child) => child.name)
  if (commands.length > 0) lines.push(`The commands of this level: ${commands.join(", ")}`)
  if (level.flags.length > 0) lines.push(`The flags of this level: ${level.flags.join(", ")}`)
  lines.push("The way out:", `  1. See what this level takes: ${command} --help`)
  return lines.join("\n")
}

/**
 * The refusal of a configuration that cannot be loaded.
 *
 * The refusal names the file that was read and the reason it could not be read, so that the
 * reader sees the path that was given.
 */
export function configRefusal(path: string, reason: string): string {
  return [
    "REFUSED: quotapus does not start with that configuration.",
    `The cause: ${asOneLine(reason)}`,
    `The configuration that was read: ${path}`,
    "The way out:",
    "  1. Correct the configuration in that file.",
    `  2. Check it: quotapus check --config ${path}`,
  ].join("\n")
}

/**
 * The refusal of a key of the subscription that cannot be read.
 *
 * The refusal names the reference of the key and never its value.
 */
export function keyRefusal(path: string, reason: string): string {
  return [
    "REFUSED: quotapus does not start with that configuration.",
    `The cause: ${asOneLine(reason)}`,
    `The configuration that was read: ${path}`,
    "The way out:",
    "  1. Correct the reference of the key in that file, or set the key in the environment.",
    `  2. Check it: quotapus check --config ${path}`,
  ].join("\n")
}

/**
 * The refusal of the running server that does not answer the room left.
 *
 * The command cannot do its work without the process that holds the keys, so the refusal
 * names the server that was asked and the way to start it.
 */
export function limitsRefusal(port: number, reason: string, startCommand: string): string {
  return [
    "ERROR: quotapus cannot read the room left in the subscriptions.",
    `The cause: ${asOneLine(reason)}`,
    `The server that was asked: 127.0.0.1:${port}`,
    "The way out:",
    `  1. Start the server: ${startCommand}`,
    `  2. Check that it runs: curl http://127.0.0.1:${port}/health`,
  ].join("\n")
}

/**
 * The warning of a configuration that the server keeps as it is.
 *
 * The server that runs keeps the configuration that works: the warning says what continues
 * anyway, and it ends the run with 0.
 */
export function configIgnoredWarning(path: string, reason: string): string {
  return [
    "WARNING: quotapus keeps the configuration it serves now.",
    `The cause: ${asOneLine(reason)}`,
    `The configuration that was read: ${path}`,
    "The way out:",
    "  1. Correct the configuration in that file; quotapus takes it on the next write.",
  ].join("\n")
}

/** The refusal of a program that did not start. */
export function startRefusal(reason: string): string {
  return [
    "ERROR: quotapus did not start.",
    `The cause: ${asOneLine(reason)}`,
    "The way out:",
    "  1. Check the configuration: quotapus check --config <path to the configuration>",
  ].join("\n")
}
