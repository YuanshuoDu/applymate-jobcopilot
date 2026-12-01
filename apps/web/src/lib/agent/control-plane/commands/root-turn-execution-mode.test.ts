import { describe, expect, it } from "vitest"
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT, VERIFIED_SHORTLIST_SELECTION_SCHEMA,
  type VerifiedShortlistSelectionBinding,
} from "@jobcopilot/agent-protocol"

import { rootTurnExecutionData } from "./root-turn-execution-mode"

const user = { source: "user", clientMessageId: "root-command" } as const
const rootInput = { goal: "Prepare a job", content: [{ type: "text" as const, text: "Prepare a job" }] }
const selectedJobPreparation = { jobId: "job_1" }
const verifiedShortlistSelection: VerifiedShortlistSelectionBinding = {
  schemaVersion: VERIFIED_SHORTLIST_SELECTION_SCHEMA,
  source: { sessionId: "session_1", sourceTurnId: "source_turn", rootTaskId: "root_1", graphItemId: "task-graph-root_1", graphRevision: 3 },
  selectedJobIds: ["job_1", "job_2"],
}

describe("rootTurnExecutionData", () => {
  it("retains the canonical mode of an existing typed Objective with single-job preparation", () => {
    const intent = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
    expect(rootTurnExecutionData(user, { ...rootInput, intent, selectedJobPreparation })).toEqual({
      executionMode: "canonical_task_graph",
      input: { ...rootInput, clientMessageId: user.clientMessageId, intent, selectedJobPreparation },
    })
  })

  it.each([
    { intent: { kind: "interactive_discovery_shortlist", version: 1 } as const },
    { verificationRequirements: null },
  ])("preserves other selected-job input shapes without granting the single-job mode", mixed => {
    const value = { ...rootInput, selectedJobPreparation, ...mixed }
    expect(rootTurnExecutionData(user, value)).toEqual({ input: { ...value, clientMessageId: user.clientMessageId } })
  })

  it("keeps the verified shortlist binding on the canonical batch", () => {
    const intent = SELECTED_JOB_BATCH_PREPARATION_INTENT
    expect(rootTurnExecutionData(user, { ...rootInput, intent, verifiedShortlistSelection })).toEqual({
      executionMode: "canonical_task_graph",
      input: { ...rootInput, clientMessageId: user.clientMessageId, intent, verifiedShortlistSelection },
    })
  })

  it.each([
    ["a missing shortlist binding", { intent: SELECTED_JOB_BATCH_PREPARATION_INTENT }],
    ["an unsolicited shortlist binding", { verifiedShortlistSelection }],
    ["a mixed single-job selection", { intent: SELECTED_JOB_BATCH_PREPARATION_INTENT, verifiedShortlistSelection, selectedJobPreparation }],
    ["a mixed Objective requirement", { intent: SELECTED_JOB_BATCH_PREPARATION_INTENT, verifiedShortlistSelection, verificationRequirements: null }],
  ] as const)("rejects a batch with %s", (_label, binding) => {
    expect(() => rootTurnExecutionData(user, { ...rootInput, ...binding })).toThrow("selected_job_batch_turn_binding_invalid")
  })

  it("rejects an unsupported batch intent version before using a verified binding", () => {
    const intent = { ...SELECTED_JOB_BATCH_PREPARATION_INTENT, version: 2 } as unknown as typeof SELECTED_JOB_BATCH_PREPARATION_INTENT
    expect(() => rootTurnExecutionData(user, { ...rootInput, intent, verifiedShortlistSelection }))
      .toThrow("selected_job_batch_turn_binding_invalid")
  })

  it("keeps the verified batch restricted to a user Turn", () => {
    expect(() => rootTurnExecutionData({ ...user, source: "automation" }, {
      ...rootInput, intent: SELECTED_JOB_BATCH_PREPARATION_INTENT, verifiedShortlistSelection,
    })).toThrow("selected_job_batch_turn_binding_invalid")
  })
})
