import { describe, expect, it } from "vitest"

import { PRIVATE_MODEL_TEXT_PLACEHOLDER, redactPrivateModelText } from "./child-private-model-text.js"

const artifactRef = {
  artifactId: "cover-letter:abc123",
  version: 2,
  contentHash: `sha256:${"a".repeat(64)}`,
  sourceDigest: `sha256:${"b".repeat(64)}`,
}

describe("private model text projection", () => {
  it("preserves only safe review metadata inside private content", () => {
    expect(redactPrivateModelText({
      artifactRef,
      status: "passed",
      reviewStatus: "needs_revision",
      reviewHash: `sha256:${"c".repeat(64)}`,
      summary: "private reviewer prose",
      nested: [{ text: "private draft text", enabled: true }],
    }, "content")).toEqual({
      artifactRef,
      status: "passed",
      reviewStatus: "needs_revision",
      reviewHash: `sha256:${"c".repeat(64)}`,
      summary: PRIVATE_MODEL_TEXT_PLACEHOLDER,
      nested: [{ text: PRIVATE_MODEL_TEXT_PLACEHOLDER, enabled: true }],
    })
  })

  it("rejects malformed artifact references instead of retaining supplied values", () => {
    const invalidReference = { ...artifactRef, artifactId: "invalid id", secret: "must not survive" }
    expect(redactPrivateModelText({ artifactRef: invalidReference, body: "private" }, "content")).toEqual({
      artifactRef: null,
      body: PRIVATE_MODEL_TEXT_PLACEHOLDER,
    })
    expect(JSON.stringify(redactPrivateModelText({ artifactRef: invalidReference }, "content"))).not.toContain("must not survive")
  })

  it("keeps the existing recursion bound and finite-number behavior", () => {
    let nested: unknown = "deep private text"
    for (let index = 0; index < 34; index += 1) nested = { child: nested }
    expect(JSON.stringify(redactPrivateModelText(nested))).not.toContain("deep private text")
    expect(redactPrivateModelText({ count: Number.NaN })).toEqual({ count: null })
  })
})
