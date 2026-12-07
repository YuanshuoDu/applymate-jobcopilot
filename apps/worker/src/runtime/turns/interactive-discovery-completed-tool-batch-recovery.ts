import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey, parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { executionOwnerFence } from "../execution-owner.js"
import { readAgendaContextBindingDigest } from "./turn-agenda-context-binding.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { lockTurnEngineOpenSession, lockTurnEngineOwnedTurn, type TurnEnginePool } from "./turn-engine-owner-sql.js"
import { restoreToolCallState } from "./persisted-tool-call-state.js"
import { parseModelCompletedReceipt } from "./model-completed-receipt.js"
import { providerResultUnknownTurnInputKind } from "./provider-result-unknown-turn-input.js"
import { interactiveDiscoveryToolLifecycleMirrorsMatch } from "./interactive-discovery-tool-lifecycle-mirror.js"
import { interactiveDiscoveryItemEventMatchesScope, interactiveDiscoveryStepEventsMatchChain, interactiveDiscoveryLoadedItemProjectionRejection, proveInteractiveDiscoveryListActivity, proveInteractiveDiscoveryOutputLifecycle, readInteractiveDiscoveryStepCausalProof, safeInteractiveDiscoveryRecoveryReporter, sequence as parseSequence, validId as identifier, type InteractiveDiscoveryCompletedToolBatchProofRejection, type InteractiveDiscoveryRecoveryStage } from "./interactive-discovery-completed-tool-batch-causal-proof.js"
import type { TurnLease } from "./lease.js"; export type { InteractiveDiscoveryRecoveryStage } from "./interactive-discovery-completed-tool-batch-causal-proof.js"
export { safeInteractiveDiscoveryRecoveryReporter }
type Row = Record<string, unknown>; type Client = Pick<pg.PoolClient, "query" | "release">
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>; type Usage = Readonly<{ inputTokens: number; outputTokens: number; estimatedCostUsd: number }>; type Recovery = Readonly<{ toolCallCount: number; usage: Usage }>
const DISCOVERY_SPECIAL_TOOLS = new Set(["agent.ask_user", "agent.wait", "wait_subagents"])

