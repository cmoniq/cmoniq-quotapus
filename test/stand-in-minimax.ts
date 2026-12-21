/**
 * The stand-in for MiniMax.
 *
 * A local program that speaks the same protocol as the provider: a chat completion in, a
 * chat completion out. It stands in for the provider in the tests of quotapus, so that no
 * test calls a real model and no test spends a token of the subscription (the chain of
 * PLAN-10 forbids both).
 *
 * The stand-in counts the requests it received and keeps their bodies: a test proves with
 * them which model quotapus forwarded and which key it sent.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

/** The ways the stand-in can answer. */
export type StandInMode =
  | "answer"
  | "limit"
  | "limit_inside_200"
  | "error_inside_200"
  | "refused"
  | "garbage"
  | "server_error"
  | "stream"

/** One request that the stand-in received. */
export interface StandInRequest {
  readonly path: string
  readonly body: Record<string, unknown>
  readonly authorization?: string
}

export class StandInProvider {
  /** The requests that the stand-in received — the evidence of what quotapus sent. */
  readonly requests: StandInRequest[] = []
  /** The way the stand-in answers the next request. */
  mode: StandInMode = "answer"
  /** The text of the answer. */
  answer = "the answer of the stand-in"
  /**
   * The reasoning of the stand-in.
   *
   * A reasoning model writes its reasoning before its answer and the provider sends the
   * reasoning in a field of its own: the stand-in does the same, so that the test proves
   * that the reasoning stays out of the answer of the tool.
   */
  reasoning = "the reasoning of the stand-in"
  /** The tokens the stand-in counts. */
  promptTokens = 11
  completionTokens = 7
  /** Whether the stand-in includes the `usage` object in its answer. */
  includeUsage = true
  /**
   * How long the answer of the stand-in takes.
   *
   * The real provider closes a call that waits for the whole answer after 60 seconds, so
   * the stand-in needs to be able to answer later than that: the test of a call that
   * lasts longer than a minute proves that quotapus waits for the provider.
   */
  answerInMs = 0
  /** The time of the next reset that the stand-in names when it reports a reached limit. */
  resetAt = "2026-12-05T19:00:00.000Z"
  /**
   * The answer of the remains endpoint.
   *
   * The shape is the shape of the real answer of MiniMax: the names of the fields and
   * the names of the windows were read from a live call on 2026-12-05. The times are
   * counted from the moment the stand-in is built, so that the reset of a window is
   * always in the future.
   */
  tokenPlan: unknown = tokenPlanOf()
  /** The status of the answer of the remains endpoint — the tests use it to fail it. */
  remainsStatus = 200
  private server?: Server
  private address?: string

