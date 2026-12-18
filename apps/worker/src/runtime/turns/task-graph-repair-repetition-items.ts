import { Value } from "@sinclair/typebox/value"
import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import { taskGraphVerificationRole, validateTaskGraphVerificationContract } from "../planning/task-graph-verification.js"
import { parseTaskGraphSourceCheckpoint } from "../subagents/task-graph-pg-source-provenance.js"
import { projectTaskGraphRepairDependentIndexes } from "../subagents/task-graph-repair-dependents.js"
import { canonicalTaskGraphRepairRetryValue, type RepairRepetitionBlock } from "../subagents/task-graph-repair-repetition.js"
import { sealRepairRepetitionPrior, type RepairRepetitionPrior } from "../subagents/task-graph-repair-restart.js"
import { restoreToolCallState } from "./persisted-tool-call-state.js"
import { readRepairRepetitionTextItemEvents, uniqueRepairRepetitionEvent, validRepairRepetitionEventSet } from "./task-graph-repair-repetition-resume.js"
import { TaskGraphProposalInputSchema, normalizeTaskGraphPlanningNodes, type TaskGraphModelNodeProposal } from "../tools/task-graph-planning-input.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Step = Readonly<{ id: string; ordinal: number; inputThroughSequence: bigint; attempt: 1 }>
type Prepared = Readonly<{ step: Step; proposal: TaskGraphProposal; blocks: readonly RepairRepetitionBlock[] }>
const MAX_ROWS = 4096

function record(value: unknown): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : undefined }
  catch { return undefined }
}
function ownData(value: Row, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined
}
function dense(value: unknown): readonly unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_ROWS
      || Reflect.ownKeys(value).length !== value.length + 1) return undefined
    const result: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor?.enumerable || !("value" in descriptor)) return undefined
      result.push(descriptor.value)
    }
    return result
  } catch { return undefined }
}
function integer(value: unknown, minimum = 0): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum }
function text(value: unknown, maximum = 256): value is string { return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value }
function sequence(value: unknown): bigint | undefined {
  if (typeof value === "bigint" && value >= 0n && value <= (1n << 63n) - 1n) return value
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    try { const parsed = BigInt(value); return parsed <= (1n << 63n) - 1n ? parsed : undefined } catch { return undefined }
  }
  return undefined
}
function exactKeys(value: Row, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key))
}

function closedPriorWait(row: Row, events: readonly Row[], scope: Scope): boolean {
  const stepId = ownData(row, "id"), event = uniqueRepairRepetitionEvent(events, scope, "step.completed", String(stepId), null)
  const payload = record(event && ownData(event, "payload"))
  return text(stepId) && !!event && ownData(event, "idempotencyKey") === `turn:${scope.turnId}:event:step-completed:${stepId}`
    && !!payload && (exactKeys(payload, ["stepId", "status", "taskId"]) || exactKeys(payload, ["stepId", "status", "toolCallCount", "taskId"]))
    && ownData(payload, "stepId") === stepId && ownData(payload, "status") === "waiting_for_dependency"
    && ownData(payload, "taskId") === scope.rootTaskId
    && (!Object.hasOwn(payload, "toolCallCount") || integer(ownData(payload, "toolCallCount")))
}

