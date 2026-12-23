import { describe, expect, it } from "vitest"
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT,
} from "@jobcopilot/agent-protocol"
import { INTERACTIVE_DISCOVERY_INTENT, parseCanonicalTurnIntent } from "./canonical-turn-intent.js"

describe("canonical persisted Turn intent", () => {
  it("returns no intent for a legacy envelope and canonicalizes supported flat intents", () => {
    expect(parseCanonicalTurnIntent({ goal: "Legacy" })).toBeUndefined()
    expect(parseCanonicalTurnIntent({ intent: { ...INTERACTIVE_DISCOVERY_INTENT } })).toEqual(INTERACTIVE_DISCOVERY_INTENT)
    expect(parseCanonicalTurnIntent({ intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } })).toEqual(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
    expect(parseCanonicalTurnIntent({ intent: { ...SELECTED_JOB_BATCH_PREPARATION_INTENT } })).toEqual(SELECTED_JOB_BATCH_PREPARATION_INTENT)
  })

  it("reads the nested persisted input and preserves the exact reviewed selector", () => {
    const reviewed = { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: "source-turn", jobId: "job-1" }
    expect(parseCanonicalTurnIntent({ input: { goal: "Review", intent: reviewed } })).toEqual(reviewed)
  })

  it("rejects malformed, unsupported and shadowed reviewed intents", () => {
    expect(() => parseCanonicalTurnIntent({ intent: { kind: "unknown", version: 1 } })).toThrow("turn_intent_invalid")
    expect(() => parseCanonicalTurnIntent({ intent: { ...INTERACTIVE_DISCOVERY_INTENT, version: 2 } })).toThrow("turn_intent_invalid")
    expect(() => parseCanonicalTurnIntent({
      intent: { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId: "outer", jobId: "job-1" },
      input: { goal: "Review", intent: SELECTED_JOB_BATCH_PREPARATION_INTENT },
    })).toThrow("turn_intent_invalid")
  })
})
