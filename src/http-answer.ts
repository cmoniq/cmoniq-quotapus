/**
 * The answer of the server of quotapus.
 *
 * Every route answers with a body of JSON: the answer of a call, the answer of the health
 * and the answer of the room left. The helper lives in a file of its own, so that the routes
 * and the call of a tool share one way of answering.
 */

import type { ServerResponse } from "node:http"

/** Answer with a body of JSON. */
export function answerJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  })
  response.end(text)
}