function sourceStep(steps: readonly unknown[], events: readonly Row[], scope: Scope, nextOrdinal: unknown, resumeCursor: unknown): Step | undefined {
  if (!steps.length || steps.length > MAX_ROWS) return undefined
  const candidates = steps.map(record)
  if (candidates.some(row => !row)) return undefined
  const ids = new Set<string>(), ordinals = new Set<number>()
  for (const row of candidates as Row[]) {
    const id = ownData(row, "id"), ordinal = ownData(row, "ordinal"), checkpoint = parseTaskGraphSourceCheckpoint(
      ownData(row, "inputThroughSequence"), ownData(row, "consumedInputIds"),
    )
    const status = ownData(row, "status")
    if (!text(id) || !integer(ordinal) || ownData(row, "taskId") !== scope.rootTaskId || ownData(row, "attempt") !== 1
      || !["streaming", "completed", "failed", "interrupted"].includes(String(status))
        && !(status === "waiting_for_tool" && closedPriorWait(row, events, scope))
      || !checkpoint || ids.has(id) || ordinals.has(ordinal)) return undefined
    ids.add(id); ordinals.add(ordinal)
  }
  const latestOrdinal = Math.max(...ordinals)
  const latest = candidates.filter(row => ownData(row!, "ordinal") === latestOrdinal)
  if (latest.length !== 1) return undefined
  const row = latest[0]!, id = ownData(row, "id"), attempt = ownData(row, "attempt"), cursor = sequence(ownData(row, "inputThroughSequence"))
  const inputs = parseTaskGraphSourceCheckpoint(ownData(row, "inputThroughSequence"), ownData(row, "consumedInputIds"))
  if (!text(id) || !integer(latestOrdinal) || attempt !== 1 || cursor === undefined || !inputs || inputs.inputThroughSequence !== cursor
    || ownData(row, "taskId") !== scope.rootTaskId || ownData(row, "status") !== "completed"
    || ownData(row, "finishReason") !== "tool_calls" || ownData(row, "errorCode") !== null
    || !integer(nextOrdinal, 1) || nextOrdinal <= latestOrdinal || resumeCursor !== cursor) return undefined
  return { id, ordinal: latestOrdinal, inputThroughSequence: cursor, attempt: 1 }
}

function normalizedProposal(value: unknown, rootTaskId: string): TaskGraphProposal | undefined {
  if (!canonicalTaskGraphRepairRetryValue(value) || !Value.Check(TaskGraphProposalInputSchema, value)) return undefined
  const input = record(value), nodes = dense(input && ownData(input, "nodes"))
  if (!input || !exactKeys(input, ["expectedRevision", "nodes"]) || !integer(ownData(input, "expectedRevision"))
    || !nodes || nodes.length !== 1) return undefined
  const originalNode = record(nodes[0]), repair = originalNode && record(ownData(originalNode, "repairOf"))
  const verification = originalNode && ownData(originalNode, "verification")
  const templateId = originalNode && ownData(originalNode, "templateId")
  if (!originalNode || !repair || !text(templateId, TASK_GRAPH_LIMITS.maxTemplateIdLength)
    || !taskGraphVerificationRole(templateId) || !verification
    || !validateTaskGraphVerificationContract(verification, templateId).ok) return undefined
  const normalized = normalizeTaskGraphPlanningNodes(nodes as readonly TaskGraphModelNodeProposal[], rootTaskId)
  if (!normalized.ok || normalized.nodes.length !== 1 || !normalized.nodes[0]?.repairOf) return undefined
  return { expectedRevision: ownData(input, "expectedRevision") as number, nodes: normalized.nodes }
}

function blocksFromOutput(outputValue: unknown, proposal: TaskGraphProposal): readonly RepairRepetitionBlock[] | undefined {
  if (!canonicalTaskGraphRepairRetryValue(outputValue)) return undefined
  const output = record(outputValue), blockRows = dense(output && ownData(output, "repairBlocks")), relation = proposal.nodes[0]?.repairOf
  if (!output || !relation || !exactKeys(output, ["code", "repairBlocks", ...(Object.hasOwn(output, "deferredNodeIndexes") ? ["deferredNodeIndexes"] : []), ...(Object.hasOwn(output, "nextAction") ? ["nextAction"] : [])])
    || ownData(output, "code") !== "task_graph_repair_retry_exhausted" || !blockRows || blockRows.length !== 1) return undefined
  const block = record(blockRows[0]), positions = dense(block && ownData(block, "criterionIndexes"))
  if (!block || !exactKeys(block, ["nodeIndex", "criterionIndexes"]) || ownData(block, "nodeIndex") !== 0 || !positions
    || positions.length < 1 || positions.length > relation.criterionIds.length
    || positions.some((position, index) => !integer(position) || position >= relation.criterionIds.length
      || (index > 0 && (position as number) <= (positions[index - 1] as number)))) return undefined
  if (Object.hasOwn(output, "nextAction") && ownData(output, "nextAction") !== "change_strategy") return undefined
  const blocks: readonly RepairRepetitionBlock[] = [{ nodeIndex: 0, criterionIndexes: positions as readonly number[] }]
  const deferred = projectTaskGraphRepairDependentIndexes(proposal, blocks)
  if (!deferred) return undefined
  const persistedDeferred = ownData(output, "deferredNodeIndexes")
  if (deferred.length === 0 ? Object.hasOwn(output, "deferredNodeIndexes")
    : canonicalTaskGraphRepairRetryValue(persistedDeferred) !== canonicalTaskGraphRepairRetryValue(deferred)) return undefined
  return blocks
}

