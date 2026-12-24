/**
 * Read-only local developer-activity timestamp extraction (SRQ-QTP-020, PRQ-BRD-003).
 *
 * Reads ONLY human-message timestamps from local OpenCode SQLite and Claude Code JSONL
 * histories and immediately truncates them to UTC hour boundaries within the trailing 4
 * weeks. Zero prompt content, file paths, or project metadata ever leave this module.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { homeDir, xdgDataHome } from "@cmoniq/cmoniq-config"
import { ACTIVITY_LOOKBACK_MS, toUtcHourIso } from "./activity-store.js"

/** Default path of the local OpenCode SQLite history database. */
export function defaultLocalOpenCodeDatabasePath(): string {
  return join(xdgDataHome(), "opencode", "opencode.db")
}

/** Default path of the local Claude Code projects directory. */
export function defaultLocalClaudeProjectsPath(): string {
  return join(homeDir(), ".claude", "projects")
}

/** Collect deduplicated UTC hour-truncated ISO timestamps from local agent histories. */
export function collectLocalActiveHours(options: {
  readonly openCodeDatabasePath?: string
  readonly claudeProjectsPath?: string
  readonly now?: Date
} = {}): readonly string[] {
  const now = options.now ?? new Date()
  const earliestMs = now.getTime() - ACTIVITY_LOOKBACK_MS
  const latestMs = now.getTime() + 60 * 60 * 1000
  const hours = new Set<string>()

  const openCodePath = options.openCodeDatabasePath ?? defaultLocalOpenCodeDatabasePath()
  try {
    for (const ms of readOpenCodeTimestamps(openCodePath)) {
      if (ms >= earliestMs && ms <= latestMs) hours.add(toUtcHourIso(ms))
    }
  } catch {
    // Locked or unreadable OpenCode DB must not block syncing other history sources.
  }

  const claudePath = options.claudeProjectsPath ?? defaultLocalClaudeProjectsPath()
  try {
    for (const ms of readClaudeTimestamps(claudePath)) {
      if (ms >= earliestMs && ms <= latestMs) hours.add(toUtcHourIso(ms))
    }
  } catch {
    // Unreadable Claude history must not block syncing OpenCode timestamps.
  }

  return [...hours].sort()
}

/** Read top-level user message timestamps from OpenCode SQLite (read-only). */
function readOpenCodeTimestamps(databasePath: string): number[] {
  if (!existsSync(databasePath)) return []
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const rows = database
      .prepare(
        "SELECT m.time_created AS created, m.data AS data FROM message m JOIN session s ON m.session_id = s.id WHERE s.parent_id IS NULL",
      )
      .all() as { created: number; data: string }[]
    const times: number[] = []
    for (const row of rows) {
      if (extractRole(row.data) !== "user") continue
      if (typeof row.created === "number" && Number.isFinite(row.created)) {
        times.push(row.created)
      }
    }
    return times
  } finally {
    database.close()
  }
}

/** Read human user message timestamps from Claude Code JSONL transcripts. */
function readClaudeTimestamps(projectsPath: string): number[] {
  if (!existsSync(projectsPath)) return []
  const times: number[] = []
  for (const project of readdirSync(projectsPath, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = join(projectsPath, project.name)
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
      const lines = readFileSync(join(projectDir, entry.name), "utf8").split("\n")
      for (const line of lines) {
        const ms = extractClaudeTimestamp(line)
        if (ms !== undefined) times.push(ms)
      }
    }
  }
  return times
}

function extractRole(data: string): string | undefined {
  try {
    const parsed = JSON.parse(data) as { role?: unknown }
    return typeof parsed.role === "string" ? parsed.role : undefined
  } catch {
    return undefined
  }
}

function extractClaudeTimestamp(line: string): number | undefined {
  if (line.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const entry = parsed as {
    type?: unknown
    isMeta?: unknown
    timestamp?: unknown
    message?: { content?: unknown }
  }
  if (entry.type !== "user" || entry.isMeta === true) return undefined
  const content = entry.message?.content
  if (
    Array.isArray(content) &&
    content.some((block) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "tool_result")
  ) {
    return undefined
  }
  if (typeof entry.timestamp !== "string") return undefined
  const ms = Date.parse(entry.timestamp)
  return Number.isNaN(ms) ? undefined : ms
}
