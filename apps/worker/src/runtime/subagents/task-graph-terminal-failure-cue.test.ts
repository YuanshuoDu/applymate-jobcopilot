import { describe, expect, it } from "vitest"
import {
  bindTaskGraphTerminalFailureCueProjection,
  createTaskGraphTerminalFailureCue,
  isBoundTaskGraphTerminalFailureCueProjection,
  parseTaskGraphTerminalFailureCue,
  TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA,
} from "./task-graph-terminal-failure-cue.js"

const binding = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", nodeKey: "scout", taskId: "child-1", attemptCount: 2 }

function input(overrides: Record<string, unknown> = {}) {
  return { ...binding, status: "failed", retry: false, failureReason: "selected_job_context_unavailable",
    hasNative: false, hasRepair: false, turnEligibility: "ordinary", templateId: "scout", role: "scout", taskType: "job_discovery", ...overrides }
}

describe("TaskGraph terminal setup-failure cue", () => {
  it.each([
    "child_turn_missing", "subagent_role_unknown", "selected_job_context_unavailable",
    "writer_dependency_unavailable", "selected_job_sources_unavailable", "selected_job_output_contract_unavailable",
  ])("maps only the exact Worker setup reason %s to a closed category", failureReason => {
    expect(createTaskGraphTerminalFailureCue(input({ failureReason }))).toEqual({
      schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, ...binding, category: "execution_setup_unavailable",
    })
  })

  it.each([
    { failureReason: "selected_job_context_unavailable_extra" }, { failureReason: "raw provider error" },
    { status: "queued" }, { retry: true }, { hasNative: true }, { hasRepair: true },
    { turnEligibility: "scheduled" }, { turnEligibility: "unknown" },
    { role: "analyst" }, { taskType: "research" }, { templateId: "writer" }, { attemptCount: 0 },
    { userId: " " },
  ])("does not create setup cues for ineligible input %o", overrides => {
    expect(createTaskGraphTerminalFailureCue(input(overrides))).toBeUndefined()
  })

  it("parses an exact durable marker against owner, root, child, and current attempt", () => {
    const stored = createTaskGraphTerminalFailureCue(input())!
    expect(parseTaskGraphTerminalFailureCue(stored, binding)).toEqual(stored)
    for (const mismatch of [
      { userId: "other-user" }, { sessionId: "other-session" }, { turnId: "other-turn" },
      { rootTaskId: "other-root" }, { nodeKey: "other-node" }, { taskId: "other-child" }, { attemptCount: 3 },
    ]) expect(parseTaskGraphTerminalFailureCue(stored, { ...binding, ...mismatch })).toBeUndefined()
  })

  it.each([
    null, [], { schemaVersion: "unknown", ...binding, category: "execution_setup_unavailable" },
    { schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, ...binding, category: "raw error" },
    { schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, ...binding, category: "execution_setup_unavailable", extra: true },
    { schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, ...binding, attemptCount: 1.5, category: "execution_setup_unavailable" },
  ])("rejects malformed or unknown persisted markers: %o", marker => {
    expect(parseTaskGraphTerminalFailureCue(marker, binding)).toBeUndefined()
  })

  it("rejects accessor-backed markers without invoking their getter", () => {
    const marker = createTaskGraphTerminalFailureCue(input())!
    let getterCalls = 0
    Object.defineProperty(marker, "category", { enumerable: true, get: () => { getterCalls += 1; return "execution_setup_unavailable" } })
    expect(parseTaskGraphTerminalFailureCue(marker, binding)).toBeUndefined()
    expect(getterCalls).toBe(0)
  })

  it("binds a parsed marker only to the same current-node object and exact safe fields", () => {
    const cue = parseTaskGraphTerminalFailureCue(createTaskGraphTerminalFailureCue(input()), binding)!
    const node: { taskId: string; status: string; executionFailureCategory: string } = {
      taskId: binding.taskId, status: "failed", executionFailureCategory: cue.category,
    }
    bindTaskGraphTerminalFailureCueProjection(node, cue)
    const expected = { taskId: binding.taskId, status: "failed", category: cue.category }
    expect(isBoundTaskGraphTerminalFailureCueProjection(node, expected)).toBe(true)
    expect(isBoundTaskGraphTerminalFailureCueProjection({ ...node }, expected)).toBe(false)
    expect(isBoundTaskGraphTerminalFailureCueProjection(node, { ...expected, taskId: "other-child" })).toBe(false)
    expect(isBoundTaskGraphTerminalFailureCueProjection(node, { ...expected, status: "completed" })).toBe(false)
    node.executionFailureCategory = "resume_state_unavailable"
    expect(isBoundTaskGraphTerminalFailureCueProjection(node, { ...expected, category: node.executionFailureCategory })).toBe(false)
  })
})