function eventSequence(event: Row): bigint | undefined { const value = sequence(ownData(event, "sequence")); return value && value > 0n ? value : undefined }
function joinedItem(event: Row | undefined, type: string, stepId: string, scope: Scope): boolean {
  return !!event && ownData(event, "eventItemType") === type && ownData(event, "eventItemStepId") === stepId && ownData(event, "eventItemTaskId") === scope.rootTaskId
}
function lifecycleEvent(events: readonly Row[], scope: Scope, callId: string, phase: "started" | "failed"): Row | undefined {
  const event = uniqueRepairRepetitionEvent(events, scope, `tool_call.${phase}`, callId, null)
  if (!event || ownData(event, "causationId") !== null || ownData(event, "eventItemType") != null
    || ownData(event, "eventItemStepId") != null || ownData(event, "eventItemTaskId") != null) return undefined
  const prefix = `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:${phase}:`
  const keyPrefix = `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:${phase}:`
  const id = ownData(event, "id"), key = ownData(event, "idempotencyKey")
  if (typeof id !== "string" || !id.startsWith(prefix) || typeof key !== "string") return undefined
  const digest = id.slice(prefix.length)
  return /^[a-f0-9]{24}$/.test(digest) && id === prefix + digest && key === keyPrefix + digest ? event : undefined
}

