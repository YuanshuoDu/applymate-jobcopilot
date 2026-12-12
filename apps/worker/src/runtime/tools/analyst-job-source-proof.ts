import type { ExecutionOwner, ExecutionOwnerFence } from "../execution-owner.js"
import { turnEngineOwnerConflict, type TurnEngineQueryClient, type TurnEngineRow } from "../turns/turn-engine-owner-sql.js"
import { resolveProductionAgentFlags } from "../production-agent-flags.js"
import { ANALYST_JOB_SOURCE_PROOF_SCHEMA, analystJobSourceMaterialDigest, type ScoutJobSourceProofCall } from "./job-source-proof.js"
import {
  bindScoutJobSourceProof,
  captureScoutJobSourceProof,
  consumeScoutJobSourceProof,
  rememberScoutJobSourceRequest,
  type ScoutJobSourceProofDraft,
} from "./job-source-proof.js"
import { isCanonicalJobId } from "./job-read-output-redaction.js"

export type AnalystJobSourceProofDraft = Readonly<{
  schemaVersion: typeof ANALYST_JOB_SOURCE_PROOF_SCHEMA
  jobId: string
  materialDigest: string
}>
export type TaskJobSourceProofDraft = ScoutJobSourceProofDraft | AnalystJobSourceProofDraft
type CallBinding = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; stepId: string
  toolCallId: string; ownerId: string; attemptCount: number
}>
type OwnerResolver = (context: { sessionId: string; turnId: string; stepId: string; taskId?: string; rootTaskId?: string; toolCallId?: string }) => ExecutionOwner
const requested = new WeakMap<object, Readonly<{ jobId: string; binding: CallBinding }>>()
const captured = new WeakMap<object, Readonly<{ call: object; binding: CallBinding }>>()
const resultProofs = new WeakMap<object, Readonly<{ binding: CallBinding; proof: AnalystJobSourceProofDraft }>>()

function wavesEnabled(): boolean {
  const flags = resolveProductionAgentFlags() as ReturnType<typeof resolveProductionAgentFlags>
    & { readonly objectiveTailorWavesEnabled?: boolean }
  return flags.objectiveTailorWavesEnabled === true
}

export function objectiveTailorWavesSourceProofWritesEnabled(): boolean { return wavesEnabled() }

