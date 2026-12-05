import { describe, expect, it } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { providerResultUnknownTurnInputKind } from "./provider-result-unknown-turn-input.js"

const scope = { source: "user", executionMode: "canonical_task_graph", rootTaskId: "root-1" }
const objective = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-1",
  intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
const discovery = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-2",
  intent: { kind: "interactive_discovery_shortlist", version: 1 } }

describe("provider-result-unknown Turn input eligibility", () => {
  it("preserves the ordinary Objective envelope and admits only the exact discovery start envelope", () => {
    expect(providerResultUnknownTurnInputKind(objective, scope.source, scope.executionMode, scope.rootTaskId)).toBe("ordinary_objective")
    expect(providerResultUnknownTurnInputKind({ ...objective, verificationRequirements: null }, scope.source, scope.executionMode, scope.rootTaskId)).toBe("ordinary_objective")
    expect(providerResultUnknownTurnInputKind(discovery, scope.source, scope.executionMode, scope.rootTaskId)).toBe("interactive_discovery")
  })

  it.each([
    ["extra discovery field", { ...discovery, selectedJobPreparation: { jobId: "job-1" } }],
    ["wrong content", { ...discovery, content: [{ type: "text", text: "other" }] }],
    ["multiple content parts", { ...discovery, content: [...discovery.content, ...discovery.content] }],
    ["malformed content part", { ...discovery, content: [{ type: "text", text: "Find roles", extra: true }] }],
    ["unknown discovery version", { ...discovery, intent: { kind: "interactive_discovery_shortlist", version: 2 } }],
    ["open intent", { ...discovery, intent: { kind: "interactive_discovery_shortlist", version: 1, source: "client" } }],
    ["ordinary extra field", { ...objective, unknown: true }],
  ])("rejects %s", (_label, input) => {
    expect(providerResultUnknownTurnInputKind(input, scope.source, scope.executionMode, scope.rootTaskId)).toBeNull()
  })

  it.each([
    ["foreign source", "automation", "canonical_task_graph", "root-1"],
    ["legacy mode", "user", "legacy_pipeline_adapter", "root-1"],
    ["missing Root", "user", "canonical_task_graph", ""],
  ])("rejects %s", (_label, source, mode, rootTaskId) => {
    expect(providerResultUnknownTurnInputKind(discovery, source, mode, rootTaskId)).toBeNull()
  })
})
