import { canonicalJson } from "@jobcopilot/shared"
import type pg from "pg"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import { MAX_TOOL_RESULT_BYTES, prepareToolResultJson, type CanonicalToolSourceName } from "../tools/tool-result-reference-types.js"
import { parseDurableDiscoveryReference } from "./child-durable-discovery.js"
import { proveNormallyConsumedWaitStep, type ChildWaitResumeLease } from "./child-resume-consumed-wait.js"
import type { TaskGraphReplayReceipt } from "./task-graph-pg-event-validation.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type ArchiveRequest = Readonly<{
  ref: string; byteCount: number; sha256: string; stepId: string; callId: string; jobId: string
}>
const JOBS_GET = "jobs.get" as CanonicalToolSourceName

export function isTypedScoutJobGetArchiveNode(node: StoredTaskGraphNode | undefined): boolean {
  return node?.templateId === "scout" && node.verificationDisposition === "typed"
    && node.verification?.role === "scout" && node.repairOf === undefined && node.nativeDelegation === undefined
}

export function isScoutJobGetArchiveTask(task: Readonly<{ role: unknown; taskType?: unknown; allowedActions?: unknown }>,
  hasPrivateSelectionContext: boolean | undefined): boolean {
  return task.role === "scout" && task.taskType === "job_discovery" && hasPrivateSelectionContext === false
    && Array.isArray(task.allowedActions) && task.allowedActions.includes("jobs.get")
}

export function hasScoutArchivePrivateSelectionContext(context: unknown): boolean {
  const value = record(context)
  return value !== undefined && ["selectedJobPreparation", "coverLetterBase", "writerReviewFeedback"].some(key => Object.hasOwn(value, key))
}

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

function invalidArchive(): Error { return new Error("task_graph_verification_archive_invalid") }

function collectRequests(
  items: readonly Row[], outcomes: ReadonlyMap<string, "completed" | "failed">,
  replays: readonly TaskGraphReplayReceipt[], budget: number,
): Map<string, ArchiveRequest> {
  const outputs = new Map(items.filter(item => item.type === "tool_result").map(item => {
    const result = item.content as Row
    return [result.toolCallId, result.output] as const
  }))
  const replayedCalls = new Set(replays.map(receipt => receipt.currentCallId))
  const requests = new Map<string, ArchiveRequest>()
  for (const item of items) {
    if (item.type !== "tool_call") continue
    const call = item.content as Row, callId = String(call.toolCallId)
    if (call.toolName !== JOBS_GET || outcomes.get(callId) !== "completed") continue
    const reference = parseDurableDiscoveryReference(outputs.get(callId))
    if (!reference) continue
    const input = record(call.input)
    if (call.toolVersion !== "1" || replayedCalls.has(callId) || !input || !Object.hasOwn(input, "jobId")
      || Object.keys(input).length !== 1 || !isCanonicalJobId(input.jobId) || typeof item.stepId !== "string"
      || reference.byteCount > MAX_TOOL_RESULT_BYTES) throw invalidArchive()
    if (requests.has(reference.ref)) throw new Error("task_graph_verification_archive_ambiguous")
    budget -= reference.byteCount
    if (budget < 0) throw new Error("task_graph_verification_archive_limit")
    requests.set(reference.ref, { ...reference, stepId: item.stepId, callId, jobId: input.jobId })
  }
  return requests
}