  /** Start the stand-in and return the address it listens on. */
  async start(): Promise<string> {
    const server = createServer((request, response) => {
      this.handle(request, response)
    })
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", rejectPromise)
        resolvePromise()
      })
    })
    this.server = server
    const info = server.address() as AddressInfo
    this.address = `http://127.0.0.1:${info.port}`
    return this.address
  }

  /** Stop the stand-in and release its port. */
  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    // The client of the test keeps its connection open; the close would wait for it.
    server.closeAllConnections()
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise())
    })
    this.server = undefined
    this.address = undefined
  }

  /** The address of the stand-in — undefined when it does not run. */
  get url(): string | undefined {
    return this.address
  }

  /** How many requests the stand-in received. */
  get calls(): number {
    return this.requests.length
  }

  /** Answer one request. */
  private handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): void {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      let body: Record<string, unknown> = {}
      try {
        body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}
      } catch {
        body = {}
      }
      const authorization = request.headers.authorization
      this.requests.push({
        path: request.url ?? "",
        body,
        ...(typeof authorization === "string" ? { authorization } : {}),
      })
      this.writeAnswer(response, request.url ?? "")
    })
  }

  /** Write the answer that the mode of the stand-in asks for. */
  private writeAnswer(response: import("node:http").ServerResponse, path: string): void {
    if (path.endsWith("/token_plan/remains")) {
      if (this.remainsStatus !== 200) {
        this.write(response, this.remainsStatus, {
          error: { code: 1004, message: "invalid api key" },
        })
        return
      }
      this.write(response, 200, this.tokenPlan)
      return
    }
    if (this.mode === "limit") {
      this.write(response, 429, {
        error: { code: 2056, message: "the limit is reached" },
        reset_at: this.resetAt,
      })
      return
    }
    if (this.mode === "limit_inside_200") {
      this.write(response, 200, {
        id: "stand-in",
        choices: [],
        base_resp: { status_code: 2056, status_msg: "insufficient resources" },
        reset_at: this.resetAt,
      })
      return
    }
    if (this.mode === "error_inside_200") {
      this.write(response, 200, {
        id: "stand-in",
        choices: null,
        base_resp: { status_code: 2013, status_msg: "invalid params, unknown model" },
      })
      return
    }
    if (this.mode === "refused") {
      this.write(response, 401, { error: { code: 1004, message: "invalid api key" } })
      return
    }
    if (this.mode === "garbage") {
      this.write(response, 200, { id: "stand-in", unexpected: true })
      return
    }
    if (this.mode === "server_error") {
      this.write(response, 500, { error: { code: 1000, message: "the provider is busy" } })
      return
    }
    if (this.mode === "stream") {
      this.writeStream(response)
      return
    }
    this.write(response, 200, {
      id: "stand-in",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: this.answer }, finish_reason: "stop" }],
      ...(this.includeUsage
        ? { usage: { prompt_tokens: this.promptTokens, completion_tokens: this.completionTokens, total_tokens: 18 } }
        : {}),
    })
  }

  /** Write a body of JSON. */
  private write(response: import("node:http").ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body)
    response.writeHead(status, { "content-type": "application/json" })
    response.end(text)
  }

  /**
   * Write the answer as a stream of events.
   *
   * The first event goes out at once and the answer follows after the time of the
   * stand-in: the provider keeps the connection alive while it writes, and so does the
   * stand-in.
   */
  private writeStream(response: import("node:http").ServerResponse): void {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    const created = Math.floor(Date.now() / 1000)
    this.writeEvent(response, {
      id: "stand-in",
      object: "chat.completion.chunk",
      created,
      model: "stand-in",
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    })
    this.writeEvent(response, {
      id: "stand-in",
      object: "chat.completion.chunk",
      created,
      model: "stand-in",
      choices: [{ index: 0, delta: { reasoning_content: this.reasoning }, finish_reason: null }],
    })
    const answer = setTimeout(() => {
      this.writeEvent(response, {
        id: "stand-in",
        object: "chat.completion.chunk",
        created,
        model: "stand-in",
        choices: [{ index: 0, delta: { content: this.answer }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: this.promptTokens,
          completion_tokens: this.completionTokens,
          total_tokens: this.promptTokens + this.completionTokens,
        },
      })
      response.write("data: [DONE]\n\n")
      response.end()
    }, this.answerInMs)
    response.on("close", () => clearTimeout(answer))
  }

  /** Write one event of the stream. */
  private writeEvent(response: import("node:http").ServerResponse, event: unknown): void {
    response.write(`data: ${JSON.stringify(event)}\n\n`)
  }
}

/**
 * The answer of the remains endpoint, in the shape of the real answer.
 *
 * One record per model, and in every record the two windows of the plan: the window of
 * five hours (`current_interval_*`, `start_time`, `end_time`, `remains_time`) and the
 * week (`current_weekly_*`, `weekly_start_time`, `weekly_end_time`, `weekly_remains_time`).
 * The share that is left is a percent; the counts are there only for the window that
 * holds a limit of counts.
 */
function tokenPlanOf(now: number = Date.now()): unknown {
  const fiveHours = 5 * 60 * 60 * 1000
  const sevenDays = 7 * 24 * 60 * 60 * 1000
  return {
    model_remains: [
      {
        start_time: now - fiveHours,
        end_time: now + fiveHours,
        remains_time: fiveHours,
        current_interval_total_count: 0,
        current_interval_usage_count: 0,
        model_name: "general",
        current_weekly_total_count: 0,
        current_weekly_usage_count: 0,
        weekly_start_time: now - sevenDays,
        weekly_end_time: now + sevenDays,
        weekly_remains_time: sevenDays,
        current_interval_status: 1,
        current_interval_remaining_percent: 60,
        current_weekly_status: 1,
        current_weekly_remaining_percent: 57,
      },
      {
        start_time: now - fiveHours,
        end_time: now + fiveHours,
        remains_time: fiveHours,
        current_interval_total_count: 3,
        current_interval_usage_count: 0,
        model_name: "video",
        current_weekly_total_count: 21,
        current_weekly_usage_count: 0,
        weekly_start_time: now - sevenDays,
        weekly_end_time: now + sevenDays,
        weekly_remains_time: sevenDays,
        current_interval_status: 1,
        current_interval_remaining_percent: 100,
        current_weekly_status: 1,
        current_weekly_remaining_percent: 100,
      },
    ],
    base_resp: { status_code: 0, status_msg: "success" },
  }
}
