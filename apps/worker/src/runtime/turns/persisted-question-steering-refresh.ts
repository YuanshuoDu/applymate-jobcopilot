import { createHash } from "node:crypto"
import { parseTurnQuestionArguments } from "./turn-question-contract.js"

type Row = Record<string, unknown>
type ItemMap = ReadonlyMap<string, Row>
type ValidRefresh = { readonly completedEvent: Row }

const CODE = "steering_changed_before_question_wait"

function record(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Row : null
}
function exact(row: Row, keys: readonly string[]): boolean {
  return Object.keys(row).sort().join(",") === [...keys].sort().join(",")
}
function seq(value: unknown): bigint | null {
  if (typeof value === "bigint" && value >= 0n) return value
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  try { return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null } catch { return null }
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 }
function payload(event: Row): Row | null { return record(event.payload) }
function eventId(row: Row): string | null { return text(row.id) ? row.id : null }

function ownedEvent(event: Row, userId: string, sessionId: string, turnId: string, taskId: string, type: string, key: string,
  itemId: string | null, correlationId: string, cause: string | null): boolean {
  return text(event.id) && event.type === type && event.actor === "orchestrator" && event.userId === userId
    && event.sessionId === sessionId && event.turnId === turnId && event.taskId === taskId && event.itemId === itemId
    && event.correlationId === correlationId && event.causationId === cause && event.idempotencyKey === key
}

function unique(events: readonly Row[], predicate: (event: Row) => boolean): Row | null {
  const found = events.filter(predicate)
  return found.length === 1 ? found[0]! : null
}

