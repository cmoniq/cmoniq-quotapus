/**
 * The subscription keys, read through the resolver of the secrets.
 *
 * quotapus is the only program that holds a subscription key (PRQ-QTP-003). The key lives
 * outside this process: it is not logged, not printed and not part of an answer.
 *
 * The configuration names where every key lives with an explicit reference:
 * `env://NAME` reads the environment, `file://PATH` reads a private file (mode 600) and
 * `sops://PATH[#KEY]` decrypts a SOPS-encrypted file. The lockodile library resolves the reference and names
 * the reason when it cannot.
 */

import { createSecretResolver } from "@cmoniq/cmoniq-lockodile"

/** The error of a key that cannot be read. The message names the place, never the value. */
export class SecretError extends Error {}

/** The reader of the keys. */
export interface SecretReader {
  /** The value of the key, or an error that names the place where it was looked for. */
  read(reference: string): string
}

/**
 * Build the reader of the keys.
 *
 * The reader asks the resolver of lockodile for the value of a reference. A reference that
 * cannot be resolved becomes a `SecretError` that names the reference and the reason of the
 * resolver — never the value of a key.
 */
export function createSecretReader(): SecretReader {
  const resolver = createSecretResolver()
  return {
    read(reference: string): string {
      try {
        return resolver.resolve(reference)
      } catch (err) {
        throw new SecretError(`the key "${reference}" cannot be read: ${reasonOf(err)}`)
      }
    },
  }
}

/** The reason of a refusal of the resolver, without the stack. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
