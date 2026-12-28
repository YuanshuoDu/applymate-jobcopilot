import { describe, expect, it } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { takeRepairRepetitionPrior } from "../subagents/task-graph-repair-restart.js"
import { readTaskGraphRepairRepetitionPrior } from "./task-graph-repair-repetition-items.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
function history(options: { cursor?: bigint; textItems?: boolean; priorWait?: boolean } = {}) {
  const stepId = "step-denial", callId = "call-plan", callItemId = "item-call", resultItemId = "item-result"
  const code = "task_graph_repair_retry_exhausted"
  const proposal = { expectedRevision: 3, nodes: [{ key: "repair", templateId: "analyst", goal: "Use a different research route",
    successCriteria: ["Find another verified result"], dependsOn: [], verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
      role: "analyst", criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] },
    repairOf: { graphRootTaskId: scope.rootTaskId, nodeKey: "target", taskId: "target-task", criterionIds: ["finding-count"] } }] }
  const output = { code, repairBlocks: [{ nodeIndex: 0, criterionIndexes: [0] }] }
  const cursor = options.cursor ?? 0n
  const steps: Record<string, unknown>[] = []
  if (options.priorWait) steps.push({ id: "step-prior-wait", taskId: scope.rootTaskId, ordinal: 0, attempt: 1,
    status: "waiting_for_tool", finishReason: "tool_calls", errorCode: null, inputThroughSequence: cursor, consumedInputIds: [] })
  const ordinal = options.priorWait ? 1 : 0
  steps.push({ id: stepId, taskId: scope.rootTaskId, ordinal, attempt: 1, status: "completed", finishReason: "tool_calls", errorCode: null,
    inputThroughSequence: cursor, consumedInputIds: [], inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 })
  const items: Record<string, unknown>[] = [
    { id: callItemId, stepId, taskId: scope.rootTaskId, type: "tool_call", status: "completed", revision: 1,
      content: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "failed", errorCode: code, input: proposal } },
    { id: resultItemId, stepId, taskId: scope.rootTaskId, type: "tool_result", status: "completed", revision: 1,
      content: { toolCallId: callId, output, errorCode: code } },
  ]
  const events: Record<string, unknown>[] = []
  let sequence = 1
  const append = (type: string, key: string, correlationId: string, itemId: string | null, payload: unknown,
    causationId: string | null, itemType?: string) => {
    const id = `event-${sequence}`
    events.push({ id, type, actor: "orchestrator", ...scope, taskId: scope.rootTaskId, sequence: String(sequence++), correlationId, causationId, itemId,
      idempotencyKey: `turn:${scope.turnId}:event:${key}`, payload, eventItemType: itemType ?? null,
      eventItemStepId: itemType ? stepId : null, eventItemTaskId: itemType ? scope.rootTaskId : null })
    return id
  }
  if (options.priorWait) append("step.completed", "step-completed:step-prior-wait", "step-prior-wait", null,
    { stepId: "step-prior-wait", status: "waiting_for_dependency", taskId: scope.rootTaskId }, "prior-result")
  const modelStarted = append("model.started", `model-started:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId }, null)
  const modelCompleted = append("model.completed", `model-completed:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, toolCallCount: 1 }, modelStarted)
  const modelUsage = append("model.usage", `model-usage:${stepId}`, stepId, null,
    { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId,
      usage: { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 } }, modelCompleted)
  let cause = modelUsage
  if (options.textItems) {
    for (const [kind, prefix, itemId] of [["reasoning_summary", "reasoning", "reasoning-item"], ["agent_message", "commentary", "commentary-item"]] as const) {
      const start = append("item.started", `item-started:${itemId}`, stepId, itemId, null, cause, kind)
      const delta = append("item.delta", `${prefix}-delta:${itemId}:1`, itemId, itemId, null, start, kind)
      cause = append("item.completed", `${prefix}-completed:${itemId}:2`, itemId, itemId, null, delta, kind)
    }
  }
  const callStartedItem = append("item.started", `item-started:${callItemId}`, stepId, callItemId, null, cause, "tool_call")
  const callStarted = append("tool_call.started", `tool-started:${callId}`, callId, callItemId, null, callStartedItem, "tool_call")
  const startDigest = "a".repeat(24), failDigest = "b".repeat(24)
  events.push({ id: `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:started:${startDigest}`, type: "tool_call.started", actor: "orchestrator",
    ...scope, taskId: scope.rootTaskId, sequence: String(sequence++), correlationId: callId, causationId: null, itemId: null,
    idempotencyKey: `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:started:${startDigest}`,
    payload: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "started", input: proposal },
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null })
  events.push({ id: `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:failed:${failDigest}`, type: "tool_call.failed", actor: "orchestrator",
    ...scope, taskId: scope.rootTaskId, sequence: String(sequence++), correlationId: callId, causationId: null, itemId: null,
    idempotencyKey: `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:failed:${failDigest}`,
    payload: { toolCallId: callId, toolName: "agent.plan", toolVersion: "1", status: "failed", failureKind: "safe_output", output, errorCode: code },
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null })
  const callCompletedItem = append("item.completed", `tool-call-completed:${callId}:${callItemId}:1`, callItemId, callItemId, null, callStarted, "tool_call")
  const callFailed = append("tool_call.failed", `tool-finished:${callId}`, callId, callItemId,
    { toolCallId: callId, toolName: "agent.plan", status: "failed", errorCode: code, taskId: scope.rootTaskId }, callCompletedItem, "tool_call")
  const resultStartedItem = append("item.started", `item-started:${resultItemId}`, stepId, resultItemId, null, callFailed, "tool_result")
  const resultCompletedItem = append("item.completed", `tool-result-completed:${callId}:${resultItemId}:1`, resultItemId, resultItemId, null, resultStartedItem, "tool_result")
  append("step.completed", `step-completed:${stepId}`, stepId, null,
    { stepId, status: "completed", toolCallCount: 1, taskId: scope.rootTaskId }, resultCompletedItem)
  return { scope, steps, items, events, proposal, cursor, ordinal }
}
function read(rows: ReturnType<typeof history>, nextOrdinal = rows.ordinal + 1) {
  return readTaskGraphRepairRepetitionPrior({ scope: rows.scope, steps: rows.steps, items: rows.items, events: rows.events,
    nextOrdinal, resumeInputThroughSequence: rows.cursor })
}

