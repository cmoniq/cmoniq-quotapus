/**
 * The levels of the command line.
 *
 * A level is a word of the path of the command line: the tool itself, a command, a
 * subcommand. Every level knows its own words and its own flags, so that the usage of a
 * level can be printed and an unknown word can be refused with the words of that level.
 */

/** One level of the command line. */
export interface LevelNode {
  /** The word that names the level. */
  readonly name: string
  /** What the level does, in one line. */
  readonly summary: string
  /** The synopsis of the level, without the path that leads to it. */
  readonly usage: string
  /** The flags of the level. */
  readonly flags: readonly string[]
  /** The levels below this one. */
  readonly children: readonly LevelNode[]
}

/** The level the words of a command line address. */
export interface ResolvedLevel {
  /** The words that led to the level. */
  readonly path: readonly string[]
  /** The level itself. */
  readonly level: LevelNode
  /** The word of the command line that the level does not know. */
  readonly unknownCommand?: string
}

/**
 * The level of a path of words.
 *
 * The path is the list of the words that led to the level: the level itself is undefined
 * when the path names no level.
 */
export function findLevel(root: LevelNode, path: readonly string[]): LevelNode | undefined {
  let current: LevelNode = root
  for (const word of path) {
    const child: LevelNode | undefined = current.children.find((entry) => entry.name === word)
    if (!child) return undefined
    current = child
  }
  return current
}

/**
 * The level the words of a command line address.
 *
 * The words of the command line are the words before the first flag; a word that the
 * level does not know is the unknown command of that level. A level without words below
 * it takes values, so the first word that names no level ends the path there.
 */
export function resolveLevel(root: LevelNode, argv: readonly string[]): ResolvedLevel {
  const path: string[] = []
  let current: LevelNode = root
  for (const word of argv) {
    if (word.startsWith("-")) break
    const child: LevelNode | undefined = current.children.find((entry) => entry.name === word)
    if (!child) {
      if (current.children.length === 0) break
      return { path, level: current, unknownCommand: word }
    }
    path.push(word)
    current = child
  }
  return { path, level: current }
}

/**
 * The usage of a level.
 *
 * The usage of the tool is the text it ships; the usage of a level below it names the
 * path, the words below it and the flags it takes.
 */
export function levelUsage(tool: string, path: readonly string[], level: LevelNode): string {
  if (path.length === 0) return level.usage
  const lines = ["Usage:", `  ${tool} ${path.join(" ")} ${level.usage}`.trimEnd()]
  if (level.children.length > 0) {
    lines.push("", "Commands:")
    for (const child of level.children) {
      lines.push(`  ${child.name} — ${child.summary}`)
    }
  }
  if (level.flags.length > 0) {
    lines.push("", "Flags:")
    for (const flag of level.flags) {
      lines.push(`  ${flag}`)
    }
  }
  return lines.join("\n")
}

/** The flags of quotapus that take a following argument when written without `=`. */
const VALUE_FLAGS: readonly string[] = [
  "--config",
  "--rating",
  "--category",
  "--summary",
  "--origin",
  "--start",
  "--end",
  "--reason",
  "--id",
  "--priority",
  "--priorities-json",
  "--chain",
  "--project",
  "--model",
  "--task",
  "--machine",
  "--subscription",
  "--opencode-db",
  "--claude-dir",
  "--provider",
  "--interval",
  "--env-file",
  "--for",
  "--until",
  "--since",
  "--limit",
  "--pool",
]

/**
 * The first flag of the arguments that the level does not know.
 *
 * The value of a value-taking flag is not a flag: a word that follows `--config` belongs to it.
 */
export function unknownFlagOf(level: LevelNode, args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]
    if (!word?.startsWith("-")) continue
    const separator = word.indexOf("=")
    const flag = separator === -1 ? word : word.slice(0, separator)
    if (!level.flags.includes(flag)) return flag
    if (separator === -1 && VALUE_FLAGS.includes(flag)) index += 1
  }
  return undefined
}

/**
 * Tells whether the arguments ask for the usage of the level.
 *
 * The options `--help` and `-h` ask for it at every level.
 */
export function asksForUsage(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h")
}
