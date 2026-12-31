/**
 * The server of quotapus.
 *
 * One process per machine, on the loopback interface only. Four routes:
 *
 * - `POST /v1/chat/completions` — the call of a tool (standard OpenAI protocol with
 *   requested `model` validated against `allowedModels`, plus optional `caller`/`tool`).
 * - `GET /v1/models` — the models the configuration allows at the moment of the question
 *   (SRQ-QTP-013).
 * - `GET /health` — the answer that tells whether quotapus runs.
 * - `GET /limits` — the room left in the subscriptions (SRQ-QTP-008).
 *
 * Disallowed or missing models are refused without calling the provider (SRQ-QTP-001).
 * Every answered, refused, or failed call writes one structured cmon-logging line
 * (SRQ-QTP-006) — the call of a tool is answered in `completion-route.ts`.
 *
 * Every request runs inside the context that its headers carry: the lines of the request
 * and the call to the provider carry the trace and the keys of the caller.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { withRequestContext } from "@cmoniq/cmoniq-logging"
import { answerAdviseDismissRoute, answerAdviseRoute } from "./advise-route.js"
import { answerCompletion } from "./completion-route.js"
import {
  answerCalibrationRoute,
  answerFitRoute,
  answerSessionUsageRoute,
  answerTaskObservationRoute,
} from "./fit-route.js"
import { readLimits } from "./limits.js"
import { answerJson } from "./http-answer.js"
import { answerProviderLeaseRoute } from "./provider-lease-route.js"
import {
  DEFAULT_BIND_HOST,
  isAuthorizedBearer,
  isLoopbackHost,
  MIN_API_TOKEN_LENGTH,
} from "./server-auth.js"
import { VERSION } from "./version.js"
import type { QuotapusConfig } from "./config.js"

/** What the server needs to answer a request. */
export interface ServerDependencies {
  /** The configuration that serves the requests now — it changes with a hot reload. */
  readonly config: () => QuotapusConfig
  /** The key of the subscription. It is read when the process starts and kept in memory. */
  readonly providerKey: () => string
  /**
   * The key of a subscription — undefined when its reference cannot be read.
   *
   * The room left of a subscription is asked of the provider with the key of that
   * subscription. A subscription whose key cannot be read is answered as unknown,
   * with the reason: the tool says what it cannot know and never guesses a number.
   */
  readonly subscriptionKey?: (name: string) => string | undefined
  /** Optional bearer token enforced on every route except `GET /health` (SRQ-QTP-018). */
  readonly apiToken?: string
  /** Optional state directory holding persisted quota snapshots and JSONL history (SRQ-QTP-022). */
  readonly stateDir?: () => string
  /** Optional clock override for deterministic staleness tests. */
  readonly now?: () => Date
  /** Optional handler for schedule-input routes (`/v1/unreserved-windows`, `/v1/activity/*`, `/v1/limits/*`). */
  readonly extraRoute?: (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
  ) => Promise<boolean>
  /** The call to the provider — the tests give their own. */
  readonly fetchImpl?: typeof fetch
}

/** The server of quotapus. */
export class QuotapusServer {
  private server?: Server
  private readonly startedAt = Date.now()

  /** What the server needs to answer a request. */
  constructor(private readonly dependencies: ServerDependencies) {}

