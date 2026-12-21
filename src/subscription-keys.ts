/**
 * The keys of the subscriptions.
 *
 * quotapus is the only program that holds a subscription key (PRQ-QTP-003). The key of the
 * provider of the upstream serves the calls of the tools; the key of a subscription serves
 * the room left of that subscription.
 */

import { SecretError, type SecretReader } from "./secrets.js"
import type { QuotapusConfig } from "./config.js"

/**
 * The key of the subscription of the provider of the upstream.
 *
 * The reference of the key is named when it is missing: the reader sees which provider has
 * no key, never a value.
 */
export function readKey(reader: SecretReader, config: QuotapusConfig): string {
  const reference = config.subscriptionKeys[config.upstream.provider]
  if (!reference) {
    throw new SecretError(`the provider "${config.upstream.provider}" has no key`)
  }
  return reader.read(reference)
}

/**
 * The key of a subscription, read from its reference when it is asked for.
 *
 * The key of the provider of the upstream serves the calls; the key of a subscription
 * serves the room left of that subscription. A subscription whose key cannot be read has no
 * room left that quotapus may read: that is a fact about the subscription and not a failure
 * of the server, so the route answers "unknown" with the reason.
 */
export function readSubscriptionKey(
  reader: SecretReader,
  config: QuotapusConfig,
  name: string,
): string | undefined {
  const reference = config.subscriptionKeys[name]
  if (!reference) return undefined
  try {
    return reader.read(reference)
  } catch {
    return undefined
  }
}
