import { createHash } from "node:crypto"
import { canonicalJson } from "@jobcopilot/shared"
import type pg from "pg"
import { isCanonicalChildWaitOutcome } from "./pg-store-expiry-child-wait-claim-call-proof.js"
import { DurableSubagentWaitError, safeSubagentWaitJson, type DurableSubagentWaitResult } from "./durable-subagent-wait-store.js"
import { markCanonicalSubagentWaitId, markCanonicalSubagentWaitTargetIds } from "./subagent-wait-structural-ids.js"
import { validateChildWaitSourceEvents } from "./child-resume-source-wait-event-validation.js"
import type { SubagentLease } from "./types.js"
export type ChildWaitSourceLifecycleQueryClient = Pick<pg.PoolClient, "query">
export type ChildWaitSourceLifecycleRow = Record<string, unknown>
type Row = ChildWaitSourceLifecycleRow
export type ChildWaitSourceLifecycleLease = Pick<SubagentLease, "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "ownerId" | "attemptCount" | "leaseExpiresAt">
export type ChildWaitSourceLifecycleState = Readonly<{ state: "unreconciled" | "waiting" | "recovered"; toolCallId: string; callItemId: string; sourceAttempt: number; resultItemId?: string }>
export type ChildWaitSourceLifecycleProvenance = Readonly<{ schemaVersion: "child-wait-source-lifecycle.v1"; userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; ownerId: string; attempt: number; stepId: string; waitId: string; toolCallId: string; callItemId: string; resultItemId: string }>
type Provenance = ChildWaitSourceLifecycleProvenance
export type ChildWaitSourceLifecycleRejectStage = "required_value" | "resume_scope" | "source_step" | "source_call_count" | "source_call_input" | "source_item_set" | "wait_record_shape"
  | "provenance_marker" | "source_receipt_missing" | "source_marker_without_result" | "source_recovered_receipt_mismatch" | "source_waiting_content" | "source_waiting_output_shape" | "source_waiting_identity" | "source_waiting_targets" | "source_waiting_matched_ids" | "source_waiting_tasks" | "source_waiting_task_ids" | "source_waiting_deadline" | "source_initial_call_shape" | "source_call_completion_state" | "source_result_completion_state" | "source_call_completion_content" | "source_result_completion_content" | "source_waiting_output_missing" | "source_event_chain" | "reconciliation" | "safe_result_shape" | "source_start_event"
