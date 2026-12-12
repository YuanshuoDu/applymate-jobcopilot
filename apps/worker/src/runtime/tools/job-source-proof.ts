import { createHash } from "node:crypto"

import type { ExecutionOwner } from "../execution-owner.js"
import { canonicalTaskGraphJson } from "../subagents/task-graph-snapshot.js"
import { isCanonicalJobId } from "./job-read-output-redaction.js"

export const SCOUT_JOB_SOURCE_PROOF_SCHEMA = "agent-harness.v2.scout-job-source-proof.v1" as const
export const ANALYST_JOB_SOURCE_PROOF_SCHEMA = "agent-harness.v2.analyst-job-source-proof.v1" as const
const JOB_KEYS = ["company", "description", "id", "keywords", "location", "role", "salary", "score", "source", "status", "url"] as const

export type ScoutJobSourceProofDraft = Readonly<{
  schemaVersion: typeof SCOUT_JOB_SOURCE_PROOF_SCHEMA
  jobId: string
  materialDigest: string
}>

export type ScoutJobSourceProofCall = Readonly<{
  id: string
  toolName: string
  toolVersion: string
  scope?: Readonly<{ userId?: string }>
  sessionId: string
  turnId: string
  stepId: string
  taskId?: string
  rootTaskId?: string
  actorRole?: string
  ownerId?: string
  attemptCount?: number
}>

type CallBinding = Readonly<{
  userId: string
  sessionId: string
  turnId: string
  rootTaskId: string
  taskId: string
  stepId: string
  toolCallId: string
  toolName: "jobs.get"
  toolVersion: "1"
  ownerId: string
  attemptCount: number
}>

type OwnerResolver = (context: { sessionId: string; turnId: string; stepId: string; taskId?: string; rootTaskId?: string; toolCallId?: string }) => ExecutionOwner
const requestedJobIds = new WeakMap<object, Readonly<{ jobId: string; binding: CallBinding }>>()
const capturedProofBindings = new WeakMap<object, Readonly<{ call: object; binding: CallBinding }>>()
const resultProofs = new WeakMap<object, Readonly<{ binding: CallBinding; proof: ScoutJobSourceProofDraft }>>()

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
  } catch { return null }
}

function exactDataRecord(value: unknown, expected: readonly string[]): Record<string, unknown> | null {
  const row = plainRecord(value)
  if (!row) return null
  try {
    const keys = Reflect.ownKeys(row)
    if (keys.length !== expected.length || keys.some(key => typeof key !== "string" || !expected.includes(key))) return null
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(row, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return null
    }
    return row
  } catch { return null }
}

function baseBinding(call: ScoutJobSourceProofCall): Omit<CallBinding, "ownerId" | "attemptCount"> | null {
  const userId = call.scope?.userId
  const taskId = call.taskId, rootTaskId = call.rootTaskId
  if (call.toolName !== "jobs.get" || call.toolVersion !== "1" || call.actorRole !== "subagent"
    || typeof userId !== "string" || !userId.trim() || userId.trim() !== userId
    || !validId(call.id) || !validId(call.sessionId) || !validId(call.turnId) || !validId(call.stepId)
    || !validId(taskId) || !validId(rootTaskId) || taskId === rootTaskId) return null
  return { userId, sessionId: call.sessionId, turnId: call.turnId, rootTaskId, taskId, stepId: call.stepId,
    toolCallId: call.id, toolName: "jobs.get", toolVersion: "1" }
}

function resolvedBinding(call: ScoutJobSourceProofCall, resolver?: OwnerResolver): CallBinding | null {
  const base = baseBinding(call)
  if (!base || !resolver) return null
  let owner: ExecutionOwner
  try { owner = resolver({ sessionId: call.sessionId, turnId: call.turnId, stepId: call.stepId, taskId: call.taskId, rootTaskId: call.rootTaskId, toolCallId: call.id }) }
  catch { return null }
  if (owner.kind !== "task") return null
  const lease = owner.lease
  if (lease.role !== "scout" || lease.taskType !== "job_discovery" || lease.status !== "running"
    || lease.interruptRequestedAt !== null || lease.signal.aborted || !validId(lease.ownerId) || lease.leaseOwner !== lease.ownerId
    || lease.userId !== base.userId || lease.sessionId !== base.sessionId || lease.turnId !== base.turnId
    || lease.rootTaskId !== base.rootTaskId || lease.id !== base.taskId
    || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1) return null
  return { ...base, ownerId: lease.ownerId, attemptCount: lease.attemptCount }
}

function executionBinding(call: ScoutJobSourceProofCall): CallBinding | null {
  const base = baseBinding(call)
  return base && validId(call.ownerId) && Number.isSafeInteger(call.attemptCount) && call.attemptCount! > 0
    ? { ...base, ownerId: call.ownerId!, attemptCount: call.attemptCount! } : null
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0
}

function requestedJobId(input: unknown): string | null {
  const row = exactDataRecord(input, ["jobId"])
  return row && isCanonicalJobId(row.jobId) ? row.jobId : null
}