/** Detects a successful jobs.get result that must carry the private Analyst proof. */
export async function requiresObjectiveAnalystJobSourceProofWithClient(
  client: TurnEngineQueryClient, owner: ExecutionOwnerFence, resultItemId: string, analystProofPresent = false,
): Promise<boolean> {
  if (owner.kind !== "task") return false
  const result = await client.query<TurnEngineRow>(`SELECT turn."source", turn."executionMode", turn."input", turn."budgetSnapshot",
    task."role", task."taskType", task."expectedOutputSchema", root_task."parentTaskId", root_task."role" AS "rootRole",
    root_task."taskType" AS "rootTaskType", root_task."rootTaskId" AS "rootTaskRootId", root_task."status" AS "rootStatus",
    result_item."type" AS "resultType", result_item."content" AS "resultContent", call_item."content" AS "callContent"
    FROM "agent_turns" AS turn
    JOIN "sub_agent_tasks" AS task ON task."id" = $5 AND task."sessionId" = turn."sessionId"
      AND task."turnId" = turn."id" AND task."rootTaskId" = $4
    LEFT JOIN "sub_agent_tasks" AS root_task ON root_task."id" = $4 AND root_task."sessionId" = turn."sessionId"
      AND root_task."turnId" = turn."id" AND root_task."rootTaskId" = root_task."id"
    JOIN "agent_items" AS result_item ON result_item."id" = $6 AND result_item."sessionId" = turn."sessionId"
      AND result_item."turnId" = turn."id" AND result_item."taskId" = task."id"
    LEFT JOIN "agent_items" AS call_item ON result_item."type" = 'tool_result' AND call_item."sessionId" = result_item."sessionId"
      AND call_item."turnId" = result_item."turnId" AND call_item."taskId" = result_item."taskId"
      AND call_item."stepId" = result_item."stepId" AND call_item."type" = 'tool_call'
      AND call_item."content"->>'toolCallId' = result_item."content"->>'toolCallId'
    WHERE turn."id" = $3 AND turn."sessionId" = $2 AND turn."userId" = $1 AND turn."rootTaskId" = $4
      AND (task."role" = 'analyst' OR task."taskType" = 'job_analysis' OR task."expectedOutputSchema"->>'role' = 'analyst' OR $7::boolean)
    LIMIT 2`, [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.taskId, resultItemId, analystProofPresent])
  if (result.rows.length === 0) {
    if (analystProofPresent) throw turnEngineOwnerConflict("Analyst Job source proof scope")
    return false
  }
  const row = result.rows[0]!, taskSchemaRecord = plainRecord(row.expectedOutputSchema)
  const analystTask = row.role === "analyst" || row.taskType === "job_analysis" || taskSchemaRecord?.role === "analyst"
  const budget = plainRecord(row.budgetSnapshot)
  const profileMarked = Boolean(budget && Object.hasOwn(budget, "objectiveTailorProfile"))
  if (result.rows.length > 1) {
    const failedResult = result.rows.every(candidate => {
      const content = exactRecord(candidate.resultContent, ["toolCallId", "output", "errorCode"])
      return content && typeof content.errorCode === "string" && content.errorCode.length > 0
    })
    const unrelatedCalls = result.rows.every(candidate => {
      const call = exactRecord(candidate.callContent, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
      return call && call.toolName !== "jobs.get"
    })
    if (failedResult || unrelatedCalls) return false
    if (profileMarked && (analystTask || analystProofPresent)) throw turnEngineOwnerConflict("Analyst Job source proof call ambiguity")
    return false
  }
  if (row.resultType !== "tool_result" || (!analystTask && !analystProofPresent) || !profileMarked) return false
  const resultContent = exactRecord(row.resultContent, ["toolCallId", "output", "errorCode"])
  if (!resultContent || !validId(resultContent.toolCallId)) throw turnEngineOwnerConflict("Analyst Job source proof result")
  if (typeof resultContent.errorCode === "string" && resultContent.errorCode.length > 0) return false
  if (resultContent.errorCode !== null) throw turnEngineOwnerConflict("Analyst Job source proof result")
  const callContent = exactRecord(row.callContent, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
  if (!callContent || callContent.toolCallId !== resultContent.toolCallId) throw turnEngineOwnerConflict("Analyst Job source proof call")
  if (callContent.toolName !== "jobs.get") return false
  const profile = exactRecord(budget, ["limits", "objectiveTailorProfile"])
  const limits = profile && (exactRecord(profile.limits, ["maxSteps"]) ?? exactRecord(profile.limits, ["maxSteps", "maxOutputTokens"]))
  const validTokens = limits && (!Object.hasOwn(limits, "maxOutputTokens") || typeof limits.maxOutputTokens === "number"
    && Number.isSafeInteger(limits.maxOutputTokens) && limits.maxOutputTokens >= 0 && limits.maxOutputTokens <= 2_147_483_647)
  if (!profile || profile.objectiveTailorProfile !== "agent-harness.v2.objective-tailor-execution-budget.v1"
    || limits?.maxSteps !== 96 || !validTokens) throw turnEngineOwnerConflict("Analyst Job source proof profile")
  const intent = plainRecord(row.input)?.intent
  const intentRecord = exactRecord(intent, ["kind", "version"])
  if (row.source !== "user" || row.executionMode !== "canonical_task_graph"
    || intentRecord?.kind !== "objective_task_graph_execution" || intentRecord.version !== 1
    || row.parentTaskId !== null || row.rootRole !== "orchestrator" || row.rootTaskType !== "root"
    || row.rootTaskRootId !== owner.rootTaskId || ["completed", "failed", "interrupted", "cancelled", "closed"].includes(String(row.rootStatus))) {
    throw turnEngineOwnerConflict("Analyst Job source proof Objective scope")
  }
  if (!analystTask) throw turnEngineOwnerConflict("Analyst Job source proof task")
  const closedTaskSchema = exactRecord(row.expectedOutputSchema, ["schemaVersion", "role"])
  if (callContent.toolVersion !== "1" || callContent.status !== "completed" || callContent.errorCode !== null
    || !isCanonicalJobId(exactRecord(callContent.input, ["jobId"])?.jobId)
    || row.role !== "analyst" || row.taskType !== "job_analysis"
    || closedTaskSchema?.schemaVersion !== "agent-harness.v2.subagent.result" || closedTaskSchema.role !== "analyst") {
    throw turnEngineOwnerConflict("Analyst Job source proof task")
  }
  return true
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null }
  catch { return null }
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const row = plainRecord(value)
  if (!row) return null
  try {
    const ownKeys = Reflect.ownKeys(row)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(row, key); if (!descriptor?.enumerable || !("value" in descriptor)) return null }
    return row
  } catch { return null }
}

