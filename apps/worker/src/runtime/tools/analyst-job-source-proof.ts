import type { ExecutionOwner } from "../execution-owner.js"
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
