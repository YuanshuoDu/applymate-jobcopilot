import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import {
  MAX_TOOL_RESULT_BYTES, verifyToolResultSanitization,
  type ToolResultReferenceRecord,
} from "../tools/tool-result-reference-types.js"
import { SCOUT_JOB_SOURCE_PROOF_SCHEMA } from "../tools/job-source-proof.js"
import { isCanonicalJobId, redactJobReadOutput } from "../tools/job-read-output-redaction.js"
import type { CanonicalToolSourceName } from "../tools/tool-result-reference-types.js"
import type { TaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"

type Row = Record<string, unknown>
type Queryable = Pick<pg.PoolClient, "query">
export type SponsorshipCandidate = Readonly<{ jobId: string; source: string; url: string | null }>
export type SponsorshipReceipt = Readonly<{
  call: Row; result: Row; callContent: Row; resultContent: Row; outcome: "completed" | "failed"
}>
export type VerifiedSponsorshipSource = Readonly<{ job: Row; materialDigest: string }>
const JOB_KEYS = ["company", "description", "id", "keywords", "location", "role", "salary", "score", "source", "status", "url"] as const
const TOOL_RESULT_REF = /^tool-result-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256 = /^[a-f0-9]{64}$/
const JOBS_GET_TOOL = "jobs.get" as CanonicalToolSourceName

function record(value: unknown): Row | undefined {
  if (typeof value === "string") { try { return record(JSON.parse(value) as unknown) } catch { return undefined } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : undefined } catch { return undefined }
}

export function exactSponsorshipRecord(value: unknown, keys: readonly string[]): Row | undefined {
  const row = record(value)
  if (!row) return undefined
  try {
    const ownKeys = Reflect.ownKeys(row)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return undefined
    return keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(row, key)
      return Object.hasOwn(row, key) && !!descriptor?.enumerable && "value" in descriptor
    }) ? row : undefined
  } catch { return undefined }
}

export function sponsorshipReceiptPairs(receipts: TaskGraphVerificationReceipts, candidates: readonly SponsorshipCandidate[]): Map<string, SponsorshipReceipt[]> {
  const candidateIds = new Set(candidates.map(item => item.jobId)), results = new Map<string, Row>()
  for (const item of receipts.items) {
    if (item.type !== "tool_result") continue
    const content = record(item.content)
    if (content && typeof content.toolCallId === "string" && content.toolCallId.trim()) results.set(content.toolCallId, item)
  }
  const byJob = new Map<string, SponsorshipReceipt[]>()
  for (const item of receipts.items) {
    if (item.type !== "tool_call") continue
    const callContent = record(item.content), callId = callContent?.toolCallId
    if (!callContent || typeof callId !== "string" || !callId.trim() || callContent.toolName !== "jobs.get") continue
    const input = exactSponsorshipRecord(callContent.input, ["jobId"]), jobId = input?.jobId
    if (typeof jobId !== "string" || !candidateIds.has(jobId)) continue
    const result = results.get(callId), resultContent = result && record(result.content), outcome = receipts.outcomes.get(callId)
    const list = byJob.get(jobId) ?? []
    if (!result || !resultContent || (outcome !== "completed" && outcome !== "failed")) {
      list.push({ call: item, result: result ?? {}, callContent, resultContent: resultContent ?? {}, outcome: "failed" })
    } else list.push({ call: item, result, callContent, resultContent, outcome })
    byJob.set(jobId, list)
  }
  return byJob
}

export function archivedSponsorshipJobGetByteCount(output: unknown): number | null {
  const ref = exactSponsorshipRecord(output, ["$ref", "sizeBytes", "sha256"])
  if (!ref || typeof ref.$ref !== "string" || !TOOL_RESULT_REF.test(ref.$ref)
    || !Number.isSafeInteger(ref.sizeBytes) || (ref.sizeBytes as number) <= 0 || (ref.sizeBytes as number) > MAX_TOOL_RESULT_BYTES
    || typeof ref.sha256 !== "string" || !SHA256.test(ref.sha256)) return null
  return ref.sizeBytes as number
}