/** Rebind only current Scout archives from already validated call/result pairs and terminal tool events. */
export async function readTaskGraphScoutJobGetArchives(
  client: Queryable, scope: TaskGraphVerificationScope, items: readonly Row[],
  outcomes: ReadonlyMap<string, "completed" | "failed">, replays: readonly TaskGraphReplayReceipt[], budget: number,
  ownerLease?: ChildWaitResumeLease,
): Promise<ReadonlyMap<string, Row>> {
  const requests = collectRequests(items, outcomes, replays, budget)
  const outputs = new Map<string, Row>()
  if (requests.size === 0) return outputs
  if (ownerLease && (ownerLease.id !== scope.taskId || ownerLease.userId !== scope.userId || ownerLease.sessionId !== scope.sessionId
    || ownerLease.turnId !== scope.turnId || ownerLease.rootTaskId !== scope.rootTaskId || ownerLease.attemptCount !== scope.attemptCount
    || !ownerLease.ownerId.trim() || !(ownerLease.leaseExpiresAt instanceof Date) || !Number.isFinite(ownerLease.leaseExpiresAt.getTime()))) throw invalidArchive()
  const bindings = [...requests.values()].map(({ ref, stepId, callId, byteCount, sha256 }) => ({ ref, stepId, callId, byteCount, sha256 }))
  const result = await client.query<Row>(`SELECT archive."id", archive."userId", archive."sessionId", archive."turnId",
      archive."taskId", archive."stepId", archive."toolCallId", archive."sanitizedJson", archive."sha256", archive."byteCount",
      task."rootTaskId", task."parentTaskId", task."status" AS "taskStatus", task."leaseOwner", task."leaseExpiresAt",
      task."leaseExpiresAt" > clock_timestamp() AS "leaseActive", step."attempt", step."status" AS "stepStatus"
    FROM jsonb_to_recordset($8::jsonb) AS expected(ref text, "stepId" text, "callId" text, "byteCount" integer, sha256 text)
    JOIN "agent_tool_result_references" AS archive ON archive."id" = expected.ref AND archive."stepId" = expected."stepId"
      AND archive."toolCallId" = expected."callId" AND archive."sha256" = expected.sha256 AND archive."byteCount" = expected."byteCount"
    JOIN "agent_steps" AS step ON step."id" = archive."stepId" AND step."sessionId" = archive."sessionId"
      AND step."turnId" = archive."turnId" AND step."taskId" = archive."taskId"
    JOIN "sub_agent_tasks" AS task ON task."id" = step."taskId" AND task."sessionId" = step."sessionId" AND task."turnId" = step."turnId"
    JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = step."sessionId"
    WHERE archive."taskId" = $1 AND archive."sessionId" = $2 AND archive."turnId" = $3
      AND task."rootTaskId" = $4 AND turn."rootTaskId" = $4 AND task."parentTaskId" = $5
      AND archive."userId" = $6 AND session."userId" = $6 AND turn."userId" = $6
      AND step."attempt" = $7 AND task."attemptCount" = $7
      AND (step."status" = 'completed' OR (step."status" = 'waiting_for_tool' AND $10::text IS NOT NULL
        AND task."status" = 'running' AND task."leaseOwner" = $10
        AND date_trunc('milliseconds', task."leaseExpiresAt") = date_trunc('milliseconds', $11::timestamptz)
        AND task."leaseExpiresAt" > clock_timestamp() AND task."interruptRequestedAt" IS NULL))
      AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND octet_length(archive."sanitizedJson"::text) <= expected."byteCount" * 2
    LIMIT $9`,
  [scope.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.userId, scope.attemptCount,
    JSON.stringify(bindings), requests.size + 1, ownerLease?.ownerId ?? null, ownerLease?.leaseExpiresAt ?? null])
  // PostgreSQL's JSONB text adds separators to the compact canonical encoding. The SQL bound keeps
  // corrupt values from being transferred on the strength of the byte count declared in their reference.
  if (result.rows.length > requests.size) throw new Error("task_graph_verification_archive_ambiguous")
  if (result.rows.length !== requests.size) throw invalidArchive()
  const provenWaitSteps = new Set<string>()
  for (const row of result.rows) {
    const request = typeof row.id === "string" ? requests.get(row.id) : undefined
    if (!request || row.userId !== scope.userId || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
      || row.taskId !== scope.taskId || row.rootTaskId !== scope.rootTaskId || row.parentTaskId !== scope.parentTaskId
      || row.attempt !== scope.attemptCount || row.stepId !== request.stepId || row.toolCallId !== request.callId
      || row.byteCount !== request.byteCount || row.sha256 !== request.sha256) throw invalidArchive()
    if (row.stepStatus === "waiting_for_tool") {
      if (!ownerLease || row.taskStatus !== "running" || row.leaseOwner !== ownerLease.ownerId || row.leaseActive !== true
        || !(row.leaseExpiresAt instanceof Date) || row.leaseExpiresAt.getTime() !== ownerLease.leaseExpiresAt.getTime()) throw invalidArchive()
      if (!provenWaitSteps.has(request.stepId)) {
        const proof = await proveNormallyConsumedWaitStep(client, ownerLease, request.stepId)
        if (!proof || proof.schemaVersion !== "agent-harness.v2.child-consumed-wait-step-proof.v1"
          || !proof.waitId.trim() || proof.stepId !== request.stepId || proof.attempt !== scope.attemptCount
          || !proof.toolCallId.trim() || !proof.sourceResultItemId.trim() || proof.sourceResultItemId.startsWith("recovered-wait-result:")
          || (proof.outcomeStatus !== "ready" && proof.outcomeStatus !== "timed_out")
          || !proof.continuationStepId.trim() || !Number.isSafeInteger(proof.continuationOrdinal) || proof.continuationOrdinal < 1) throw invalidArchive()
        provenWaitSteps.add(request.stepId)
      }
    } else if (row.stepStatus !== "completed") throw invalidArchive()
    if (outputs.has(request.callId)) throw new Error("task_graph_verification_archive_ambiguous")
    const prepared = prepareToolResultJson(row.sanitizedJson, JOBS_GET, scope.taskId, scope.attemptCount, "task")
    if (prepared.bytes !== request.byteCount || prepared.sha256 !== request.sha256
      || prepared.encoded !== canonicalJson(row.sanitizedJson)) throw invalidArchive()
    const job = record(record(prepared.value)?.job)
    if (!job || job.id !== request.jobId) throw invalidArchive()
    outputs.set(request.callId, { job: { id: job.id, source: job.source, location: job.location } })
  }
  return outputs
}