function object(value: unknown): Row | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null }
function exactKeys(value: Row | null, keys: readonly string[]): value is Row {
  if (!value || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => { const descriptor = Object.getOwnPropertyDescriptor(value, key); return !!descriptor?.enumerable && "value" in descriptor })
}
function eventPayload(event: Row): Row | null { return object(event.payload) }
function scopedEvent(event: Row, type: string, correlationId: string, key: string, scope: Scope, itemId: string | null): boolean {
  return event.type === type && event.userId === scope.userId && event.sessionId === scope.sessionId && event.turnId === scope.turnId
    && event.taskId === scope.rootTaskId && event.actor === "orchestrator" && event.itemId === itemId && event.correlationId === correlationId
    && event.idempotencyKey === `turn:${scope.turnId}:event:${key}` && identifier(event.id)
}
function rowsFor(events: readonly Row[], type: string, correlationId: string, key: string, scope: Scope, stepId: string): Row[] {
  return events.filter(event => event.type === type && (event.correlationId === correlationId || event.idempotencyKey === `turn:${scope.turnId}:event:${key}`
    || event.eventItemStepId === stepId
    || eventPayload(event)?.stepId === stepId))
}
function itemEvents(events: readonly Row[], type: string, item: Row, scope: Scope, suffix: string): Row[] {
  const itemId = String(item.id)
  return events.filter(event => event.type === type && (event.itemId === itemId || event.correlationId === itemId || event.idempotencyKey === `turn:${scope.turnId}:event:${suffix}`))
}
function validUsage(value: unknown): Usage | null {
  const usage = object(value)
  if (!exactKeys(usage, ["inputTokens", "outputTokens", "estimatedCostUsd"])
    || !Number.isSafeInteger(usage.inputTokens) || Number(usage.inputTokens) < 0
    || !Number.isSafeInteger(usage.outputTokens) || Number(usage.outputTokens) < 0
    || typeof usage.estimatedCostUsd !== "number" || !Number.isFinite(usage.estimatedCostUsd) || usage.estimatedCostUsd < 0) return null
  return { inputTokens: Number(usage.inputTokens), outputTokens: Number(usage.outputTokens), estimatedCostUsd: usage.estimatedCostUsd }
}
function sameStep(left: Row, right: Row): boolean {
  return left.id === right.id && left.taskId === right.taskId && Number(left.ordinal) === Number(right.ordinal) && Number(left.attempt) === Number(right.attempt)
    && String(left.inputThroughSequence) === String(right.inputThroughSequence) && isDeepStrictEqual(left.consumedInputIds, right.consumedInputIds)
}
function proveCompletedToolBatch(input: {
  readonly scope: Scope; readonly step: Row; readonly items: readonly Row[]; readonly events: readonly Row[]
  readonly stepProofItems: readonly Row[]; readonly causalEvents: readonly Row[]; readonly agenda?: CognitiveAgendaReceipt
  readonly reportStage: (stage: InteractiveDiscoveryRecoveryStage) => void
}): (Recovery & { readonly stepId: string; readonly closeCauseId: string; readonly agendaEventId: string }) | null {
  const { scope, step, items, events, stepProofItems, causalEvents, agenda } = input, reject = (stage: InteractiveDiscoveryCompletedToolBatchProofRejection) => { input.reportStage(stage); return null }
  const stepId = step.id
  if (!identifier(stepId) || step.taskId !== scope.rootTaskId || Number(step.attempt) !== 1 || step.status !== "streaming"
    || step.finishReason != null || step.errorCode != null || step.completedAt != null || step.providerResponseId != null
    || step.providerConversationId != null || step.inputTokens == null || step.outputTokens == null || step.estimatedCostUsd == null
    || Number(step.inputTokens) !== 0 || Number(step.outputTokens) !== 0 || Number(step.estimatedCostUsd) !== 0
    || !agenda?.resumeFence || agenda.stepId !== stepId || agenda.resumeFence.inputThroughSequence !== String(step.inputThroughSequence)
    || !isDeepStrictEqual(agenda.resumeFence.consumedInputIds, step.consumedInputIds)) return reject("tool_batch_step_fence_rejected")
  const agendaKey = cognitiveAgendaReceiptIdempotencyKey(stepId)
  if (!agendaKey) return reject("tool_batch_agenda_rejected")
  const agendaRows = rowsFor(events, COGNITIVE_AGENDA_EVENT_TYPE, stepId, agendaKey, scope, stepId)
  const agendaEvent = agendaRows[0]
  if (agendaRows.length !== 1 || !agendaEvent || !scopedEvent(agendaEvent, COGNITIVE_AGENDA_EVENT_TYPE, stepId, agendaKey, scope, null)) return reject("tool_batch_agenda_rejected")
  const parsedAgenda = parseCognitiveAgendaReceipt(eventPayload(agendaEvent), { sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId })
  if (!parsedAgenda || !isDeepStrictEqual(parsedAgenda, agenda)) return reject("tool_batch_agenda_rejected")
  const stepStarts = rowsFor(events, "step.started", stepId, `step-started:${stepId}`, scope, stepId)
  const stepStart = stepStarts[0], stepStartPayload = stepStart && eventPayload(stepStart)
  if (stepStarts.length !== 1 || !stepStart || !scopedEvent(stepStart, "step.started", stepId, `step-started:${stepId}`, scope, null)
    || !exactKeys(stepStartPayload, ["stepId", "ordinal", "taskId"]) || stepStartPayload.stepId !== stepId
    || stepStartPayload.taskId !== scope.rootTaskId || stepStartPayload.ordinal !== step.ordinal || agendaEvent.causationId !== stepStart.id) return reject("tool_batch_step_start_rejected")
  const starts = rowsFor(events, "model.started", stepId, `model-started:${stepId}`, scope, stepId)
  const completions = rowsFor(events, "model.completed", stepId, `model-completed:${stepId}`, scope, stepId)
  const usages = rowsFor(events, "model.usage", stepId, `model-usage:${stepId}`, scope, stepId)
  const failures = rowsFor(events, "model.failed", stepId, `model-failed:${stepId}`, scope, stepId)
  if (starts.length !== 1 || completions.length !== 1 || usages.length !== 1 || failures.length !== 0) return reject("tool_batch_model_receipts_rejected")
  const started = starts[0]!, completed = completions[0]!, usageEvent = usages[0]!
  const profile = object(step.modelProfileSnapshot), startedPayload = eventPayload(started), usagePayload = eventPayload(usageEvent)
  const completedReceipt = parseModelCompletedReceipt(eventPayload(completed))
  const completionKeys = eventPayload(completed) && Reflect.ownKeys(eventPayload(completed)!)
  if (!scopedEvent(started, "model.started", stepId, `model-started:${stepId}`, scope, null)
    || !exactKeys(startedPayload, ["provider", "model", "taskId"]) || startedPayload.taskId !== scope.rootTaskId
    || typeof profile?.provider !== "string" || typeof profile.model !== "string"
    || startedPayload.provider !== profile.provider || startedPayload.model !== profile.model
    || !scopedEvent(completed, "model.completed", stepId, `model-completed:${stepId}`, scope, null) || !completedReceipt
    || completedReceipt.taskId !== scope.rootTaskId || completedReceipt.provider !== startedPayload.provider
    || completedReceipt.model !== startedPayload.model || completedReceipt.toolCallCount === undefined
    || completedReceipt.toolCallCount < 1 || completedReceipt.toolCallCount > 128
    || completionKeys?.length !== 4
    || !scopedEvent(usageEvent, "model.usage", stepId, `model-usage:${stepId}`, scope, null)
    || !exactKeys(usagePayload, ["provider", "model", "usage", "taskId"]) || usagePayload.taskId !== scope.rootTaskId
    || usagePayload.provider !== startedPayload.provider || usagePayload.model !== startedPayload.model) return reject("tool_batch_model_receipts_rejected")
  const usage = validUsage(usagePayload.usage)
  if (!usage || started.causationId !== agendaEvent.id || completed.causationId !== started.id || usageEvent.causationId !== completed.id) return reject("tool_batch_model_usage_rejected")
  const startSequence = parseSequence(stepStart.sequence), agendaSequence = parseSequence(agendaEvent.sequence), modelStartSequence = parseSequence(started.sequence)
  const completionSequence = parseSequence(completed.sequence), usageSequence = parseSequence(usageEvent.sequence)
  if (!startSequence || !agendaSequence || !modelStartSequence || !completionSequence || !usageSequence
    || startSequence >= agendaSequence || agendaSequence >= modelStartSequence || modelStartSequence >= completionSequence || completionSequence >= usageSequence) return reject("tool_batch_model_usage_rejected")
  const calls = items.filter(item => item.stepId === stepId && item.type === "tool_call")
  const results = items.filter(item => item.stepId === stepId && item.type === "tool_result")
  const stepItems = stepProofItems
  const projectionRejection = interactiveDiscoveryLoadedItemProjectionRejection(stepItems, items, scope.rootTaskId, stepId)
  if (projectionRejection) return reject(projectionRejection)
  const output = proveInteractiveDiscoveryOutputLifecycle({ items: stepItems, events, scope, stepId, usageEvent, usageSequence })
  if (!output) return reject("tool_batch_reasoning_commentary_lifecycle_rejected")
  if (calls.length !== completedReceipt.toolCallCount || results.length !== calls.length) return reject("tool_batch_call_inventory_rejected")
  const activities = stepItems.filter(item => item.type === "subagent_activity")
  if (activities.length !== calls.filter(call => object(call.content)?.toolName === "agent.list").length) return reject("tool_batch_activity_call_link_rejected")
  const orderedCalls = calls.map(callItem => {
    const starts = itemEvents(events, "item.started", callItem, scope, `item-started:${callItem.id}`)
    return { callItem, start: starts[0], count: starts.length, sequence: parseSequence(starts[0]?.sequence) }
  })
  if (orderedCalls.some(call => call.count !== 1 || !call.start || !call.sequence)) return reject("tool_batch_call_inventory_rejected")
  orderedCalls.sort((left, right) => left.sequence! < right.sequence! ? -1 : left.sequence! > right.sequence! ? 1 : 0)
  const restored = restoreToolCallState(items, events)
  const callIds = new Set<string>(), resultCloseEvents: Array<{ id: string; sequence: bigint }> = []
  const lifecycleEvents = [stepStart, agendaEvent, started, completed, usageEvent, ...output.events]
  let expectedCauseId = output.cause.id, expectedCauseSequence = output.sequence
  for (const ordered of orderedCalls) {
    const callItem = ordered.callItem
    const call = object(callItem.content), callId = call?.toolCallId, toolName = call?.toolName
    if (callItem.taskId !== scope.rootTaskId || callItem.status !== "completed" || callItem.phase !== null || Number(callItem.revision) !== 1
      || !identifier(callItem.id) || callItem.stepId !== stepId || !exactKeys(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
      || !identifier(callId) || callIds.has(callId) || !identifier(toolName) || DISCOVERY_SPECIAL_TOOLS.has(toolName)
      || call.toolVersion !== "1" || call.status !== "completed" || call.errorCode !== null || !object(call.input)) return reject("tool_batch_call_item_rejected")
    callIds.add(callId)
    const matches = results.filter(result => object(result.content)?.toolCallId === callId)
    const resultItem = matches[0], result = object(resultItem?.content)
    if (matches.length !== 1 || !resultItem || resultItem.taskId !== scope.rootTaskId || resultItem.stepId !== stepId
      || resultItem.status !== "completed" || resultItem.phase !== null || Number(resultItem.revision) !== 1 || !identifier(resultItem.id)
      || !exactKeys(result, ["toolCallId", "output", "errorCode"]) || result.toolCallId !== callId || result.errorCode !== null) return reject("tool_batch_result_item_rejected")
    const recovered = restored.observations.filter(observation => observation.id === `tool-result:${callId}`)
    if (recovered.length !== 1 || !isDeepStrictEqual(object(recovered[0]!.content)?.output, result.output)
      || restored.pending.some(pending => pending.stepId === stepId && pending.call.id === callId)) return reject("tool_batch_result_item_rejected")
    const callStarted = [ordered.start!], callCompleted = itemEvents(events, "item.completed", callItem, scope, `tool-call-completed:${callId}:${callItem.id}:1`)
    const toolStarted: Row[] = rowsFor(causalEvents, "tool_call.started", callId, `tool-started:${callId}`, scope, stepId)
      .filter(event => event.itemId === callItem.id || event.correlationId === callId)
    const toolCompleted: Row[] = rowsFor(causalEvents, "tool_call.completed", callId, `tool-finished:${callId}`, scope, stepId)
      .filter(event => event.itemId === callItem.id || event.correlationId === callId)
    const resultStarted = itemEvents(events, "item.started", resultItem, scope, `item-started:${resultItem.id}`)
    const resultCompleted = itemEvents(events, "item.completed", resultItem, scope, `tool-result-completed:${callId}:${resultItem.id}:1`)
    if (callCompleted.length !== 1) return reject("tool_batch_call_item_completion_inventory_rejected")
    if (toolStarted.length !== 1) return reject(toolStarted.length === 0 ? "tool_batch_tool_start_missing_rejected" : "tool_batch_tool_start_ambiguous_rejected")
    if (toolCompleted.length !== 1 || resultStarted.length !== 1) return reject(toolCompleted.length !== 1 ? "tool_batch_tool_completion_inventory_rejected" : "tool_batch_result_item_start_inventory_rejected")
    if (resultCompleted.length !== 1) return reject("tool_batch_result_item_completion_inventory_rejected")
    const callStartEvent = callStarted[0]!, callDoneEvent = callCompleted[0]!, toolStartEvent = toolStarted[0]!, toolDoneEvent = toolCompleted[0]!
    const resultStartEvent = resultStarted[0]!, resultDoneEvent = resultCompleted[0]!
    if (!interactiveDiscoveryItemEventMatchesScope(callStartEvent, "item.started", callItem, scope, `item-started:${callItem.id}`)
      || callStartEvent.payload !== null || !interactiveDiscoveryItemEventMatchesScope(callDoneEvent, "item.completed", callItem, scope, `tool-call-completed:${callId}:${callItem.id}:1`) || callDoneEvent.payload !== null) return reject("tool_batch_item_lifecycle_call_rejected")
    if (!scopedEvent(toolStartEvent, "tool_call.started", callId, `tool-started:${callId}`, scope, callItem.id as string)
      || toolStartEvent.eventItemType !== "tool_call" || toolStartEvent.eventItemStepId !== stepId || toolStartEvent.eventItemTaskId !== scope.rootTaskId || toolStartEvent.payload !== null) return reject("tool_batch_item_lifecycle_tool_start_rejected")
    const toolDonePayload = object(toolDoneEvent.toolCompletionPayload)
    if (!scopedEvent(toolDoneEvent, "tool_call.completed", callId, `tool-finished:${callId}`, scope, callItem.id as string)
      || toolDoneEvent.toolCompletionPayloadClosed !== true
      || !exactKeys(toolDonePayload, ["toolCallId", "toolName", "status", "errorCode", "taskId"])
      || toolDonePayload.toolCallId !== callId || toolDonePayload.toolName !== toolName || toolDonePayload.status !== "completed"
      || toolDonePayload.errorCode !== null || toolDoneEvent.eventItemType !== "tool_call" || toolDoneEvent.eventItemStepId !== stepId
      || toolDoneEvent.eventItemTaskId !== scope.rootTaskId || toolDonePayload.taskId !== scope.rootTaskId) return reject("tool_batch_item_lifecycle_tool_completion_rejected")
    if (!interactiveDiscoveryItemEventMatchesScope(resultStartEvent, "item.started", resultItem, scope, `item-started:${resultItem.id}`)
      || resultStartEvent.payload !== null || !interactiveDiscoveryItemEventMatchesScope(resultDoneEvent, "item.completed", resultItem, scope, `tool-result-completed:${callId}:${resultItem.id}:1`) || resultDoneEvent.payload !== null) return reject("tool_batch_item_lifecycle_result_rejected")
    if (toolStartEvent.causationId !== callStartEvent.id || callDoneEvent.causationId !== toolStartEvent.id || toolDoneEvent.causationId !== callDoneEvent.id || resultStartEvent.causationId !== toolDoneEvent.id || resultDoneEvent.causationId !== resultStartEvent.id) return reject("tool_batch_item_lifecycle_causation_rejected")
    const sequences = [callStartEvent, toolStartEvent, callDoneEvent, toolDoneEvent, resultStartEvent, resultDoneEvent].map(event => parseSequence(event.sequence))
    if (sequences.some(value => value === null) || sequences[0]! <= expectedCauseSequence || callStartEvent.causationId !== expectedCauseId || sequences[0]! >= sequences[1]!
      || sequences[1]! >= sequences[2]! || sequences[2]! >= sequences[3]! || sequences[3]! >= sequences[4]! || sequences[4]! >= sequences[5]!) return reject("tool_batch_causal_chain_rejected")
    if (!interactiveDiscoveryToolLifecycleMirrorsMatch({ events, loadedItems: items, callItemId: callItem.id as string, scope, callId, toolName,
      expectedOutput: result.output, canonicalStartedEvent: toolStartEvent, canonicalCompletedEvent: toolDoneEvent, callItemCompletedEvent: callDoneEvent }))
      return reject("tool_batch_lifecycle_mirror_rejected")
    let activityEvent: Row | undefined
    if (toolName === "agent.list") {
      const activity = proveInteractiveDiscoveryListActivity({ stepItems, loadedItems: items, events: causalEvents, scope, stepId,
        callId, toolStartEvent, toolDoneEvent })
      if (typeof activity !== "object") return reject(activity)
      activityEvent = activity.event
    }
    lifecycleEvents.push(callStartEvent, toolStartEvent, ...(activityEvent ? [activityEvent] : []), callDoneEvent, toolDoneEvent, resultStartEvent, resultDoneEvent)
    expectedCauseId = resultDoneEvent.id as string
    expectedCauseSequence = sequences[5]!
    resultCloseEvents.push({ id: String(resultDoneEvent.id), sequence: sequences[5]! })
  }
  if (results.length !== callIds.size || events.some(event => event.type === "tool_call.failed" && event.eventItemStepId === stepId)) return reject("tool_batch_close_evidence_rejected")
  if (lifecycleEvents.filter(event => event.eventItemType === "subagent_activity").length !== activities.length) return reject("tool_batch_activity_call_link_rejected")
  const closes = rowsFor(events, "step.completed", stepId, `step-completed:${stepId}`, scope, stepId)
  if (closes.length !== 0 || resultCloseEvents.length !== calls.length || resultCloseEvents.some(value => value.sequence <= usageSequence)) return reject("tool_batch_close_evidence_rejected")
  if (!interactiveDiscoveryStepEventsMatchChain(causalEvents, lifecycleEvents)) return reject("tool_batch_causal_chain_rejected")
  const lastResult = resultCloseEvents.reduce((latest, candidate) => candidate.sequence > latest.sequence ? candidate : latest)
  return { stepId, toolCallCount: calls.length, usage, closeCauseId: lastResult.id, agendaEventId: agendaEvent.id as string }
}
/** Close only a fully persisted discovery tool batch inside the caller's owner-fenced state transaction. */
export async function recoverInteractiveDiscoveryCompletedToolBatch(input: {
  readonly client: Client; readonly pool: TurnEnginePool; readonly lease: TurnLease; readonly turn: Row; readonly rootTaskId: string
  readonly step: Row; readonly steps: readonly Row[]; readonly items: readonly Row[]; readonly events: readonly Row[]
  readonly agenda?: CognitiveAgendaReceipt; readonly now: Date; readonly reportStage?: (stage: InteractiveDiscoveryRecoveryStage) => unknown
}): Promise<Recovery | null> {
  const { client, pool, lease, turn, rootTaskId, step, steps, items, events, agenda, now } = input, reportStage = safeInteractiveDiscoveryRecoveryReporter(input.reportStage)
  if (providerResultUnknownTurnInputKind(turn.input, turn.source, turn.executionMode, rootTaskId) !== "interactive_discovery"
    || turn.status !== "in_progress" || step.status !== "streaming" || !identifier(step.id) || steps.at(-1)?.id !== step.id
    || steps.filter(row => row.status === "streaming").length !== 1) { reportStage("candidate_ineligible"); return null }
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease }); reportStage("session_lock_started")
  const sessionLocked = await lockTurnEngineOpenSession(client, owner)
  if (!sessionLocked) { reportStage("owner_fence_rejected"); return null }
  reportStage("turn_lock_started"); const turnLocked = await lockTurnEngineOwnedTurn(client, owner)
  if (!turnLocked) { reportStage("owner_fence_rejected"); return null }
  reportStage("admission_check_started"); await assertSessionWorkAdmission(client, owner)
  reportStage("root_fence_read_started"); const root = await client.query<Row>(`WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "at")
    SELECT task."id", task."attemptCount", task."status", task."interruptRequestedAt",
      ((task."leaseOwner"=$4 AND task."leaseExpiresAt">wall_clock."at")
        OR (task."leaseOwner" IS NOT NULL AND task."leaseExpiresAt"<=wall_clock."at")) AS "recoverableLease"
    FROM wall_clock JOIN "sub_agent_tasks" AS task ON task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3
      AND task."rootTaskId"=$1 AND task."parentTaskId" IS NULL AND task."role"='orchestrator' AND task."taskType"='root'
    JOIN "agent_sessions" AS session ON session."id"=task."sessionId" AND session."userId"=$5
    FOR UPDATE OF task`, [rootTaskId, lease.sessionId, lease.turnId, lease.ownerId, lease.userId])
  if (root.rows.length !== 1 || Number(root.rows[0]!.attemptCount) !== 1 || root.rows[0]!.status !== "running"
    || root.rows[0]!.interruptRequestedAt != null || root.rows[0]!.recoverableLease !== true) { reportStage("root_fence_rejected"); return null }
  reportStage("step_fence_read_started"); const locked = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "finishReason", "errorCode", "completedAt",
      "inputThroughSequence", "consumedInputIds", "providerResponseId", "providerConversationId", "modelProfileSnapshot",
      "inputTokens", "outputTokens", "estimatedCostUsd"
    FROM "agent_steps" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "taskId"=$4 AND "attempt"=1 FOR UPDATE`,
  [step.id, lease.sessionId, lease.turnId, rootTaskId])
  const current = locked.rows[0]
  if (!current || !sameStep(current, step)) { reportStage("step_fence_rejected"); return null }
  const causalProof = await readInteractiveDiscoveryStepCausalProof(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId }, step.id, reportStage)
  if (!causalProof) { reportStage("causal_evidence_unavailable"); return null }
  reportStage("causal_proof_evaluation_started")
  const proof = proveCompletedToolBatch({ scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId }, step: current,
    items, events, stepProofItems: causalProof.items, causalEvents: causalProof.events, agenda, reportStage })
  if (!proof) { reportStage("tool_batch_proof_rejected"); return null }
  reportStage("context_binding_read_started")
  const digest = await readAgendaContextBindingDigest(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId, stepId: proof.stepId }, proof.stepId, proof.agendaEventId)
  if (!digest) { reportStage("context_binding_mismatch"); return null }
  reportStage("step_update_started"); const update = await client.query(`UPDATE "agent_steps" SET "status"='completed', "finishReason"='tool_calls', "errorCode"=NULL,
      "inputTokens"=$1, "outputTokens"=$2, "estimatedCostUsd"=$3, "completedAt"=$4
    WHERE "id"=$5 AND "sessionId"=$6 AND "turnId"=$7 AND "taskId"=$8 AND "attempt"=1 AND "status"='streaming'
      AND "finishReason" IS NULL AND "errorCode" IS NULL AND "completedAt" IS NULL AND "inputTokens"=0 AND "outputTokens"=0 AND "estimatedCostUsd"=0`,
  [proof.usage.inputTokens, proof.usage.outputTokens, proof.usage.estimatedCostUsd, now, proof.stepId, lease.sessionId, lease.turnId, rootTaskId])
  if (update.rowCount !== 1) { reportStage("step_write_conflict"); throw new Error("interactive_discovery_result_step_conflict") }
  reportStage("step_event_append_started"); const appended = await appendTurnEngineEventBatch(pool, [{ owner, id: randomUUID(), itemId: null, type: "step.completed", correlationId: proof.stepId,
    causationId: proof.closeCauseId, idempotencyKey: `turn:${lease.turnId}:event:step-completed:${proof.stepId}`,
    payload: { stepId: proof.stepId, status: "completed", toolCallCount: proof.toolCallCount, taskId: rootTaskId } }], client)
  if (appended.length !== 1) { reportStage("step_event_conflict"); throw new Error("interactive_discovery_result_step_event_conflict") }
  Object.assign(step, { status: "completed", finishReason: "tool_calls", errorCode: null, completedAt: now, inputTokens: proof.usage.inputTokens, outputTokens: proof.usage.outputTokens, estimatedCostUsd: proof.usage.estimatedCostUsd })
  reportStage("tool_batch_recovered")
  return { toolCallCount: proof.toolCallCount, usage: proof.usage }
}