  /**
   * Listen on `host` (defaulting to loopback 127.0.0.1) and answer the port that was taken.
   *
   * The bind is refused when it would open a server that the network of the machine can
   * reach without a token (SRQ-QTP-018): a non-loopback address needs an `apiToken` of at
   * least `MIN_API_TOKEN_LENGTH` characters, and a token that is set must be that long on
   * every interface. The rule is checked here and not only in the command line, so that a
   * program that starts the server itself cannot open what the command line refuses.
   */
  async listen(port: number, host: string = DEFAULT_BIND_HOST): Promise<number> {
    assertBindIsAuthorized(host, this.dependencies.apiToken)
    const server = createServer((request, response) => {
      void withRequestContext(request.headers, () => this.handle(request, response))
    })
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise)
      server.listen(port, host, () => {
        server.removeListener("error", rejectPromise)
        resolvePromise()
      })
    })
    this.server = server
    return (server.address() as AddressInfo).port
  }

  /**
   * The address the server listens on — the loopback interface only (SRQ-QTP-005).
   *
   * Another machine of the network cannot reach a server that binds 127.0.0.1: the address
   * is the proof of that, and the tests read it.
   */
  get address(): string | undefined {
    const server = this.server
    if (!server) return undefined
    const info = server.address() as AddressInfo | null
    if (!info) return undefined
    return `${info.address}:${info.port}`
  }

  /** Stop the server and release its port. */
  async close(): Promise<void> {
    const server = this.server
    if (!server) return
    // The callers of the test keep their connection open; the close would wait for them.
    server.closeAllConnections()
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise())
    })
    this.server = undefined
  }

  /** Answer one request of a caller. */
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "/").split("?")[0] ?? "/"
    if (request.method === "GET" && path === "/health") {
      this.answerHealth(response)
      return
    }
    if (!isAuthorizedBearer(request.headers.authorization, this.dependencies.apiToken)) {
      this.answerJson(response, 401, {
        error: {
          kind: "unauthorized",
          message: "missing or invalid API authorization token",
        },
      })
      return
    }
    if (request.method === "GET" && path === "/limits") {
      await this.answerLimits(response)
      return
    }
    if (path === "/v1/advise" || path === "/v1/advise/dismiss") {
      const config = this.dependencies.config()
      const deps = {
        config: () => config,
        subscriptionKey: this.dependencies.subscriptionKey ?? ((): undefined => undefined),
        ...(this.dependencies.stateDir ? { stateDir: this.dependencies.stateDir } : {}),
        ...(this.dependencies.now ? { now: this.dependencies.now } : {}),
        ...(this.dependencies.fetchImpl ? { fetchImpl: this.dependencies.fetchImpl } : {}),
      }
      if (path === "/v1/advise") {
        await answerAdviseRoute(request, response, deps)
      } else {
        await answerAdviseDismissRoute(request, response, deps)
      }
      return
    }
    if (path === "/v1/leases" || path.startsWith("/v1/leases/")) {
      await answerProviderLeaseRoute(request, response, path, {
        ...(this.dependencies.stateDir ? { stateDir: this.dependencies.stateDir } : {}),
        bounds: () => this.dependencies.config().providerLeases,
        ...(this.dependencies.now ? { now: this.dependencies.now } : {}),
      })
      return
    }
    if (
      path === "/v1/usage/sessions" ||
      path === "/v1/estimates/observations" ||
      path === "/v1/estimates/calibration" ||
      path === "/v1/fit"
    ) {
      const config = this.dependencies.config()
      const deps = {
        config: () => config,
        subscriptionKey: this.dependencies.subscriptionKey ?? ((): undefined => undefined),
        ...(this.dependencies.stateDir ? { stateDir: this.dependencies.stateDir } : {}),
        ...(this.dependencies.now ? { now: this.dependencies.now } : {}),
        ...(this.dependencies.fetchImpl ? { fetchImpl: this.dependencies.fetchImpl } : {}),
      }
      if (path === "/v1/usage/sessions") {
        await answerSessionUsageRoute(request, response, deps)
      } else if (path === "/v1/estimates/observations") {
        await answerTaskObservationRoute(request, response, deps)
      } else if (path === "/v1/estimates/calibration") {
        await answerCalibrationRoute(request, response, deps)
      } else {
        await answerFitRoute(request, response, deps)
      }
      return
    }
    if (request.method === "GET" && path === "/v1/models") {
      this.answerModels(response)
      return
    }
    if (request.method === "POST" && path === "/v1/chat/completions") {
      await answerCompletion(request, response, this.dependencies)
      return
    }
    if (this.dependencies.extraRoute && (await this.dependencies.extraRoute(request, response, path))) {
      return
    }
    this.answerJson(response, 404, { error: { kind: "not_found", message: `there is no route ${path}` } })
  }

  /** Answer the question whether quotapus runs. */
  private answerHealth(response: ServerResponse): void {
    this.answerJson(response, 200, {
      status: "ok",
      service: "quotapus",
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
    })
  }

  /**
   * Answer the question how much room is left in the subscriptions (SRQ-QTP-008).
   *
   * The answer always holds every subscription: the ones whose room left cannot be read
   * are named with their reason. The route never fails — a tool that asks for the room
   * left of a machine gets the truth about it, even when the truth is that it is unknown.
   */
  private async answerLimits(response: ServerResponse): Promise<void> {
    const config = this.dependencies.config()
    const answer = await readLimits({
      config: () => config,
      subscriptionKey: this.dependencies.subscriptionKey ?? ((): undefined => undefined),
      ...(this.dependencies.stateDir ? { stateDir: this.dependencies.stateDir } : {}),
      ...(this.dependencies.now ? { now: this.dependencies.now } : {}),
      ...(this.dependencies.fetchImpl ? { fetchImpl: this.dependencies.fetchImpl } : {}),
    })
    this.answerJson(response, 200, answer)
  }

  /**
   * Answer the question which models quotapus serves (SRQ-QTP-013).
   *
   * The answer holds the models of the configuration that serves at the moment of the
   * question: a configuration that changed in the meantime changes the next answer, and a
   * program that asks learns what quotapus serves now — not what it served when it started.
   */
  private answerModels(response: ServerResponse): void {
    const models = this.dependencies.config().allowedModels
    this.answerJson(response, 200, {
      object: "list",
      data: models.map((model) => ({ id: model, object: "model", owned_by: "quotapus" })),
    })
  }

  /** Answer with a body of JSON. */
  private answerJson(response: ServerResponse, status: number, body: unknown): void {
    answerJson(response, status, body)
  }
}

/**
 * Refuse a bind that would open a server the network of the machine can reach (SRQ-QTP-018).
 *
 * The rule is the one of `resolveServerBind`, applied to the token the server was given: a
 * non-loopback address needs a token of at least `MIN_API_TOKEN_LENGTH` characters, and a
 * token that is set must be that long on every interface. Only the length of the token
 * reaches this function: the value of it is never held here and never part of a message.
 */
function assertBindIsAuthorized(host: string, apiToken: string | undefined): void {
  const tokenLength = (apiToken ?? "").length
  if (!isLoopbackHost(host)) {
    if (tokenLength === 0) {
      throw new Error(
        `non-loopback bind host "${host}" requires an apiToken of at least ` +
          `${MIN_API_TOKEN_LENGTH} characters; refusing to expose an unauthenticated server`,
      )
    }
    if (tokenLength < MIN_API_TOKEN_LENGTH) {
      throw new Error(
        `the apiToken is too short (${tokenLength} characters); non-loopback bind host ` +
          `"${host}" requires at least ${MIN_API_TOKEN_LENGTH} characters`,
      )
    }
    return
  }
  if (tokenLength > 0 && tokenLength < MIN_API_TOKEN_LENGTH) {
    throw new Error(
      `the apiToken is too short (${tokenLength} characters); provide at least ` +
        `${MIN_API_TOKEN_LENGTH} characters or unset it on loopback`,
    )
  }
}
