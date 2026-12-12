import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import {
  EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS,
  parseRootTaskHistoryOrigin, rootTaskHistoryOrigin,
} from "./root-task-history-origin.js"

const intent = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
const discovery = { kind: "interactive_discovery_shortlist", version: 1 }
const mode = "canonical_task_graph"

describe("explicit Objective history origin", () => {
  it.each([{ intent }, { input: { intent } }])(
    "recognizes canonical native evidence with one intent", input => {
      expect(rootTaskHistoryOrigin("user", input, mode)).toBe('["user","objective_task_graph_execution",1]')
      expect(rootTaskHistoryOrigin("automation", input, mode)).toBeUndefined()
      expect(rootTaskHistoryOrigin("user", input, null)).toBeUndefined()
      expect(rootTaskHistoryOrigin("user", input, "legacy")).toBeUndefined()
      expect(rootTaskHistoryOrigin("user", { ...input, executionMode: mode })).toBeUndefined()
    },
  )

  it.each([
    { intent: { ...intent, extra: true } }, { intent: { ...intent, version: "1" } }, { intent: SELECTED_JOB_BATCH_PREPARATION_INTENT },
    { intent, input: { intent } }, { intent, input: { intent: null } }, { intent: null, input: { intent } },
    { intent, input: { intent: discovery } }, { intent: discovery, input: { intent } },
    { input: { intent, input: { intent: discovery } } }, { intent, input: null },
    { intent: JSON.stringify(intent) }, { input: JSON.stringify({ intent }) }, JSON.stringify({ intent }),
  ])("closes mixed, unsupported and non-JSON-object intent evidence", input => {
    expect(rootTaskHistoryOrigin("user", input, mode)).toBeUndefined()
  })

  it.each(EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS)("rejects an explicit Objective with %s at either level", key => {
    expect(rootTaskHistoryOrigin("user", { intent, [key]: null }, mode)).toBeUndefined()
    expect(rootTaskHistoryOrigin("user", { intent, input: { [key]: "other" } }, mode)).toBeUndefined()
  })

  it("does not execute intent accessors or accept hidden fields", () => {
    const get = vi.fn(() => intent)
    expect(rootTaskHistoryOrigin("user", Object.defineProperty({}, "intent", { get, enumerable: true }), mode)).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
    expect(rootTaskHistoryOrigin("user", { intent: Object.defineProperty({ ...intent }, "extra", { value: true }) }, mode)).toBeUndefined()
  })

  it("preserves absent/discovery origin identities and rejects noncanonical persisted explicit identities", () => {
    expect(rootTaskHistoryOrigin("user", {})).toBe('["user","none"]')
    expect(rootTaskHistoryOrigin("automation", { intent: discovery, input: { intent: discovery } })).toBe('["automation","interactive_discovery_shortlist",1]')
    expect(parseRootTaskHistoryOrigin(EXPLICIT_OBJECTIVE_HISTORY_ORIGIN)).toEqual({ source: "user", kind: intent.kind, version: 1 })
    expect(parseRootTaskHistoryOrigin('["automation","objective_task_graph_execution",1]')).toBeUndefined()
    expect(parseRootTaskHistoryOrigin('["user","objective_task_graph_execution",2]')).toBeUndefined()
    expect(parseRootTaskHistoryOrigin('["user", "objective_task_graph_execution", 1]')).toBeUndefined()
  })
})
