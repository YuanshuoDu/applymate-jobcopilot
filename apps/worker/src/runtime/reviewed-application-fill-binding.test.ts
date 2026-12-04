import { describe, expect, it } from "vitest"
import { reviewedApplicationFillSelector } from "./reviewed-application-fill-binding.js"

const schemaVersion = "agent-harness.v2.selected-job-reviewed-fill-source.v1"
const marker = { schemaVersion, sourceTurnId: "source-turn" }

describe("reviewedApplicationFillSelector", () => {
  it("preserves a normal fill Turn that has no reviewed material marker", () => {
    expect(reviewedApplicationFillSelector({ jobId: "job", action: "apply" })).toEqual({ kind: "absent" })
    expect(reviewedApplicationFillSelector("{}")).toEqual({ kind: "absent" })
    expect(reviewedApplicationFillSelector(null)).toEqual({ kind: "absent" })
  })

  it("accepts the exact prior Turn marker in the database envelope", () => {
    const turnInput = { reviewedApplicationMaterialSource: marker, jobId: "job" }
    const selected = { kind: "selected", sourceTurnId: "source-turn" }
    expect(reviewedApplicationFillSelector(turnInput)).toEqual(selected)
    expect(reviewedApplicationFillSelector(JSON.stringify(turnInput))).toEqual(selected)
    expect(reviewedApplicationFillSelector({ reviewedApplicationMaterialSource: { ...marker, sourceTurnId: "a".repeat(256) } }))
      .toEqual({ kind: "selected", sourceTurnId: "a".repeat(256) })
  })

  it.each([
    null,
    undefined,
    [],
    {},
    { ...marker, schemaVersion: "other" },
    { ...marker, sourceTurnId: " " },
    { ...marker, sourceTurnId: " source-turn " },
    { ...marker, sourceTurnId: "x".repeat(257) },
    { ...marker, reviewedContent: "caller data" },
  ].map(value => ({ value })))("rejects a malformed explicit selector %# instead of falling back", ({ value }) => {
    expect(reviewedApplicationFillSelector({ reviewedApplicationMaterialSource: value })).toEqual({ kind: "invalid" })
  })

  it("rejects malformed or non-record Turn input", () => {
    for (const value of [[], "[", "null", false]) {
      expect(reviewedApplicationFillSelector(value)).toEqual({ kind: "invalid" })
    }
  })
})