function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 }

function resolvedBinding(call: ScoutJobSourceProofCall, resolver?: OwnerResolver): CallBinding | null {
  const userId = call.scope?.userId
  if (!wavesEnabled() || call.toolName !== "jobs.get" || call.toolVersion !== "1" || call.actorRole !== "subagent"
    || !validId(userId) || !validId(call.id) || !validId(call.sessionId) || !validId(call.turnId)
    || !validId(call.stepId) || !validId(call.taskId) || !validId(call.rootTaskId) || call.taskId === call.rootTaskId || !resolver) return null
  let owner: ExecutionOwner
  try { owner = resolver({ sessionId: call.sessionId, turnId: call.turnId, stepId: call.stepId, taskId: call.taskId, rootTaskId: call.rootTaskId, toolCallId: call.id }) }
  catch { return null }
  if (owner.kind !== "task") return null
  const lease = owner.lease
  if (lease.role !== "analyst" || lease.taskType !== "job_analysis" || lease.status !== "running"
    || lease.interruptRequestedAt !== null || lease.signal.aborted || !validId(lease.ownerId) || lease.leaseOwner !== lease.ownerId
    || lease.userId !== userId || lease.sessionId !== call.sessionId || lease.turnId !== call.turnId
    || lease.rootTaskId !== call.rootTaskId || lease.id !== call.taskId
    || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1) return null
  return { userId, sessionId: call.sessionId, turnId: call.turnId, rootTaskId: call.rootTaskId, taskId: call.taskId,
    stepId: call.stepId, toolCallId: call.id, ownerId: lease.ownerId, attemptCount: lease.attemptCount }
}

function executionBinding(call: ScoutJobSourceProofCall): CallBinding | null {
  const userId = call.scope?.userId
  if (!wavesEnabled() || call.toolName !== "jobs.get" || call.toolVersion !== "1" || call.actorRole !== "subagent"
    || !validId(userId) || !validId(call.id) || !validId(call.sessionId) || !validId(call.turnId) || !validId(call.stepId)
    || !validId(call.taskId) || !validId(call.rootTaskId) || call.taskId === call.rootTaskId
    || !validId(call.ownerId) || !Number.isSafeInteger(call.attemptCount) || call.attemptCount! < 1) return null
  return { userId, sessionId: call.sessionId, turnId: call.turnId, rootTaskId: call.rootTaskId, taskId: call.taskId,
    stepId: call.stepId, toolCallId: call.id, ownerId: call.ownerId!, attemptCount: call.attemptCount! }
}

function sameBinding(left: CallBinding, right: CallBinding): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && left.taskId === right.taskId && left.stepId === right.stepId
    && left.toolCallId === right.toolCallId && left.ownerId === right.ownerId && left.attemptCount === right.attemptCount
}

function requestedJobId(input: unknown): string | null {
  const row = exactRecord(input, ["jobId"])
  return row && isCanonicalJobId(row.jobId) ? row.jobId : null
}