describe("readTaskGraphRepairRepetitionPrior", () => {
  it("seals the exact completed Root denial, including valid zero cursor and optional text item chains", () => {
    for (const options of [{ cursor: 0n }, { cursor: 9n, textItems: true }]) {
      const rows = history(options), prior = read(rows)
      expect(prior).toBeDefined()
      expect(takeRepairRepetitionPrior(prior)).toMatchObject({ stepId: "step-denial" })
    }
  })

  it("accepts a later Root ordinal after a uniquely closed prior wait Step", () => {
    const rows = history({ cursor: 9n, priorWait: true })
    expect(read(rows, 4)).toBeDefined()
    rows.events = rows.events.filter(event => event.type !== "step.completed" || event.correlationId !== "step-prior-wait")
    expect(read(rows, 4)).toBeUndefined()
  })

  it("rejects a resume ordinal that does not advance beyond the latest Root Step", () => {
    const rows = history()
    expect(read(rows, rows.ordinal)).toBeUndefined()
  })

  it.each([
    ["duplicate latest Root Step", (rows: ReturnType<typeof history>) => { rows.steps.push({ ...rows.steps.at(-1)!, id: "duplicate-latest-step" }) }],
    ["foreign Root step", (rows: ReturnType<typeof history>) => { rows.steps[0]!.taskId = "foreign-root" }],
    ["null Root identity", (rows: ReturnType<typeof history>) => { rows.steps[0]!.taskId = null }],
    ["malformed cursor", (rows: ReturnType<typeof history>) => { rows.steps[0]!.inputThroughSequence = -1n }],
    ["resume cursor mismatch", (rows: ReturnType<typeof history>) => { rows.cursor = 1n }],
    ["missing tool result", (rows: ReturnType<typeof history>) => { rows.items = rows.items.filter(item => item.type !== "tool_result") }],
    ["extra tool call", (rows: ReturnType<typeof history>) => { rows.items.push({ ...rows.items[0]!, id: "extra-call",
      content: { ...(rows.items[0]!.content as Record<string, unknown>), toolCallId: "extra-call" } }) }],
    ["replacement proposal", (rows: ReturnType<typeof history>) => { const call = rows.items[0]!.content as Record<string, unknown>
      call.input = { ...(call.input as Record<string, unknown>), rootSuccessCriteria: ["replace the objective"] } }],
    ["code-only denial", (rows: ReturnType<typeof history>) => { (rows.items[1]!.content as Record<string, unknown>).output = { code: "task_graph_repair_retry_exhausted" } }],
    ["criterion position drift", (rows: ReturnType<typeof history>) => { const result = rows.items[1]!.content as Record<string, unknown>
      const output = result.output as { repairBlocks: Array<{ criterionIndexes: number[] }> }; output.repairBlocks[0]!.criterionIndexes = [1] }],
    ["broken causal chain", (rows: ReturnType<typeof history>) => { rows.events.find(event => event.type === "tool_call.failed")!.causationId = "wrong-event" }],
    ["conflicting lifecycle terminal", (rows: ReturnType<typeof history>) => { rows.events.push({ id: "extra-lifecycle-terminal", type: "tool_call.completed",
      actor: "orchestrator", ...scope, taskId: scope.rootTaskId, sequence: "99", correlationId: "call-plan", causationId: null,
      itemId: null, idempotencyKey: "turn:root-1:tool-lifecycle:call-plan:completed:cccccccccccccccccccccccc", payload: {},
      eventItemType: null, eventItemStepId: null, eventItemTaskId: null }) }],
    ["duplicate writer terminal", (rows: ReturnType<typeof history>) => { rows.events.push({ ...rows.events.find(event => event.type === "tool_call.failed")!, id: "duplicate", sequence: "99" }) }],
    ["unclosed optional text item", (rows: ReturnType<typeof history>) => { rows.events.push({ id: "extra-text", sequence: "5", type: "item.delta", actor: "orchestrator", ...scope,
      taskId: scope.rootTaskId, itemId: "extra", correlationId: "extra", causationId: "missing", idempotencyKey: "bad",
      eventItemType: "agent_message", eventItemStepId: "step-denial", eventItemTaskId: scope.rootTaskId, payload: null }) }],
  ])("fails closed for %s", (_name, corrupt) => {
    const rows = history()
    corrupt(rows)
    expect(read(rows)).toBeUndefined()
  })
})