function hasCanonicalEvents(events: readonly Row[], scope: Scope, stepId: string, callId: string, callItem: Row, resultItem: Row, errorCode: string, output: unknown): boolean {
  const id = (event: Row | undefined) => event && ownData(event, "id")
  const one = (type: string, correlation: string, itemId: string | null, key: string) => {
    const event = uniqueRepairRepetitionEvent(events, scope, type, correlation, itemId)
    return event && ownData(event, "idempotencyKey") === `turn:${scope.turnId}:event:${key}` ? event : undefined
  }
  const modelStarted = one("model.started", stepId, null, `model-started:${stepId}`)
  const modelCompleted = one("model.completed", stepId, null, `model-completed:${stepId}`)
  const modelUsage = one("model.usage", stepId, null, `model-usage:${stepId}`)
  const callIdItem = ownData(callItem, "id") as string, resultIdItem = ownData(resultItem, "id") as string
  const callStartedItem = one("item.started", stepId, callIdItem, `item-started:${callIdItem}`)
  const callStarted = one("tool_call.started", callId, callIdItem, `tool-started:${callId}`)
  const callCompletedItem = uniqueRepairRepetitionEvent(events, scope, "item.completed", callIdItem, callIdItem)
  if (callCompletedItem && (ownData(callCompletedItem, "eventItemType") !== "tool_call" || ownData(callCompletedItem, "eventItemStepId") !== stepId
    || ownData(callCompletedItem, "eventItemTaskId") !== scope.rootTaskId
    || ownData(callCompletedItem, "idempotencyKey") !== `turn:${scope.turnId}:event:tool-call-completed:${callId}:${callIdItem}:${ownData(callItem, "revision")}`)) return false
  const writerTerminals = events.filter(event => ["tool_call.completed", "tool_call.failed"].includes(String(ownData(event, "type")))
    && ownData(event, "correlationId") === callId && ownData(event, "itemId") === callIdItem)
  const callFailed = writerTerminals.length === 1 && ownData(writerTerminals[0]!, "type") === "tool_call.failed"
    && one("tool_call.failed", callId, callIdItem, `tool-finished:${callId}`) ? writerTerminals[0] : undefined
  const resultStartedItem = one("item.started", stepId, resultIdItem, `item-started:${resultIdItem}`)
  const resultCompletedItem = uniqueRepairRepetitionEvent(events, scope, "item.completed", resultIdItem, resultIdItem)
  if (resultCompletedItem && (ownData(resultCompletedItem, "eventItemType") !== "tool_result" || ownData(resultCompletedItem, "eventItemStepId") !== stepId
    || ownData(resultCompletedItem, "eventItemTaskId") !== scope.rootTaskId
    || ownData(resultCompletedItem, "idempotencyKey") !== `turn:${scope.turnId}:event:tool-result-completed:${callId}:${resultIdItem}:${ownData(resultItem, "revision")}`)) return false
  const stepCompleted = one("step.completed", stepId, null, `step-completed:${stepId}`)
  const lifecycleStarted = lifecycleEvent(events, scope, callId, "started")
  const lifecycleFailed = lifecycleEvent(events, scope, callId, "failed")
  const callEvents = events.filter(event => ["tool_call.started", "tool_call.completed", "tool_call.failed"].includes(String(ownData(event, "type")))
    && ownData(event, "correlationId") === callId)
  const failedPayload = record(lifecycleFailed && ownData(lifecycleFailed, "payload"))
  const writerFailure = record(callFailed && ownData(callFailed, "payload"))
  const lifecycleOutput = failedPayload && ownData(failedPayload, "output")
  const resultOutput = record(ownData(resultItem, "content")) && ownData(record(ownData(resultItem, "content"))!, "output")
  const preToolItems = readRepairRepetitionTextItemEvents(events, scope, stepId, new Set([callIdItem, resultIdItem]))
  if (!modelStarted || !modelCompleted || !modelUsage || !callStartedItem || !callStarted || !callCompletedItem || !callFailed
    || !resultStartedItem || !resultCompletedItem || !stepCompleted || !lifecycleStarted || !lifecycleFailed
    || callEvents.length !== 4 || !preToolItems
    || !joinedItem(callStartedItem, "tool_call", stepId, scope) || !joinedItem(callStarted, "tool_call", stepId, scope)
    || !joinedItem(callFailed, "tool_call", stepId, scope) || !joinedItem(resultStartedItem, "tool_result", stepId, scope)
    || !failedPayload || !writerFailure || !resultOutput || !exactKeys(failedPayload, ["toolCallId", "toolName", "toolVersion", "status", "failureKind", "output", "errorCode"])
    || ownData(failedPayload, "toolCallId") !== callId || ownData(failedPayload, "toolName") !== "agent.plan"
    || ownData(failedPayload, "toolVersion") !== "1" || ownData(failedPayload, "status") !== "failed"
    || ownData(failedPayload, "failureKind") !== "safe_output" || ownData(failedPayload, "errorCode") !== errorCode
    || !exactKeys(writerFailure, ["toolCallId", "toolName", "status", "errorCode", "taskId"])
    || ownData(writerFailure, "toolCallId") !== callId || ownData(writerFailure, "toolName") !== "agent.plan"
    || ownData(writerFailure, "status") !== "failed" || ownData(writerFailure, "errorCode") !== errorCode || ownData(writerFailure, "taskId") !== scope.rootTaskId
    || canonicalTaskGraphRepairRetryValue(lifecycleOutput) !== canonicalTaskGraphRepairRetryValue(output)
    || ownData(failedPayload, "output") === null || canonicalTaskGraphRepairRetryValue(ownData(resultItem, "content")) === undefined) return false
  const stepPayload = record(ownData(stepCompleted, "payload")), modelPayload = record(ownData(modelCompleted, "payload"))
  const startedPayload = record(ownData(modelStarted, "payload")), usagePayload = record(ownData(modelUsage, "payload"))
  if (!stepPayload || !exactKeys(stepPayload, ["stepId", "status", "toolCallCount", "taskId"])
    || ownData(stepPayload, "stepId") !== stepId || ownData(stepPayload, "status") !== "completed"
    || ownData(stepPayload, "toolCallCount") !== 1 || ownData(stepPayload, "taskId") !== scope.rootTaskId
    || !modelPayload || ownData(modelPayload, "toolCallCount") !== 1 || ownData(modelPayload, "taskId") !== scope.rootTaskId
    || !startedPayload || ownData(startedPayload, "taskId") !== scope.rootTaskId
    || !usagePayload || ownData(usagePayload, "taskId") !== scope.rootTaskId) return false
  const chain = [modelStarted, modelCompleted, modelUsage, ...preToolItems, callStartedItem, callStarted, callCompletedItem,
    callFailed, resultStartedItem, resultCompletedItem, stepCompleted]
  if (chain.some((event, index) => index > 0 && ownData(event, "causationId") !== id(chain[index - 1]!))) return false
  const sequences = chain.map(eventSequence)
  if (sequences.some((value, index) => value === undefined || index > 0 && value <= sequences[index - 1]!)) return false
  const lifecycleStartSeq = eventSequence(lifecycleStarted), lifecycleFailSeq = eventSequence(lifecycleFailed)
  const between = events.filter(event => eventSequence(event)! >= eventSequence(modelStarted)! && eventSequence(event)! <= eventSequence(stepCompleted)!)
  const allowed = new Set([...chain, lifecycleStarted, lifecycleFailed])
  return between.length === allowed.size && between.every(event => allowed.has(event))
    && lifecycleStartSeq !== undefined && lifecycleFailSeq !== undefined
    && eventSequence(callStarted)! < lifecycleStartSeq && lifecycleStartSeq < lifecycleFailSeq && lifecycleFailSeq < eventSequence(callCompletedItem)!
}