export function rememberAnalystJobSourceRequest(call: ScoutJobSourceProofCall, input: unknown, resolver?: OwnerResolver): void {
  const binding = resolvedBinding(call, resolver)
  if (!binding) return
  const jobId = requestedJobId(input)
  if (jobId) requested.set(call, { jobId, binding })
}

export function captureAnalystJobSourceProof(call: ScoutJobSourceProofCall, output: unknown, resolver?: OwnerResolver): AnalystJobSourceProofDraft | null {
  const request = requested.get(call)
  if (!request) return null
  requested.delete(call)
  const binding = resolvedBinding(call, resolver)
  if (!request || !binding || !sameBinding(binding, request.binding)) return null
  const envelope = exactRecord(output, ["job"]), job = envelope && plainRecord(envelope.job)
  if (!job || job.id !== request.jobId) return null
  const materialDigest = analystJobSourceMaterialDigest(job)
  if (!materialDigest) return null
  const proof = Object.freeze({ schemaVersion: ANALYST_JOB_SOURCE_PROOF_SCHEMA, jobId: request.jobId, materialDigest })
  captured.set(proof, { call, binding })
  return proof
}

function safeResultMatches(output: unknown, jobId: string): output is object {
  const row = plainRecord(output)
  if (!row) return false
  const inline = exactRecord(row, ["job"])
  if (inline) return plainRecord(inline.job)?.id === jobId
  const reference = exactRecord(row, ["$ref", "sizeBytes", "sha256"])
  return Boolean(reference && validId(reference.$ref) && Number.isSafeInteger(reference.sizeBytes)
    && Number(reference.sizeBytes) > 0 && typeof reference.sha256 === "string" && /^[a-f0-9]{64}$/.test(reference.sha256))
}

export function bindAnalystJobSourceProof(output: unknown, call: ScoutJobSourceProofCall, proof: AnalystJobSourceProofDraft): void {
  const entry = captured.get(proof)
  if (!entry || entry.call !== call || proof.schemaVersion !== ANALYST_JOB_SOURCE_PROOF_SCHEMA || !isCanonicalJobId(proof.jobId)
    || !/^[a-f0-9]{64}$/.test(proof.materialDigest) || !safeResultMatches(output, proof.jobId)) return
  captured.delete(proof)
  resultProofs.set(output, { binding: entry.binding, proof })
}

export function consumeAnalystJobSourceProof(output: unknown, call: ScoutJobSourceProofCall): AnalystJobSourceProofDraft | null {
  const expected = executionBinding(call)
  if (!expected) return null
  const row = plainRecord(output), entry = row && resultProofs.get(row)
  if (!row || !entry) return null
  resultProofs.delete(row)
  return sameBinding(entry.binding, expected) ? entry.proof : null
}

export function rememberTaskJobSourceRequest(call: ScoutJobSourceProofCall, input: unknown, resolver?: OwnerResolver): void {
  rememberScoutJobSourceRequest(call, input, resolver)
  rememberAnalystJobSourceRequest(call, input, resolver)
}

export function captureTaskJobSourceProof(call: ScoutJobSourceProofCall, output: unknown, resolver?: OwnerResolver): TaskJobSourceProofDraft | null {
  return captureAnalystJobSourceProof(call, output, resolver) ?? captureScoutJobSourceProof(call, output, resolver)
}

export function bindTaskJobSourceProof(output: unknown, call: ScoutJobSourceProofCall, proof: TaskJobSourceProofDraft): void {
  if (proof.schemaVersion === ANALYST_JOB_SOURCE_PROOF_SCHEMA) bindAnalystJobSourceProof(output, call, proof)
  else bindScoutJobSourceProof(output, call, proof)
}

export function consumeTaskJobSourceProof(output: unknown, call: ScoutJobSourceProofCall): TaskJobSourceProofDraft | null {
  return consumeScoutJobSourceProof(output, call) ?? consumeAnalystJobSourceProof(output, call)
}