function exactJob(value: unknown, jobId: string): Row | null {
  const job = exactSponsorshipRecord(value, JOB_KEYS)
  if (!job || !isCanonicalJobId(job.id) || job.id !== jobId
    || typeof job.company !== "string" || typeof job.role !== "string" || typeof job.status !== "string"
    || job.score !== null && !Number.isSafeInteger(job.score)) return null
  for (const key of ["description", "keywords", "location", "salary", "source", "url"] as const) {
    if (job[key] !== null && typeof job[key] !== "string") return null
  }
  return job
}

function publicInlineJob(output: unknown, jobId: string): Row | null {
  const envelope = exactSponsorshipRecord(output, ["job"]), job = envelope && exactJob(envelope.job, jobId)
  if (!job) return null
  try { return canonicalJson(redactJobReadOutput(JOBS_GET_TOOL, output)) === canonicalJson(output) ? job : null }
  catch { return null }
}

function archiveJob(row: Row, scope: TaskGraphVerificationScope, jobId: string, output: Row): Row | null {
  const archiveBytes = archivedSponsorshipJobGetByteCount(output)
  if (archiveBytes === null || output.$ref !== row.archiveId || output.sizeBytes !== row.archiveByteCount || output.sha256 !== row.archiveSha256
    || row.archiveUserId !== scope.userId || row.archiveSessionId !== scope.sessionId || row.archiveTurnId !== scope.turnId
    || row.archiveTaskId !== scope.taskId || row.archiveStepId !== row.proofStepId || row.archiveToolCallId !== row.toolCallId
    || row.archiveByteCount !== archiveBytes || row.archiveSha256 !== output.sha256
    || typeof row.archiveSanitizedJson !== "object" || row.archiveSanitizedJson === null
    || !Number.isSafeInteger(row.archiveByteCount) || (row.archiveByteCount as number) > MAX_TOOL_RESULT_BYTES
    || typeof row.archiveSha256 !== "string" || !SHA256.test(row.archiveSha256)) return null
  const reference: ToolResultReferenceRecord = {
    id: String(row.archiveId), userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    stepId: String(row.archiveStepId), taskId: scope.taskId, toolCallId: String(row.archiveToolCallId),
    sanitizedJson: row.archiveSanitizedJson as ToolResultReferenceRecord["sanitizedJson"],
    sha256: row.archiveSha256, byteCount: row.archiveByteCount as number,
    createdAt: new Date(0), updatedAt: new Date(0),
  }
  try {
    const sanitized = verifyToolResultSanitization(reference, JOBS_GET_TOOL, scope.attemptCount, "task")
    const envelope = exactSponsorshipRecord(sanitized, ["job"])
    return envelope ? exactJob(envelope.job, jobId) : null
  } catch { return null }
}

