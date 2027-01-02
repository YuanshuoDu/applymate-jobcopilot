import { describe, expect, it } from "vitest"
import { parseTaskGraphSupersessionRelation, TASK_GRAPH_SUPERSESSION_SCHEMA_VERSION,
  taskGraphSupersessionEnvelopeMatches, taskGraphSupersessionProposalMatches } from "./task-graph-pg-supersession-evidence.js"

const relation = {
  schemaVersion: TASK_GRAPH_SUPERSESSION_SCHEMA_VERSION,
  operationKey: `agent.plan.reconciliation:sha256:${"a".repeat(64)}`,
  observedRevision: 5,
  cancellationRevision: 6,
  resultingRevision: 7,
  source: { nodeKey: "old", taskId: "old-task" },
  replacement: { nodeKey: "new", taskId: "new-task" },
  cancellationEvent: { id: "cancel-event", sequence: "20" },
  planEvent: { id: "plan-event", sequence: "21", idempotencyKey: `task-graph-${"b".repeat(64)}:supersession:5` },
  replacementFingerprint: "c".repeat(64),
  agentPlanCall: { callId: "plan-call", stepId: "root-step", expectedRevision: 5, replaceUnstarted: { nodeKey: "old" } },
}

describe("TaskGraph supersession evidence", () => {
  it("parses the exact two-event revision chain and rejects extra or reordered evidence", () => {
    expect(parseTaskGraphSupersessionRelation(relation)).toMatchObject({
      schemaVersion: TASK_GRAPH_SUPERSESSION_SCHEMA_VERSION, observedRevision: 5, cancellationRevision: 6, resultingRevision: 7,
      source: relation.source, replacement: relation.replacement,
    })
    expect(parseTaskGraphSupersessionRelation({ ...relation, privateExtra: "ignored fields must not pass" })).toBeNull()
    expect(parseTaskGraphSupersessionRelation({ ...relation, planEvent: { ...relation.planEvent, sequence: "19" } })).toBeNull()
  })

  it("keeps immutable node envelopes and permits only validated dependency rewiring", () => {
    const source = { key: "old", taskId: "old-task", goal: "Old goal", successCriteria: ["finish"], templateId: "scout",
      dependsOn: ["base"], depth: 2, verification: { role: "scout" }, repairOf: { nodeKey: "prior", taskId: "prior-task" } }
    const replacement = { ...source, key: "new", taskId: "new-task", goal: "New goal" }
    expect(taskGraphSupersessionEnvelopeMatches(source, replacement)).toBe(true)
    const rewired = { ...replacement, dependsOn: ["new-base"] }
    expect(taskGraphSupersessionEnvelopeMatches(source, rewired)).toBe(false)
    expect(taskGraphSupersessionEnvelopeMatches(source, rewired, true, [{ key: "new-base", depth: 1 }])).toBe(true)
    expect(taskGraphSupersessionEnvelopeMatches(source, { ...rewired, depth: 3 }, true, [{ key: "new-base", depth: 1 }])).toBe(false)
    expect(taskGraphSupersessionProposalMatches(source, replacement, "root-1")).toBe(true)
    expect(taskGraphSupersessionProposalMatches(source, { ...replacement, templateId: "analyst" }, "root-1")).toBe(false)
  })
})
