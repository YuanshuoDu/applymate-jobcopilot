import { describe, expect, it } from "vitest"

import { turnJobId } from "./recovery-scanner-common.js"
import { parseTurnDispatchGeneration } from "./turn-dispatch-generation.js"

describe("Turn dispatch generation", () => {
  it.each([0, 1, 23])("parses the exact canonical generation %i", generation => {
    expect(parseTurnDispatchGeneration(turnJobId("turn:one", generation), "turn:one")).toBe(generation)
  })

  it.each([
    undefined,
    null,
    "",
    "agent-turn-dHVybjp0d28-0",
    "agent-turn-dHVybjpvbmU-00",
    "agent-turn-dHVybjpvbmU-+1",
    `agent-turn-dHVybjpvbmU-${Number.MAX_SAFE_INTEGER + 1}`,
    "agent-turn-dHVybjpvbmU-0-extra",
  ])("rejects malformed or out-of-scope Bull job ID %s", jobId => {
    expect(parseTurnDispatchGeneration(jobId, "turn:one")).toBeNull()
  })
})
