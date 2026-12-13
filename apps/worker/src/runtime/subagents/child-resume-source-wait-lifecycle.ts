import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type { ExecutionOwnerFence, TaskExecutionOwnerFence } from "../execution-owner.js"
import { appendChildWaitSourceLifecycleEventBatch, appendTurnEngineEventBatch } from "../turns/turn-engine-event-batch.js"
import type { TurnEnginePool, TurnEngineQueryClient } from "../turns/turn-engine-owner-sql.js"
import type { TurnEngineEventInput } from "../turns/turn-engine-types.js"
import { projectWaitCallEventContent } from "../turns/turn-execution-wait-event-projection.js"
import { toRepositoryJson } from "../turns/turn-engine-types.js"
import { safeSubagentWaitJson, type DurableSubagentWaitResult } from "./durable-subagent-wait-store.js"
import {
  childWaitSourceLifecycleMarker as marker,
  childWaitSourceLifecycleResultId as resultId,
  inspectChildWaitSourceLifecycle,
  rejectChildWaitSourceLifecycle as reject,
  requireChildWaitSourceLifecycleText as required,
  type ChildWaitSourceLifecycleLease,
  type ChildWaitSourceLifecycleRow,
  type ChildWaitSourceLifecycleState,
} from "./child-resume-source-wait-inspection.js"
export { inspectChildWaitSourceLifecycle } from "./child-resume-source-wait-inspection.js"
type Client = TurnEngineQueryClient
type Pool = TurnEnginePool
type Row = ChildWaitSourceLifecycleRow
type Lease = ChildWaitSourceLifecycleLease
type Lifecycle = ChildWaitSourceLifecycleState
const LIMIT = 16_384
function obj(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }
function exact(value: Row, keys: readonly string[]): boolean { const a = Object.keys(value).sort(), b = [...keys].sort(); return a.length === b.length && a.every((key, i) => key === b[i]) }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= 256 }
function strictIds(value: unknown): string[] | undefined { return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(text) && new Set(value).size === value.length ? value as string[] : undefined }
function sameIds(a: readonly string[], b: readonly string[]): boolean { const left = [...a].sort(), right = [...b].sort(); return left.length === right.length && left.every((id, i) => id === right[i]) }
function owner(lease: Lease): TaskExecutionOwnerFence { return { kind: "task", userId: lease.userId, sessionId: lease.sessionId, turnId: required(lease.turnId), taskId: lease.id, rootTaskId: required(lease.rootTaskId), ownerId: required(lease.ownerId), attemptCount: lease.attemptCount, leaseExpiresAt: lease.leaseExpiresAt } }
function safeResultContent(callId: string, output: DurableSubagentWaitResult): RepositoryJsonValue {
  const safe = obj(safeSubagentWaitJson({ toolCallId: callId, output, errorCode: null }, LIMIT))
  const safeOutput = obj(safe.output)
  if (!exact(safe, ["toolCallId", "output", "errorCode"]) || !exact(safeOutput, ["waitId", "status", "taskIds", "deadlineAt", "matchedTaskIds", "tasks"])
    || !sameIds(strictIds(safeOutput.taskIds) ?? [], output.taskIds)) return reject("safe_result_shape")
  safe.toolCallId = callId
  return toRepositoryJson(safe)
}
function event(ownerFence: ExecutionOwnerFence, key: string, itemId: string, correlationId: string, type: string, payload: unknown): TurnEngineEventInput {
  return { owner: ownerFence, id: "event:" + randomUUID(), itemId, correlationId, causationId: null, type,
    idempotencyKey: "task:" + ownerFence.taskId + ":event:" + key, payload: toRepositoryJson(payload) }
}
/** Reconciles source items, event/outbox and private provenance within the existing acknowledgement transaction. */
export async function reconcileChildWaitSourceLifecycle(pool: Pool, client: Client, lease: Lease, wait: Row, stepId: string,
  output: DurableSubagentWaitResult, now: Date): Promise<Lifecycle> {
  const state = await inspectChildWaitSourceLifecycle(client, lease, wait, stepId, output)
  if (state.state === "waiting") return state
  if (state.state === "recovered" && (wait.consumedAt === null || wait.consumedAt === undefined)) return reject("reconciliation")
  const resultItemId = state.resultItemId ?? resultId(lease.id, String(wait.id), state.toolCallId)
  const waitJson = obj(wait.result), provenance = marker(lease, state.sourceAttempt, stepId, String(wait.id), state.toolCallId, state.callItemId, resultItemId)
  if (state.state === "unreconciled") {
    const call = (await client.query<Row>("SELECT \"content\" FROM \"agent_items\" WHERE \"id\" = $1 AND \"sessionId\" = $2 AND \"turnId\" = $3 AND \"taskId\" = $4 AND \"stepId\" = $5 AND \"type\" = 'tool_call' FOR UPDATE", [state.callItemId, lease.sessionId, lease.turnId, lease.id, stepId])).rows[0]
    if (!call) return reject("reconciliation")
    const rawCall = obj(call.content), input = obj(rawCall.input), ids = strictIds(wait.targetTaskIds)
    if (!ids || !sameIds(strictIds(input.taskIds) ?? [], ids)) return reject("reconciliation")
    const completedCall = { toolCallId: state.toolCallId, toolName: "wait_subagents", toolVersion: "1", status: "completed", errorCode: null, input }
    const resultContent = safeResultContent(state.toolCallId, output), callEventContent = projectWaitCallEventContent(completedCall)
    const updatedCall = await client.query("UPDATE \"agent_items\" SET \"status\" = 'completed', \"content\" = $1::jsonb, \"revision\" = \"revision\" + 1, \"startedAt\" = $2, \"completedAt\" = $2, \"updatedAt\" = $2 WHERE \"id\" = $3 AND \"sessionId\" = $4 AND \"turnId\" = $5 AND \"taskId\" = $6 AND \"stepId\" = $7 AND \"type\" = 'tool_call' AND \"status\" = 'started' AND \"revision\" = 0", [JSON.stringify(completedCall), now, state.callItemId, lease.sessionId, lease.turnId, lease.id, stepId])
    if (updatedCall.rowCount !== 1) return reject("reconciliation")
    const inserted = await client.query("INSERT INTO \"agent_items\" (\"id\", \"sessionId\", \"turnId\", \"stepId\", \"taskId\", \"type\", \"status\", \"phase\", \"content\", \"startedAt\", \"updatedAt\") VALUES ($1, $2, $3, $4, $5, 'tool_result', 'started', NULL, $6::jsonb, $7, $7) ON CONFLICT (\"id\") DO NOTHING RETURNING \"id\"", [resultItemId, lease.sessionId, lease.turnId, stepId, lease.id, JSON.stringify(resultContent), now])
    if (inserted.rowCount !== 1) return reject("reconciliation")
    const updatedResult = await client.query("UPDATE \"agent_items\" SET \"status\" = 'completed', \"content\" = $1::jsonb, \"revision\" = \"revision\" + 1, \"startedAt\" = $2, \"completedAt\" = $2, \"updatedAt\" = $2 WHERE \"id\" = $3 AND \"sessionId\" = $4 AND \"turnId\" = $5 AND \"taskId\" = $6 AND \"stepId\" = $7 AND \"type\" = 'tool_result' AND \"status\" = 'started' AND \"revision\" = 0", [JSON.stringify(resultContent), now, resultItemId, lease.sessionId, lease.turnId, lease.id, stepId])
    if (updatedResult.rowCount !== 1) return reject("reconciliation")
    const start = await readStartEvent(client, lease, state.callItemId, state.toolCallId)
    await appendCompletionEvents(pool, lease, wait, state, stepId, resultItemId, resultContent, callEventContent, required(start.id), client)
  } else {
    const ids = strictIds(wait.targetTaskIds)
    if (!ids) return reject("reconciliation")
    const call = (await client.query<Row>("SELECT \"content\" FROM \"agent_items\" WHERE \"id\" = $1 AND \"sessionId\" = $2 AND \"turnId\" = $3 AND \"taskId\" = $4 AND \"stepId\" = $5 AND \"type\" = 'tool_call' FOR SHARE", [state.callItemId, lease.sessionId, lease.turnId, lease.id, stepId])).rows[0]
    if (!call) return reject("reconciliation")
    await appendCompletionEvents(pool, lease, wait, state, stepId, resultItemId, safeResultContent(state.toolCallId, output),
      projectWaitCallEventContent(obj(call.content)), required((await readStartEvent(client, lease, state.callItemId, state.toolCallId)).id), client)
  }
  if (state.state === "recovered") return state
  const updated = { ...waitJson, sourceLifecycleRecovery: provenance }
  if (!exact(waitJson, ["request", "outcome"]) || Buffer.byteLength(JSON.stringify(updated), "utf8") > LIMIT) return reject("reconciliation")
  const changed = await client.query("UPDATE \"agent_wait_conditions\" SET \"result\" = $1::jsonb, \"updatedAt\" = $2 WHERE \"id\" = $3 AND \"userId\" = $4 AND \"sessionId\" = $5 AND \"turnId\" = $6 AND \"parentTaskId\" = $7 AND \"stepId\" = $8 AND \"status\" IN ('ready', 'timed_out') AND \"result\" = $9::jsonb", [JSON.stringify(updated), now, wait.id, lease.userId, lease.sessionId, lease.turnId, lease.id, stepId, JSON.stringify(waitJson)])
  if (changed.rowCount !== 1) return reject("reconciliation")
  return { ...state, state: "recovered", resultItemId }
}
function appendCompletionEvents(pool: Pool, lease: Lease, wait: Row, state: Lifecycle, stepId: string, resultItemId: string,
  resultContent: unknown, callContent: unknown, sourceStartEventId: string, client: Client): Promise<void> {
  const ownerFence = owner(lease), events = completionEvents(ownerFence, state, stepId, resultItemId, resultContent, callContent, sourceStartEventId)
  return (state.sourceAttempt < lease.attemptCount
    ? appendChildWaitSourceLifecycleEventBatch(pool, { owner: ownerFence, waitId: required(wait.id), sourceStepId: stepId,
      sourceAttempt: state.sourceAttempt, callItemId: state.callItemId, resultItemId, toolCallId: state.toolCallId, events }, client)
    : appendTurnEngineEventBatch(pool, events, client)).then(() => undefined)
}
function completionEvents(ownerFence: ExecutionOwnerFence, state: Lifecycle, stepId: string, resultIdValue: string, resultContent: unknown,
  callContent: unknown, cause: string): TurnEngineEventInput[] {
  const callItemId = state.callItemId, callId = state.toolCallId
  const entries = [
    event(ownerFence, "tool-call-completed:" + callId + ":" + callItemId + ":1", callItemId, callItemId, "item.completed", { itemId: callItemId, status: "completed", content: callContent }),
    event(ownerFence, "tool-finished:" + callId, callItemId, callId, "tool_call.completed", { toolCallId: callId, toolName: "wait_subagents", status: "completed", errorCode: null, taskId: ownerFence.taskId }),
    event(ownerFence, "item-started:" + resultIdValue, resultIdValue, stepId, "item.started", { itemId: resultIdValue, type: "tool_result", phase: null }),
    event(ownerFence, "tool-result-completed:" + callId + ":" + resultIdValue + ":1", resultIdValue, resultIdValue, "item.completed", { itemId: resultIdValue, status: "completed", content: resultContent }),
  ]
  entries[0] = { ...entries[0]!, causationId: cause }
  return entries
}
async function readStartEvent(client: Client, lease: Lease, itemId: string, callId: string): Promise<Row> {
  const row = (await client.query<Row>("SELECT \"id\" FROM \"agent_events\" WHERE \"sessionId\" = $1 AND \"turnId\" = $2 AND \"taskId\" = $3 AND \"itemId\" = $4 AND \"type\" = 'tool_call.started' AND \"correlationId\" = $5 AND \"idempotencyKey\" = $6", [lease.sessionId, lease.turnId, lease.id, itemId, callId, "task:" + lease.id + ":event:tool-started:" + callId])).rows[0]
  if (!row) return reject("source_start_event")
  return row
}