function validJobRecord(value: unknown): Record<string, unknown> | null {
  const row = exactDataRecord(value, JOB_KEYS)
  if (!row || !isCanonicalJobId(row.id) || typeof row.company !== "string" || typeof row.role !== "string"
    || typeof row.status !== "string" || row.score !== null && !Number.isSafeInteger(row.score)) return null
  for (const key of ["description", "keywords", "location", "salary", "source", "url"] as const) {
    if (row[key] !== null && typeof row[key] !== "string") return null
  }
  return row
}

function stableJobMaterial(value: unknown): Record<string, unknown> | null {
  const row = validJobRecord(value)
  if (!row) return null
  return {
    id: row.id, company: row.company, description: row.description, keywords: row.keywords,
    location: row.location, role: row.role, salary: row.salary, source: row.source, url: row.url,
  }
}

function materialDigest(schemaVersion: string, value: unknown): string | null {
  const material = stableJobMaterial(value)
  if (!material) return null
  try {
    const encoded = canonicalTaskGraphJson(material)
    return createHash("sha256").update(`${schemaVersion}\0${encoded}`, "utf8").digest("hex")
  } catch { return null }
}

/** Hashes the exact stable source fields used by the scheduled Draft material projection, before redaction. */
export function jobSourceMaterialDigest(value: unknown): string | null {
  return materialDigest(SCOUT_JOB_SOURCE_PROOF_SCHEMA, value)
}

/** Hashes the same nine raw Job fields under the distinct Objective Analyst proof domain. */
export function analystJobSourceMaterialDigest(value: unknown): string | null {
  return materialDigest(ANALYST_JOB_SOURCE_PROOF_SCHEMA, value)
}

/** Remember only the request Job ID from the exact runtime-owned Scout jobs.get call object. */
export function rememberScoutJobSourceRequest(call: ScoutJobSourceProofCall, input: unknown, resolver?: OwnerResolver): void {
  const callBinding = resolvedBinding(call, resolver)
  if (!callBinding) return
  const jobId = requestedJobId(input)
  if (jobId) requestedJobIds.set(call, { jobId, binding: callBinding })
}

/** Capture the private digest before lifecycle redaction, consuming the one matching started request. */
export function captureScoutJobSourceProof(call: ScoutJobSourceProofCall, output: unknown, resolver?: OwnerResolver): ScoutJobSourceProofDraft | null {
  const request = requestedJobIds.get(call)
  requestedJobIds.delete(call)
  const callBinding = resolvedBinding(call, resolver)
  if (!callBinding || !request || !sameBinding(callBinding, request.binding)) return null
  const envelope = exactDataRecord(output, ["job"])
  const job = envelope && validJobRecord(envelope.job)
  if (!job || job.id !== request.jobId) return null
  const materialDigest = jobSourceMaterialDigest(job)
  if (!materialDigest) return null
  const proof = Object.freeze({ schemaVersion: SCOUT_JOB_SOURCE_PROOF_SCHEMA, jobId: job.id, materialDigest })
  capturedProofBindings.set(proof, { call, binding: callBinding })
  return proof
}

function safeResultMatches(output: unknown, jobId: string): output is object {
  const row = plainRecord(output)
  if (!row) return false
  const inline = exactDataRecord(row, ["job"])
  if (inline) {
    const job = plainRecord(inline.job)
    return Boolean(job && job.id === jobId)
  }
  const reference = exactDataRecord(row, ["$ref", "sizeBytes", "sha256"])
  return Boolean(reference && typeof reference.$ref === "string" && reference.$ref.length > 0
    && Number.isSafeInteger(reference.sizeBytes) && (reference.sizeBytes as number) > 0
    && typeof reference.sha256 === "string" && /^[a-f0-9]{64}$/.test(reference.sha256))
}

/** Keep the proof out of JSON by associating it with only the exact returned inline value or archive reference. */
export function bindScoutJobSourceProof(output: unknown, call: ScoutJobSourceProofCall, proof: ScoutJobSourceProofDraft): void {
  const captured = capturedProofBindings.get(proof)
  if (!captured || captured.call !== call || proof.schemaVersion !== SCOUT_JOB_SOURCE_PROOF_SCHEMA || !isCanonicalJobId(proof.jobId)
    || !/^[a-f0-9]{64}$/.test(proof.materialDigest) || !safeResultMatches(output, proof.jobId)) return
  capturedProofBindings.delete(proof)
  resultProofs.set(output, { binding: captured.binding, proof })
}

function sameBinding(left: CallBinding, right: CallBinding): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && left.taskId === right.taskId && left.stepId === right.stepId
    && left.toolCallId === right.toolCallId && left.toolName === right.toolName && left.toolVersion === right.toolVersion
    && left.ownerId === right.ownerId && left.attemptCount === right.attemptCount
}

/** Consume once and only for the exact same runtime-owned Scout call binding. */
export function consumeScoutJobSourceProof(output: unknown, call: ScoutJobSourceProofCall): ScoutJobSourceProofDraft | null {
  const expected = executionBinding(call)
  if (!expected) return null
  const row = plainRecord(output)
  if (!row) return null
  const entry = resultProofs.get(row)
  if (!entry) return null
  resultProofs.delete(row)
  return sameBinding(entry.binding, expected) ? entry.proof : null
}