export function readTaskGraphRepairRepetitionPrior(input: Readonly<{
  scope: Scope; steps: readonly Row[]; items: readonly Row[]; events: readonly Row[]; nextOrdinal: number; resumeInputThroughSequence: bigint
}>): RepairRepetitionPrior | undefined {
  try {
    const stepRows = dense(input.steps), itemRows = dense(input.items), eventRows = dense(input.events)
    if (!stepRows || !itemRows || !eventRows) return undefined
    const checkedEvents = eventRows.map(record)
    if (checkedEvents.some(row => !row) || !validRepairRepetitionEventSet(checkedEvents as Row[], input.scope)) return undefined
    const events = checkedEvents as Row[]
    const step = sourceStep(stepRows, events, input.scope, input.nextOrdinal, input.resumeInputThroughSequence)
    if (!step) return undefined
    const stepItems = itemRows.map(record)
    if (stepItems.some(row => !row)) return undefined
    const inStep = stepItems.filter(row => ownData(row!, "stepId") === step.id)
    const calls = inStep.filter(row => ownData(row!, "type") === "tool_call"), results = inStep.filter(row => ownData(row!, "type") === "tool_result")
    if (inStep.length !== 2 || calls.length !== 1 || results.length !== 1) return undefined
    const callItem = calls[0]!, resultItem = results[0]!, call = record(ownData(callItem, "content")), result = record(ownData(resultItem, "content"))
    if (!call || !result || ownData(callItem, "taskId") !== input.scope.rootTaskId || ownData(resultItem, "taskId") !== input.scope.rootTaskId
      || ownData(callItem, "status") !== "completed" || ownData(resultItem, "status") !== "completed"
      || !integer(ownData(callItem, "revision"), 1) || !integer(ownData(resultItem, "revision"), 1)
      || !exactKeys(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
      || !exactKeys(result, ["toolCallId", "output", "errorCode"])) return undefined
    const callId = ownData(call, "toolCallId"), errorCode = ownData(call, "errorCode"), proposal = normalizedProposal(ownData(call, "input"), input.scope.rootTaskId)
    if (!text(callId) || ownData(result, "toolCallId") !== callId || ownData(call, "toolName") !== "agent.plan"
      || ownData(call, "toolVersion") !== "1" || ownData(call, "status") !== "failed"
      || errorCode !== "task_graph_repair_retry_exhausted" || ownData(result, "errorCode") !== errorCode || !proposal) return undefined
    const output = ownData(result, "output"), blocks = blocksFromOutput(output, proposal)
    if (!blocks) return undefined
    const restored = restoreToolCallState(itemRows as Row[], events)
    if (restored.pending.length > 0 || !restored.observations.some(observation => observation.id === `tool-result:${callId}`
      && observation.content.toolName === "agent.plan" && observation.content.status === "failed"
      && observation.content.errorCode === errorCode
      && canonicalTaskGraphRepairRetryValue(observation.content.output) === canonicalTaskGraphRepairRetryValue(output))) return undefined
    if (!hasCanonicalEvents(events, input.scope, step.id, callId, callItem, resultItem, errorCode, output)) return undefined
    return sealRepairRepetitionPrior({ scope: input.scope, stepId: step.id, inputThroughSequence: step.inputThroughSequence, proposal, blocks })
  } catch { return undefined }
}