function validRefresh(events: readonly Row[], calls: ItemMap, results: ItemMap, event: Row): ValidRefresh | null {
  const failed = payload(event), callId = failed?.toolCallId
  if (!failed || !text(callId) || !exact(failed, ["toolCallId", "toolName", "status", "errorCode", "taskId"]) ||
    failed.toolName !== "agent.ask_user" || failed.status !== "failed" || failed.errorCode !== CODE || !text(failed.taskId)) return null
  const callItem = calls.get(callId), resultItem = results.get(callId)
  const call = record(callItem?.content), result = record(resultItem?.content)
  const stepId = callItem?.stepId, taskId = failed.taskId, turnId = event.turnId, sessionId = event.sessionId
  const userId = event.userId
  if (!callItem || !resultItem || !call || !result || !text(stepId) || !text(turnId) || !text(sessionId) || !text(userId)
    || !text(callItem.id) || !text(resultItem.id)
    || callItem.stepId !== stepId || resultItem.stepId !== stepId || callItem.taskId !== taskId || resultItem.taskId !== taskId
    || callItem.status !== "completed" || resultItem.status !== "completed"
    || Number(callItem.revision) !== 2 || Number(resultItem.revision) !== 2
    || !exact(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
    || call.toolCallId !== callId || call.toolName !== "agent.ask_user" || call.toolVersion !== "1"
    || call.status !== "failed" || call.errorCode !== CODE || !parseTurnQuestionArguments(call.input)
    || !exact(result, ["toolCallId", "output", "errorCode"]) || result.toolCallId !== callId || result.output !== null || result.errorCode !== CODE) return null

  const digest = createHash("sha256").update(JSON.stringify([event.userId, sessionId, turnId, taskId, stepId, callId]), "utf8").digest("hex")
  const base = `turn:${turnId}:event:question-steering-refresh:${digest}`
  const refreshIds = {
    call: `agent-question-steering-refresh-call-${digest}`,
    callItem: `agent-question-steering-refresh-call-item-${digest}`,
    resultItem: `agent-question-steering-refresh-result-item-${digest}`,
    step: `agent-question-steering-refresh-step-${digest}`,
  }
  if (event.type !== "tool_call.failed" || event.actor !== "orchestrator" || event.userId !== userId
    || event.sessionId !== sessionId || event.turnId !== turnId || event.taskId !== taskId
    || event.id !== refreshIds.call || event.idempotencyKey !== `${base}:call`
    || event.itemId !== callItem.id || event.correlationId !== callId || event.eventItemType !== "tool_call"
    || event.eventItemStepId !== stepId || event.eventItemTaskId !== taskId) return null
  const startCallItem = unique(events, row => row.type === "item.started" && row.idempotencyKey === `turn:${turnId}:event:item-started:${callItem.id}`)
  if (!startCallItem || !(startCallItem.causationId === null || text(startCallItem.causationId))
    || !ownedEvent(startCallItem, userId, sessionId, turnId, taskId, "item.started", `turn:${turnId}:event:item-started:${callItem.id}`,
    callItem.id as string, stepId, startCallItem.causationId as string | null) || startCallItem.sessionId !== sessionId
    || startCallItem.eventItemType !== "tool_call" || startCallItem.eventItemStepId !== stepId || startCallItem.eventItemTaskId !== taskId) return null
  const started = unique(events, row => row.type === "tool_call.started" && row.idempotencyKey === `turn:${turnId}:event:tool-started:${callId}`)
  if (!started || !ownedEvent(started, userId, sessionId, turnId, taskId, "tool_call.started", `turn:${turnId}:event:tool-started:${callId}`,
    callItem.id as string, callId, eventId(startCallItem)) || started.sessionId !== sessionId
    || started.eventItemType !== "tool_call" || started.eventItemStepId !== stepId || started.eventItemTaskId !== taskId) return null
  const callCompletedItem = unique(events, row => row.type === "item.completed" && row.idempotencyKey ===
    `turn:${turnId}:event:tool-call-completed:${callId}:${callItem.id}:1`)
  if (!callCompletedItem || !ownedEvent(callCompletedItem, userId, sessionId, turnId, taskId, "item.completed",
    `turn:${turnId}:event:tool-call-completed:${callId}:${callItem.id}:1`, callItem.id as string, callItem.id as string, eventId(started))
    || callCompletedItem.sessionId !== sessionId || callCompletedItem.eventItemType !== "tool_call"
    || callCompletedItem.eventItemStepId !== stepId || callCompletedItem.eventItemTaskId !== taskId) return null
  const completed = unique(events, row => row.type === "tool_call.completed" && row.idempotencyKey === `turn:${turnId}:event:tool-finished:${callId}`)
  const completedPayload = completed && payload(completed)
  if (!completed || !ownedEvent(completed, userId, sessionId, turnId, taskId, "tool_call.completed", `turn:${turnId}:event:tool-finished:${callId}`,
    callItem.id as string, callId, eventId(callCompletedItem)) || completed.sessionId !== sessionId
    || completed.eventItemType !== "tool_call" || completed.eventItemStepId !== stepId || completed.eventItemTaskId !== taskId
    || !completedPayload || !exact(completedPayload, ["toolCallId", "toolName", "status", "errorCode", "taskId"])
    || completedPayload.toolCallId !== callId || completedPayload.toolName !== "agent.ask_user"
    || completedPayload.status !== "completed" || completedPayload.errorCode !== null || completedPayload.taskId !== taskId) return null

  const resultStarted = unique(events, row => row.type === "item.started" && row.idempotencyKey === `turn:${turnId}:event:item-started:${resultItem.id}`)
  if (!resultStarted || !ownedEvent(resultStarted, userId, sessionId, turnId, taskId, "item.started", `turn:${turnId}:event:item-started:${resultItem.id}`,
    resultItem.id as string, stepId, eventId(completed)) || resultStarted.sessionId !== sessionId
    || resultStarted.eventItemType !== "tool_result" || resultStarted.eventItemStepId !== stepId || resultStarted.eventItemTaskId !== taskId) return null
  const resultCompleted = unique(events, row => row.type === "item.completed" && row.idempotencyKey ===
    `turn:${turnId}:event:tool-result-completed:${callId}:${resultItem.id}:1`)
  if (!resultCompleted || !ownedEvent(resultCompleted, userId, sessionId, turnId, taskId, "item.completed",
    `turn:${turnId}:event:tool-result-completed:${callId}:${resultItem.id}:1`, resultItem.id as string, resultItem.id as string, eventId(resultStarted))
    || resultCompleted.sessionId !== sessionId || resultCompleted.eventItemType !== "tool_result"
    || resultCompleted.eventItemStepId !== stepId || resultCompleted.eventItemTaskId !== taskId) return null

  const failedItem = unique(events, row => row.type === "item.completed" && row.id === refreshIds.callItem)
  const failedResult = unique(events, row => row.type === "item.completed" && row.id === refreshIds.resultItem)
  const failedStep = unique(events, row => row.type === "step.completed" && row.id === refreshIds.step)
  const failedStepPayload = failedStep && payload(failedStep)
  const before = seq(resultCompleted.sequence), refreshSequence = seq(event.sequence), callItemSequence = seq(failedItem?.sequence), resultItemSequence = seq(failedResult?.sequence), stepSequence = seq(failedStep?.sequence)
  const orderedEvents = [startCallItem, started, callCompletedItem, completed, resultStarted, resultCompleted, event, failedItem, failedResult, failedStep]
  const orderedSequences = orderedEvents.map(row => row && seq(row.sequence))
  if (!failedItem || !failedResult || !failedStep || before === null || refreshSequence === null || callItemSequence === null || resultItemSequence === null || stepSequence === null
    || orderedSequences.some(value => value === null) || orderedSequences.some((value, index) => index > 0 && value! <= orderedSequences[index - 1]!)
    || !(before < refreshSequence && refreshSequence < callItemSequence && callItemSequence < resultItemSequence && resultItemSequence < stepSequence)
    || !ownedEvent(failedItem, userId, sessionId, turnId, taskId, "item.completed", `${base}:call-item`, callItem.id as string, callItem.id as string, refreshIds.call)
    || !ownedEvent(failedResult, userId, sessionId, turnId, taskId, "item.completed", `${base}:result-item`, resultItem.id as string, resultItem.id as string, refreshIds.callItem)
    || !ownedEvent(failedStep, userId, sessionId, turnId, taskId, "step.completed", `${base}:step`, null, stepId, refreshIds.resultItem)
    || [failedItem, failedResult].some(row => row.eventItemStepId !== stepId || row.eventItemTaskId !== taskId)
    || failedItem.eventItemType !== "tool_call" || failedResult.eventItemType !== "tool_result"
    || failedStep.eventItemType != null || failedStep.eventItemStepId != null || failedStep.eventItemTaskId != null
    || !failedStepPayload || !exact(failedStepPayload, ["stepId", "status", "errorCode", "toolCallCount", "taskId"])
    || failedStepPayload.stepId !== stepId || failedStepPayload.status !== "failed" || failedStepPayload.errorCode !== CODE
    || failedStepPayload.toolCallCount !== 1 || failedStepPayload.taskId !== taskId) return null

  const terminals = events.filter(row => row.type === "tool_call.completed" || row.type === "tool_call.failed")
    .filter(row => payload(row)?.toolCallId === callId)
  if (terminals.length !== 2 || !terminals.includes(completed) || !terminals.includes(event)) return null
  const starts = events.filter(row => row.type === "tool_call.started" && row.correlationId === callId)
  if (starts.length !== 1 || starts[0] !== started) return null
  if (event.causationId !== resultCompleted.id) return null
  return { completedEvent: completed }
}

/** Removes only the original completion proven to be superseded by the exact committed steering refresh. */
export function projectQuestionSteeringRefreshHistory(items: readonly Row[], events: readonly Row[]): readonly Row[] {
  const calls = new Map<string, Row>(), results = new Map<string, Row>()
  for (const item of items) {
    const content = record(item.content), callId = content?.toolCallId
    if ((item.type !== "tool_call" && item.type !== "tool_result") || !text(callId)) continue
    const target = item.type === "tool_call" ? calls : results
    if (target.has(callId)) throw new Error("tool_result_replay_uncertain")
    target.set(callId, item)
  }
  const refreshes = events.filter(event => event.type === "tool_call.failed" &&
    (payload(event)?.errorCode === CODE || String(event.id ?? "").startsWith("agent-question-steering-refresh-call-")
      || String(event.idempotencyKey ?? "").includes(":event:question-steering-refresh:")))
  if (refreshes.length === 0) return events
  const superseded = new Set<Row>()
  for (const event of refreshes) {
    const proof = validRefresh(events, calls, results, event)
    if (!proof || superseded.has(proof.completedEvent)) throw new Error("tool_result_replay_uncertain")
    superseded.add(proof.completedEvent)
  }
  return events.filter(event => !superseded.has(event))
}