/** Rebinds the private digest to the already-verified current-attempt call/result/event occurrence. */
export async function readSponsorshipSourceProofWithClient(
  client: Queryable, scope: TaskGraphVerificationScope, jobId: string, receipt: SponsorshipReceipt,
): Promise<VerifiedSponsorshipSource | null> {
  const call = receipt.callContent, result = receipt.resultContent
  const callInput = exactSponsorshipRecord(call.input, ["jobId"]), output = result.output
  if (receipt.outcome !== "completed" || !exactSponsorshipRecord(call, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
    || !exactSponsorshipRecord(result, ["toolCallId", "output", "errorCode"]) || call.toolName !== "jobs.get" || call.toolVersion !== "1"
    || call.status !== "completed" || call.errorCode !== null || result.errorCode !== null || callInput?.jobId !== jobId
    || result.toolCallId !== call.toolCallId || !receipt.call.id || !receipt.result.id || !receipt.call.stepId
    || !Number.isSafeInteger(receipt.call.revision) || !Number.isSafeInteger(receipt.result.revision)) return null
  const inline = exactSponsorshipRecord(output, ["job"])
  const archiveBytes = archivedSponsorshipJobGetByteCount(output)
  if (!inline && archiveBytes === null) return null
  const query = await client.query<Row>(`SELECT proof."userId", proof."sessionId", proof."turnId", proof."rootTaskId", proof."taskId", proof."attemptCount",
      proof."stepId" AS "proofStepId", proof."toolCallId", proof."resultItemId" AS "proofResultItemId",
      proof."resultItemRevision" AS "proofResultItemRevision", proof."jobId", proof."proofSchemaVersion", proof."materialDigest",
      call."id" AS "callItemId", call."revision" AS "callItemRevision", call."content" AS "callContent",
      result."id" AS "resultItemId", result."revision" AS "resultItemRevision", result."content" AS "resultContent",
      archive."id" AS "archiveId", archive."userId" AS "archiveUserId", archive."sessionId" AS "archiveSessionId", archive."turnId" AS "archiveTurnId",
      archive."taskId" AS "archiveTaskId", archive."stepId" AS "archiveStepId", archive."toolCallId" AS "archiveToolCallId",
      archive."sanitizedJson" AS "archiveSanitizedJson", archive."sha256" AS "archiveSha256", archive."byteCount" AS "archiveByteCount",
      completion."id" AS "completionEventId", completion."actor" AS "completionEventActor",
      completion."correlationId" AS "completionEventCorrelationId", completion."idempotencyKey" AS "completionEventIdempotencyKey",
      completion."payload" AS "completionEventPayload"
    FROM "agent_tool_source_proofs" AS proof
    JOIN "agent_sessions" AS session ON session."id" = proof."sessionId" AND session."userId" = proof."userId"
    JOIN "agent_turns" AS turn ON turn."id" = proof."turnId" AND turn."sessionId" = proof."sessionId" AND turn."userId" = proof."userId" AND turn."rootTaskId" = proof."rootTaskId"
    JOIN "sub_agent_tasks" AS task ON task."id" = proof."taskId" AND task."sessionId" = proof."sessionId" AND task."turnId" = proof."turnId"
      AND task."rootTaskId" = proof."rootTaskId" AND task."parentTaskId" = $5 AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."status" = 'completed' AND task."attemptCount" = proof."attemptCount"
    JOIN "sub_agent_tasks" AS root_task ON root_task."id" = proof."rootTaskId" AND root_task."sessionId" = proof."sessionId"
      AND root_task."turnId" = proof."turnId" AND root_task."rootTaskId" = root_task."id" AND root_task."parentTaskId" IS NULL
      AND root_task."role" = 'orchestrator' AND root_task."taskType" = 'root'
    JOIN "agent_steps" AS step ON step."id" = proof."stepId" AND step."sessionId" = proof."sessionId" AND step."turnId" = proof."turnId"
      AND step."taskId" = proof."taskId" AND step."attempt" = proof."attemptCount"
    JOIN "agent_items" AS call ON call."id" = $8 AND call."sessionId" = proof."sessionId" AND call."turnId" = proof."turnId"
      AND call."taskId" = proof."taskId" AND call."stepId" = proof."stepId" AND call."type" = 'tool_call' AND call."status" = 'completed'
      AND call."phase" IS NULL AND call."revision" = $9 AND call."content"->>'toolCallId' = proof."toolCallId"
    JOIN "agent_items" AS result ON result."id" = proof."resultItemId" AND result."sessionId" = proof."sessionId" AND result."turnId" = proof."turnId"
      AND result."taskId" = proof."taskId" AND result."stepId" = proof."stepId" AND result."type" = 'tool_result' AND result."status" = 'completed'
      AND result."phase" IS NULL AND result."revision" = proof."resultItemRevision" AND result."content"->>'toolCallId' = proof."toolCallId"
    JOIN "Job" AS job ON job."id" = proof."jobId" AND job."userId" = proof."userId"
    LEFT JOIN "agent_tool_result_references" AS archive ON archive."id" = result."content"->'output'->>'$ref'
      AND archive."userId" = proof."userId" AND archive."sessionId" = proof."sessionId" AND archive."turnId" = proof."turnId"
      AND archive."taskId" = proof."taskId" AND archive."stepId" = proof."stepId" AND archive."toolCallId" = proof."toolCallId"
    LEFT JOIN LATERAL (
      SELECT event."id", event."actor", event."correlationId", event."idempotencyKey", event."payload"
      FROM "agent_events" AS event
      JOIN "agent_sessions" AS event_session ON event_session."id" = event."sessionId" AND event_session."userId" = $1
      JOIN "agent_turns" AS event_turn ON event_turn."id" = event."turnId" AND event_turn."sessionId" = event."sessionId" AND event_turn."userId" = $1
      WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."taskId" = $6 AND event."itemId" = result."id"
        AND event."type" = 'item.completed'
      ORDER BY event."sequence" ASC LIMIT 2
    ) AS completion ON TRUE
    WHERE proof."userId" = $1 AND proof."sessionId" = $2 AND proof."turnId" = $3 AND proof."rootTaskId" = $4
      AND proof."taskId" = $6 AND proof."attemptCount" = $7 AND proof."stepId" = $10 AND proof."toolCallId" = $11
      AND proof."resultItemId" = $12 AND proof."resultItemRevision" = $13 AND proof."jobId" = $14
      AND session."id" = $2 AND turn."id" = $3 AND task."id" = $6 AND root_task."id" = $4
    LIMIT 2`, [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.taskId,
    scope.attemptCount, receipt.call.id, receipt.call.revision, receipt.call.stepId, call.toolCallId, receipt.result.id,
    receipt.result.revision, jobId])
  if (query.rows.length !== 1) return null
  const row = query.rows[0]!, digest = row.materialDigest
  if (row.userId !== scope.userId || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId || row.rootTaskId !== scope.rootTaskId
    || row.taskId !== scope.taskId || Number(row.attemptCount) !== scope.attemptCount || row.proofStepId !== receipt.call.stepId
    || row.toolCallId !== call.toolCallId || row.callItemId !== receipt.call.id || Number(row.callItemRevision) !== Number(receipt.call.revision)
    || row.proofResultItemId !== receipt.result.id || Number(row.proofResultItemRevision) !== Number(receipt.result.revision)
    || row.resultItemId !== receipt.result.id || Number(row.resultItemRevision) !== Number(receipt.result.revision) || row.jobId !== jobId
    || row.proofSchemaVersion !== SCOUT_JOB_SOURCE_PROOF_SCHEMA || typeof digest !== "string" || !SHA256.test(digest)) return null
  const storedCall = record(row.callContent), storedResult = record(row.resultContent)
  if (!storedCall || !storedResult || canonicalJson(storedCall) !== canonicalJson(call) || canonicalJson(storedResult) !== canonicalJson(result)) return null
  const completionPayload = record(row.completionEventPayload), expectedIdempotencyKey = `task:${scope.taskId}:event:tool-result-completed:${call.toolCallId}:${receipt.result.id}:${receipt.result.revision}`
  if (typeof row.completionEventId !== "string" || row.completionEventActor !== "subagent"
    || row.completionEventCorrelationId !== receipt.result.id || row.completionEventIdempotencyKey !== expectedIdempotencyKey
    || !completionPayload || !exactSponsorshipRecord(completionPayload, ["itemId", "status", "content"])
    || completionPayload.itemId !== receipt.result.id || completionPayload.status !== "completed"
    || canonicalJson(completionPayload.content) !== canonicalJson(result)) return null
  const job = inline ? publicInlineJob(output, jobId) : archiveJob(row, scope, jobId, record(output)!)
  return job ? { job, materialDigest: digest } : null
}
