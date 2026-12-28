/** The connection of a call to the provider while the model is silent (SRQ-QTP-003). */
import assert from "node:assert/strict"
import { createServer, type ServerHttp2Stream } from "node:http2"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { fetch as undiciFetch } from "undici"
import { openProviderConnection } from "../src/upstream.js"

/** Waits until `isReached` holds, and fails after three seconds, so that the test cannot hang. */
async function waitUntil(isReached: () => boolean, what: string): Promise<void> {
  for (let left = 600; left > 0; left -= 1) {
    if (isReached()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`${what} did not happen within three seconds`)
}

test("a silent connection to the provider shows every 20 seconds that it is still in use", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  let pings = 0
  let stream: ServerHttp2Stream | undefined
  const provider = createServer()
  provider.on("session", (session) => session.on("ping", () => (pings += 1)))
  provider.on("stream", (opened) => (stream = opened))
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", () => resolve()))
  // HTTP/2 without TLS: a test has no certificate that undici trusts, and its types lack this option.
  const plainHttp2: object = { useH2c: true }
  const connection = openProviderConnection(plainHttp2)
  try {
    const address = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1/chat/completions`
    const answer = undiciFetch(address, { method: "POST", body: "{}", dispatcher: connection })
    await waitUntil(() => stream !== undefined, "the call to the provider")

    t.mock.timers.tick(19_999)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(pings, 0)
    t.mock.timers.tick(1)
    await waitUntil(() => pings === 1, "the sign of life")
    stream?.respond({ ":status": 200 })
    stream?.end("a late answer")
    assert.equal(await (await answer).text(), "a late answer")
  } finally {
    await connection.destroy()
    provider.close()
  }
})
