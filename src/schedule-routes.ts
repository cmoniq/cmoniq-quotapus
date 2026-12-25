/**
 * HTTP management routes for one-off unreserved calendar windows and multi-machine
 * developer-activity snapshots (SRQ-QTP-019, SRQ-QTP-020).
 *
 * Mounted behind `QuotapusServer`'s fail-closed token authentication. Every mutation
 * notifies `onScheduleChange` so `quotapus-pro` triggers an immediate debounced replan.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import {
  isValidMachineId,
  parseMachineActivitySnapshot,
  readAllMachineActivitySnapshots,
  readMachineActivitySnapshot,
  writeMachineActivitySnapshot,
} from "./activity-store.js"
import { answerJson } from "./http-answer.js"
import { reportNote } from "./output.js"
import { handleQuotaRoute } from "./quota-routes.js"
import {
  addUnreservedWindow,
  readUnreservedWindows,
  removeUnreservedWindow,
} from "./unreserved-store.js"

/** Maximum JSON payload size for schedule management routes (128 KiB). */
const MAX_SCHEDULE_BODY_BYTES = 131_072

/** Dependencies for handling schedule management routes. */
export interface ScheduleRoutesOptions {
  readonly stateDir: () => string
  readonly onScheduleChange: () => void
  readonly now?: () => Date
}

/** Create the route handler passed to `QuotapusServer`'s `extraRoute` hook. */
export function createScheduleRouteHandler(
  options: ScheduleRoutesOptions,
): (request: IncomingMessage, response: ServerResponse, path: string) => Promise<boolean> {
  const now = options.now ?? ((): Date => new Date())

  return async (request, response, path) => {
    const method = request.method ?? "GET"

    if (path === "/v1/unreserved-windows") {
      if (method === "GET") {
        const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1")
        const includeExpired = parsedUrl.searchParams.get("all") === "1"
        const windows = readUnreservedWindows(options.stateDir(), {
          now: now(),
          includeExpired,
        })
        answerJson(response, 200, { windows })
        return true
      }
      if (method === "POST") {
        const body = await readJsonBody(request)
        if (!body.ok) {
          answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
          return true
        }
        const added = addUnreservedWindow(options.stateDir(), body.value, now())
        if (!added.ok) {
          answerJson(response, added.conflict ? 409 : 400, {
            error: { kind: added.conflict ? "conflict" : "invalid_request", message: added.reason },
          })
          return true
        }
        reportNote("quotapus added one-off unreserved calendar window", "quotapus.unreserved.added", {
          window_id: added.window.id,
          start: added.window.start,
          end: added.window.end,
        })
        options.onScheduleChange()
        answerJson(response, 201, { window: added.window })
        return true
      }
      answerJson(response, 405, { error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` } })
      return true
    }

    if (path.startsWith("/v1/unreserved-windows/")) {
      const id = decodeURIComponent(path.slice("/v1/unreserved-windows/".length))
      if (method === "DELETE") {
        const result = removeUnreservedWindow(options.stateDir(), id, now())
        if (!result.removed) {
          answerJson(response, 404, {
            error: { kind: "not_found", message: `unreserved window "${id}" does not exist` },
          })
          return true
        }
        reportNote("quotapus removed unreserved calendar window", "quotapus.unreserved.removed", {
          window_id: id,
        })
        options.onScheduleChange()
        answerJson(response, 200, { removed: true, id })
        return true
      }
      answerJson(response, 405, { error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` } })
      return true
    }

    if (path === "/v1/activity") {
      if (method === "GET") {
        const snapshots = readAllMachineActivitySnapshots(options.stateDir(), now())
        answerJson(response, 200, {
          machines: snapshots.map((snapshot) => ({
            machineId: snapshot.machineId,
            subscriptions: snapshot.subscriptions,
            activeHourCount: snapshot.activeHours.length,
            updatedAt: snapshot.updatedAt,
          })),
        })
        return true
      }
      answerJson(response, 405, { error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` } })
      return true
    }

    if (path.startsWith("/v1/activity/")) {
      const machineId = decodeURIComponent(path.slice("/v1/activity/".length))
      if (!isValidMachineId(machineId)) {
        answerJson(response, 400, {
          error: { kind: "invalid_request", message: `invalid machineId: ${JSON.stringify(machineId)}` },
        })
        return true
      }
      if (method === "GET") {
        const snapshot = readMachineActivitySnapshot(options.stateDir(), machineId, now())
        if (!snapshot) {
          answerJson(response, 404, {
            error: { kind: "not_found", message: `no activity snapshot recorded for machine "${machineId}"` },
          })
          return true
        }
        answerJson(response, 200, { snapshot })
        return true
      }
      if (method === "PUT") {
        const body = await readJsonBody(request)
        if (!body.ok) {
          answerJson(response, body.status, { error: { kind: "invalid_request", message: body.reason } })
          return true
        }
        const parsed = parseMachineActivitySnapshot(machineId, body.value, now())
        if (!parsed.ok) {
          answerJson(response, 400, { error: { kind: "invalid_request", message: parsed.reason } })
          return true
        }
        writeMachineActivitySnapshot(options.stateDir(), parsed.value)
        reportNote("quotapus recorded machine developer-activity snapshot", "quotapus.activity.updated", {
          machine_id: machineId,
          subscriptions: parsed.value.subscriptions,
          active_hours: parsed.value.activeHours.length,
        })
        options.onScheduleChange()
        answerJson(response, 200, { snapshot: parsed.value })
        return true
      }
      answerJson(response, 405, { error: { kind: "method_not_allowed", message: `${method} not allowed on ${path}` } })
      return true
    }

    if (
      await handleQuotaRoute(request, response, path, {
        stateDir: options.stateDir,
        onScheduleChange: options.onScheduleChange,
        now,
        readJsonBody,
      })
    ) {
      return true
    }

    return false
  }
}

/** Read and parse a bounded JSON request body. */
async function readJsonBody(
  request: IncomingMessage,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: number; readonly reason: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_SCHEDULE_BODY_BYTES) {
      return {
        ok: false,
        status: 413,
        reason: `request body exceeds maximum size of ${MAX_SCHEDULE_BODY_BYTES} bytes`,
      }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text.length === 0) {
    return { ok: false, status: 400, reason: "request body is empty; expected JSON" }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, status: 400, reason: `request body is not valid JSON: ${detail}` }
  }
}
