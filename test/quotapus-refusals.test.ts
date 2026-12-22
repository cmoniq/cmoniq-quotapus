/**
 * The tests of the refusals of the calls.
 *
 * Every test reads a text: the refusals are texts, and no test calls a provider.
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { providerFailureRefusal } from "../src/call-refusals.js"
import type { UpstreamErrorKind } from "../src/upstream.js"

/** A failure of the provider that quotapus does not know: a value that does not parse. */
const UNKNOWN_FAILURE: string = "not_a_failure"

describe("the refusals of the calls", () => {
  it("names the way out of a failure of the provider that quotapus knows", () => {
    const refusal = providerFailureRefusal("limit_reached", "the limit of the subscription is reached")

    assert.match(refusal, /^ERROR: the call was not answered\./)
    assert.match(refusal, /The cause: the limit of the subscription is reached/)
    assert.match(refusal, /The failure of the provider: limit_reached/)
    assert.match(refusal, /1\. Wait for the reset of the window/)
  })

  it("refuses a failure of the provider that quotapus does not know", () => {
    // The type of the failure is gone when the program runs, so the refusal has to name the
    // failure that was given and the failures that quotapus knows.
    const refusal = providerFailureRefusal(UNKNOWN_FAILURE as UpstreamErrorKind, "the provider says no")

    assert.match(refusal, /^ERROR: the call was not answered\./)
    assert.match(refusal, /The failure of the provider: not_a_failure/)
    assert.match(refusal, /The failure is not one that quotapus knows\./)
    assert.match(
      refusal,
      /The failures that quotapus knows: limit_reached, upstream_unreachable, upstream_refused, bad_upstream_answer/,
    )
    assert.equal(refusal.includes("Ask again in a moment."), false)
  })
})