type SourceLifecycleRejectStage = ChildWaitSourceLifecycleRejectStage
const LIMIT = 16_384, VERSION = "child-wait-source-lifecycle.v1"
function obj(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }
function exact(value: Row, keys: readonly string[]): boolean { const a = Object.keys(value).sort(), b = [...keys].sort(); return a.length === b.length && a.every((key, i) => key === b[i]) }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= 256 }
function strictIds(value: unknown): string[] | undefined { return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(text) && new Set(value).size === value.length ? value as string[] : undefined }
function sameIds(a: readonly string[], b: readonly string[]): boolean { const left = [...a].sort(), right = [...b].sort(); return left.length === right.length && left.every((id, i) => id === right[i]) }
function sameJson(a: unknown, b: unknown): boolean { try { return canonicalJson(a) === canonicalJson(b) } catch { return false } }
function epochMillis(value: unknown): number | undefined { const parsed = value instanceof Date ? value.getTime() : new Date(String(value)).getTime(); return Number.isFinite(parsed) ? parsed : undefined }
function reject(stage: SourceLifecycleRejectStage): never { const error = new DurableSubagentWaitError("wait_scope_error", "Child wait source lifecycle is inconsistent"); Object.defineProperty(error, "sourceLifecycleStage", { value: stage, enumerable: false }); throw error }
function required(value: unknown, stage: SourceLifecycleRejectStage = "required_value"): string { if (!text(value)) return reject(stage); return value }
function resultId(taskId: string, waitId: string, callId: string): string { const hash = createHash("sha256").update("child-wait-source-result:v1\0" + waitId + "\0" + callId).digest("hex"); return "task:" + taskId + ":item:tool-result:source-wait-recovery:" + hash }
function marker(lease: ChildWaitSourceLifecycleLease, sourceAttempt: number, stepId: string, waitId: string, callId: string, callItemId: string, resultItemId: string): ChildWaitSourceLifecycleProvenance {
  return { schemaVersion: VERSION, userId: lease.userId, sessionId: lease.sessionId, turnId: required(lease.turnId), rootTaskId: required(lease.rootTaskId),
    taskId: lease.id, ownerId: required(lease.ownerId), attempt: sourceAttempt, stepId, waitId, toolCallId: callId, callItemId, resultItemId }
}
function validMarker(value: unknown, expected: Provenance): boolean { const saved = obj(value); return exact(saved, Object.keys(expected)) && text(saved.ownerId) && sameJson({ ...saved, ownerId: expected.ownerId }, expected) }
function validOutcome(value: unknown, wait: Row, ids: readonly string[]): value is DurableSubagentWaitResult {
  const out = obj(value), savedIds = strictIds(out.taskIds)
  return !!savedIds && sameIds(savedIds, ids) && isCanonicalChildWaitOutcome(wait, value)
    && markCanonicalSubagentWaitId(out, String(wait.id))
    && markCanonicalSubagentWaitTargetIds({ targetTaskIds: savedIds }, out as DurableSubagentWaitResult, savedIds)
}
function callDetails(call: Row, wait: Row, ids: readonly string[]): { id: string; input: Row } {
  const input = obj(call.input), callIds = strictIds(input.taskIds), request = obj(obj(wait.result).request), requestIds = strictIds(request.targetTaskIds)
  const callId = required(call.toolCallId)
  const started = exact(call, ["toolCallId", "toolName", "toolVersion", "input"])
  const completed = exact(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
  if ((!started && !completed) || completed && (call.status !== "completed" || call.errorCode !== null)
    || call.toolName !== "wait_subagents" || call.toolVersion !== "1"
    || !exact(input, ["idempotencyKey", "taskIds", "mode", "timeoutMs"]) || !text(input.idempotencyKey) || input.idempotencyKey !== wait.idempotencyKey
    || !exact(request, ["targetTaskIds", "mode", "timeoutMs"]) || input.mode !== wait.mode || request.mode !== wait.mode || !Number.isSafeInteger(input.timeoutMs) || Number(input.timeoutMs) < 1
    || input.timeoutMs !== request.timeoutMs || !callIds || !sameIds(callIds, ids) || !requestIds || !sameIds(requestIds, ids)) return reject("source_call_input")
  return { id: callId, input }
}
function waitingReceiptRejectStage(result: Row | undefined, wait: Row, ids: readonly string[], callId: string): SourceLifecycleRejectStage | undefined {
  const content = obj(result?.content), output = obj(content.output), outputIds = strictIds(output.taskIds)
  const tasks = Array.isArray(output.tasks) ? output.tasks.map(obj) : [], taskIds = tasks.map(task => task.taskId)
  const matched = output.matchedTaskIds
  return !result ? "source_receipt_missing" : !exact(content, ["toolCallId", "output", "errorCode"]) || content.toolCallId !== callId || content.errorCode !== null ? "source_waiting_content"
    : !exact(output, ["waitId", "status", "taskIds", "deadlineAt", "matchedTaskIds", "tasks"]) ? "source_waiting_output_shape"
      : output.waitId !== wait.id || output.status !== "waiting" ? "source_waiting_identity"
        : !outputIds || !sameIds(outputIds, ids) ? "source_waiting_targets"
          : !Array.isArray(matched) || matched.length !== 0 ? "source_waiting_matched_ids"
            : tasks.length !== ids.length || !tasks.every(task => exact(task, ["taskId", "status", "role", "result", "failureReason"])) ? "source_waiting_tasks"
              : !taskIds.every(id => typeof id === "string") || !sameIds(taskIds as string[], ids) ? "source_waiting_task_ids"
                : !text(output.deadlineAt) || epochMillis(output.deadlineAt) === undefined || epochMillis(output.deadlineAt) !== epochMillis(wait.deadlineAt) ? "source_waiting_deadline" : undefined
}
/** Read-only exact validation used by both pre-ack and already-consumed resume paths. */
export async function inspectChildWaitSourceLifecycle(client: ChildWaitSourceLifecycleQueryClient, lease: ChildWaitSourceLifecycleLease, wait: ChildWaitSourceLifecycleRow, stepId: string, output: DurableSubagentWaitResult): Promise<ChildWaitSourceLifecycleState> {
  const waitId = required(wait.id), ids = strictIds(wait.targetTaskIds)
  if (!ids || !text(lease.ownerId) || !text(lease.rootTaskId) || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1
    || !validOutcome(output, wait, ids) || wait.stepId !== stepId || wait.parentTaskId !== lease.id
    || wait.sessionId !== lease.sessionId || wait.turnId !== lease.turnId || wait.userId !== lease.userId || !text(stepId)) return reject("resume_scope")
  const sourceStep = (await client.query<Row>("SELECT \"attempt\" FROM \"agent_steps\" WHERE \"id\" = $1 AND \"sessionId\" = $2 AND \"turnId\" = $3 AND \"taskId\" = $4 FOR SHARE",
    [stepId, lease.sessionId, lease.turnId, lease.id])).rows[0]
  const sourceAttempt = Number(sourceStep?.attempt)
  if (!sourceStep || !Number.isSafeInteger(sourceAttempt) || sourceAttempt < 1 || sourceAttempt > lease.attemptCount) return reject("source_step")
  const calls = (await client.query<Row>("SELECT \"id\", \"revision\", \"stepId\", \"taskId\", \"type\", \"phase\", \"content\", \"status\" FROM \"agent_items\" WHERE \"sessionId\" = $1 AND \"turnId\" = $2 AND \"taskId\" = $3 AND \"stepId\" = $4 AND \"type\" = 'tool_call' AND \"content\"->>'toolName' = 'wait_subagents' ORDER BY \"createdAt\" DESC, \"id\" DESC LIMIT 2 FOR SHARE", [lease.sessionId, lease.turnId, lease.id, stepId])).rows
  if (calls.length !== 1) return reject("source_call_count")
  const callItem = calls[0]!, callItemId = required(callItem.id), call = obj(callItem.content), callInfo = callDetails(call, wait, ids)
  const items = (await client.query<Row>("SELECT \"id\", \"revision\", \"stepId\", \"taskId\", \"type\", \"phase\", \"content\", \"status\" FROM \"agent_items\" WHERE \"sessionId\" = $1 AND \"turnId\" = $2 AND \"taskId\" = $3 AND \"content\"->>'toolCallId' = $4 ORDER BY \"createdAt\" DESC, \"id\" DESC LIMIT 3 FOR SHARE", [lease.sessionId, lease.turnId, lease.id, callInfo.id])).rows
  const sourceCall = items.filter(row => row.id === callItemId), results = items.filter(row => row.type === "tool_result")
  if (sourceCall.length !== 1 || items.length !== 1 + results.length || results.length > 1
    || items.some(row => row.stepId !== stepId || row.taskId !== lease.id || !["tool_call", "tool_result"].includes(String(row.type)))) return reject("source_item_set")
  const result = results[0], resultItemId = result ? required(result.id) : resultId(lease.id, waitId, callInfo.id)
  const rawWait = obj(wait.result), markerExists = Object.prototype.hasOwnProperty.call(rawWait, "sourceLifecycleRecovery")
  const savedMarker = obj(rawWait.sourceLifecycleRecovery)
  if (!exact(rawWait, markerExists ? ["request", "outcome", "sourceLifecycleRecovery"] : ["request", "outcome"])) return reject("wait_record_shape")
  const expectedMarker = marker(lease, sourceAttempt, stepId, waitId, callInfo.id, callItemId, resultItemId)
  if (markerExists && !validMarker(savedMarker, expectedMarker)) return reject("provenance_marker")
  if (markerExists && resultItemId !== resultId(lease.id, waitId, callInfo.id)) return reject("provenance_marker")
  const rawOutput = result ? obj(obj(result.content).output) : {}
  const recovered = !!result && markerExists && sameJson(rawOutput, safeSubagentWaitJson(output, LIMIT))
  const waitingFailure = waitingReceiptRejectStage(result, wait, ids, callInfo.id)
  const waiting = !markerExists && waitingFailure === undefined
  const initial = !result && !markerExists && callItem.status === "started" && Number(callItem.revision) === 0
  if (!initial && !waiting && !recovered) return reject(markerExists ? result ? "source_recovered_receipt_mismatch" : "source_marker_without_result" : waitingFailure ?? "source_receipt_missing")
  if (initial && (!exact(call, ["toolCallId", "toolName", "toolVersion", "input"]) || callItem.phase !== null)) return reject("source_initial_call_shape")
  if (!initial && (callItem.status !== "completed" || Number(callItem.revision) !== 1 || callItem.phase !== null)) return reject("source_call_completion_state")
  if (!initial && (!result || result.status !== "completed" || Number(result.revision) !== 1 || result.phase !== null)) return reject("source_result_completion_state")
  if (!initial && (!exact(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"]) || call.status !== "completed" || call.errorCode !== null || !sameJson(call.input, callInfo.input))) return reject("source_call_completion_content")
  if (!initial && (!exact(obj(result?.content), ["toolCallId", "output", "errorCode"]) || obj(result?.content).toolCallId !== callInfo.id || obj(result?.content).errorCode !== null)) return reject("source_result_completion_content")
  if (!initial && waiting && (markerExists || obj(result?.content).output === undefined)) return reject("source_waiting_output_missing")
  if (!initial && recovered && !validMarker(savedMarker, expectedMarker)) return reject("provenance_marker")
  const expectedEvents = await validateChildWaitSourceEvents({ client, lease: { ...lease, turnId: required(lease.turnId) }, wait, stepId,
    call: callItem, result, callId: callInfo.id, callItemId, resultId: resultItemId, sourceAttempt, output, initial, waiting,
    historicalWaitingAllowed: initial || recovered })
  if (!expectedEvents) return reject("source_event_chain")
  return { state: initial ? "unreconciled" : waiting ? "waiting" : "recovered", toolCallId: callInfo.id, callItemId, sourceAttempt, ...(result ? { resultItemId } : {}) }
}


export { reject as rejectChildWaitSourceLifecycle, required as requireChildWaitSourceLifecycleText, resultId as childWaitSourceLifecycleResultId, marker as childWaitSourceLifecycleMarker }
