/**
 * The `serve` command: the process that serves the calls of the tools.
 *
 * The process listens on the loopback interface (SRQ-QTP-005) and serves the calls of the
 * tools. It reads the configuration again while it runs: a change applies to the next
 * request, and a configuration that cannot be loaded is refused with its reason while the
 * previous one keeps serving (SRQ-QTP-007, SRQ-QTP-010).
 *
 * If an optional extension such as `@cmoniq/cmoniq-quotapus-pro` is installed, it starts
 * alongside the HTTP server and stops cleanly on shutdown.
 */

import { computeCurrentAdvice } from "./advise-route.js"
import { configIgnoredWarning } from "./cli-refusals.js"
import { ConfigHolder, defaultQuotapusStateDir, type QuotapusConfig } from "./config.js"
import { loadQuotapusExtension, type QuotapusExtension } from "./extension.js"
import { readLimits } from "./limits.js"
import { getLogger } from "./logger.js"
import { printResult, reportNote, reportWarning } from "./output.js"
import { publishQuotaAdviceToRizzstructions } from "./rizzstructions-publish.js"
import { createScheduleRouteHandler } from "./schedule-routes.js"
import type { SecretReader } from "./secrets.js"
import { resolveServerBind } from "./server-auth.js"
import { QuotapusServer } from "./server.js"
import { readKey, readSubscriptionKey } from "./subscription-keys.js"

/** What the process needs to serve the calls of the tools. */
export interface ServeOptions {
  /** The file the configuration was read from. */
  readonly configPath: string
  /** The configuration that the process starts with. */
  readonly config: QuotapusConfig
  /** The reader of the keys of the subscriptions. */
  readonly reader: SecretReader
  /** The key of the provider of the upstream. */
  readonly providerKey: string
  /** Optional explicit extension override (`null` disables automatic probing). */
  readonly extension?: QuotapusExtension | null
  /** Optional environment override for bind host / bearer token resolution. */
  readonly env?: NodeJS.ProcessEnv
}

/** Serve the calls of the tools until the process is asked to stop. */
export async function serve(options: ServeOptions): Promise<void> {
  const { configPath, config, reader } = options
  const env = options.env ?? process.env
  const bind = resolveServerBind(config, env)
  if (!bind.ok) {
    throw new Error(bind.reason)
  }

  let providerKey = options.providerKey
  const holder = new ConfigHolder(configPath, config)
  const scheduleListeners = new Set<() => void>()
  const notifyScheduleChange = (): void => {
    for (const listener of scheduleListeners) {
      try {
        listener()
      } catch {
        // Individual listener failures must not disrupt HTTP route responses.
      }
    }
  }
  const resolveStateDir = (): string => holder.config.stateDir ?? defaultQuotapusStateDir(env)
  const pushLocalAdvice = (): void => {
    void computeCurrentAdvice({
      config: () => holder.config,
      subscriptionKey: (name) => readSubscriptionKey(reader, holder.config, name),
      stateDir: resolveStateDir,
    })
      .then((advice) =>
        publishQuotaAdviceToRizzstructions(advice, { env, stateDir: resolveStateDir() }),
      )
      .catch(() => {})
  }
  scheduleListeners.add(pushLocalAdvice)
  const extraRoute = createScheduleRouteHandler({
    stateDir: resolveStateDir,
    onScheduleChange: notifyScheduleChange,
  })

  const server = new QuotapusServer({
    config: () => holder.config,
    providerKey: () => providerKey,
    // The room left of every subscription needs its own key: the key of the upstream
    // provider serves the calls, the other keys serve the limits.
    subscriptionKey: (name) => readSubscriptionKey(reader, holder.config, name),
    stateDir: resolveStateDir,
    ...(bind.apiToken ? { apiToken: bind.apiToken } : {}),
    extraRoute,
  })
  const port = await server.listen(config.port, bind.host)
  pushLocalAdvice()
  printResult(`quotapus listens on ${bind.host}:${port}`)
  reportNote("quotapus serves the calls of the tools", "quotapus.serve.started", {
    host: bind.host,
    port,
    authenticated: bind.apiToken !== undefined,
    models: config.allowedModels,
  })

  let pendingProviderKey: string | undefined
  holder.start(
    (result) => {
      if (!result.ok) {
        pendingProviderKey = undefined
        reportWarning(
          configIgnoredWarning(configPath, result.reason),
          result.event ?? "quotapus.config.refused",
        )
        return
      }
      if (pendingProviderKey !== undefined) {
        providerKey = pendingProviderKey
        pendingProviderKey = undefined
      }
      reportNote("quotapus serves with the configuration of the file", "quotapus.config.reloaded", {
        config: configPath,
        models: result.config.allowedModels,
      })
    },
    (candidate) => {
      try {
        pendingProviderKey = readKey(reader, candidate)
        return { ok: true }
      } catch (err) {
        pendingProviderKey = undefined
        const reason = err instanceof Error ? err.message : String(err)
        return { ok: false, reason, event: "quotapus.key.refused" }
      }
    },
  )

  const extension =
    options.extension === null
      ? undefined
      : options.extension !== undefined
        ? options.extension
        : await loadQuotapusExtension()

  const stopExtension = extension
    ? extension.start({
        getConfig: () => holder.config,
        readLimits: () =>
          readLimits({
            config: () => holder.config,
            subscriptionKey: (name) => readSubscriptionKey(reader, holder.config, name),
            stateDir: resolveStateDir,
          }),
        logger: getLogger(),
        stateDir: resolveStateDir(),
        onScheduleChange: (listener) => {
          scheduleListeners.add(listener)
          return () => {
            scheduleListeners.delete(listener)
          }
        },
      })
    : () => {}

  await new Promise<void>((resolvePromise) => {
    const stop = (): void => {
      stopExtension()
      holder.stop()
      void server.close().then(() => resolvePromise())
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
  })
}
