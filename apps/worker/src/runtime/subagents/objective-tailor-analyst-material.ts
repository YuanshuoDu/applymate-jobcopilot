import { createHash } from "node:crypto"
import type pg from "pg"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { JobRecord } from "../tools/read-tools.js"
import type { ScheduledDraftAnalystProof } from "./scheduled-draft-candidate-analyst-proof.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { loadTaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import type { TaskGraphSnapshot, StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { canonicalTaskGraphJson } from "./task-graph-snapshot.js"
import { createObjectiveTailorAnalystProofReader } from "./objective-tailor-candidate.js"

const ANALYST_SOURCE_PROOF_SCHEMA = "agent-harness.v2.analyst-job-source-proof.v1"
const SHA256 = /^[a-f0-9]{64}$/
type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type BoundAnalystMaterial = Readonly<{ materialDigest: string; analystProofDigest: string }>
type ProofRow = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; attemptCount: number
  stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number; jobId: string
  proofSchemaVersion: string; materialDigest: string
}>

/** Re-read one successful Analyst jobs.get proof and its current raw Job under the same owner client. */
export async function readObjectiveTailorAnalystMaterialProof(
  client: Queryable, scope: GraphIdentityScope, node: StoredTaskGraphNode, proof: ScheduledDraftAnalystProof,
  jobId: string, lockJob = false,
): Promise<BoundAnalystMaterial | undefined> {
  if (!validRequest(scope, node, proof, jobId)) return undefined
  try {
    const attemptCount = proof.binding.attemptCount
    const receipts = await loadTaskGraphVerificationReceipts(client, { ...scope, taskId: node.taskId, attemptCount })
    const calls = matchingJobCalls(receipts, jobId), call = calls[0]!, callId = record(call?.content)?.toolCallId
    if (calls.length !== 1 || !validId(callId) || receipts.outcomes.get(callId) !== "completed") return undefined
    const result = resultForCall(receipts, call, attemptCount)
    if (!result) return undefined
    const proofResult = await client.query<ProofRow>(`SELECT "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attemptCount",
        "stepId", "toolCallId", "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest"
      FROM "agent_tool_source_proofs"
      WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
        AND "taskId" = $5 AND "attemptCount" = $6 AND "jobId" = $7
      ORDER BY "stepId", "toolCallId", "resultItemId" LIMIT 2`,
    [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, node.taskId, attemptCount, jobId])
    if (proofResult.rows.length !== 1) return undefined
    const sourceProof = validProofRow(proofResult.rows[0], scope, node, proof, jobId, call, result)
    if (!sourceProof) return undefined
    const job = await readCurrentJob(client, scope.userId, jobId, lockJob)
    if (!job) return undefined
    const materialDigest = await analystMaterialDigest(job)
    if (!materialDigest || materialDigest !== sourceProof.materialDigest) return undefined
    const analystProofDigest = sha256({
      schemaVersion: ANALYST_SOURCE_PROOF_SCHEMA,
      analyst: proof.binding,
      sourceProof: { ...sourceProof, callItemId: call.id, callItemRevision: Number(call.revision) },
    })
    return { materialDigest, analystProofDigest }
  } catch {
    return undefined
  }
}

/** Rebuild the exact completed Analyst proof by its frozen source node before checking completion. */
export async function readObjectiveTailorAnalystMaterialProofByNode(
  client: Queryable, scope: GraphIdentityScope, snapshot: TaskGraphSnapshot, tasks: LoadedGraph["tasks"],
  nodeKey: string, jobId: string, lockJob = false,
): Promise<BoundAnalystMaterial | undefined> {
  const nodes = snapshot.nodes.filter(candidate => candidate.key === nodeKey)
  if (nodes.length !== 1) return undefined
  const node = nodes[0]!
  const readProof = createObjectiveTailorAnalystProofReader(client, scope, snapshot, tasks)
  if (!readProof) return undefined
  const proof = await readProof(node)
  return proof ? readObjectiveTailorAnalystMaterialProof(client, scope, node, proof, jobId, lockJob) : undefined
}

function validRequest(scope: GraphIdentityScope, node: StoredTaskGraphNode, proof: ScheduledDraftAnalystProof, jobId: string): boolean {
  const binding = proof?.binding
  const findings = Array.isArray(proof?.result?.findings) ? proof.result.findings : undefined
  return validId(scope.userId) && validId(scope.sessionId) && validId(scope.turnId) && validId(scope.rootTaskId)
    && scope.parentTaskId === scope.rootTaskId && node.templateId === "analyst" && node.verificationDisposition === "typed"
    && validId(node.key) && validId(node.taskId) && node.taskId !== scope.rootTaskId && isCanonicalJobId(jobId)
    && binding?.nodeKey === node.key && binding.taskId === node.taskId && Number.isSafeInteger(binding.attemptCount) && binding.attemptCount >= 1
    && SHA256.test(binding.resultDigest) && SHA256.test(binding.evidenceDigest) && SHA256.test(binding.reportDigest)
    && Boolean(findings) && findings!.filter(finding => finding.jobId === jobId).length === 1
}

function matchingJobCalls(receipts: Awaited<ReturnType<typeof loadTaskGraphVerificationReceipts>>, jobId: string): Row[] {
  return receipts.items.filter(item => {
    if (item.type !== "tool_call") return false
    const content = record(item.content), input = content && record(content.input)
    return content?.toolName === "jobs.get" && input?.jobId === jobId
      && typeof content.toolCallId === "string"
  })
}

function resultForCall(receipts: Awaited<ReturnType<typeof loadTaskGraphVerificationReceipts>>, call: Row, attemptCount: number): Row | undefined {
  const content = exactRecord(call.content, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
  const input = content && exactRecord(content.input, ["jobId"])
  if (!content || !input || !validId(call.id) || !validId(content.toolCallId)) return undefined
  const matches = receipts.items.filter(item => item.type === "tool_result"
    && record(item.content)?.toolCallId === content?.toolCallId)
  const result = matches[0], resultContent = result && exactRecord(result.content, ["toolCallId", "output", "errorCode"])
  const output = resultContent && exactRecord(resultContent.output, ["job"])
  const job = output && record(output.job)
  if (matches.length !== 1 || !content || !input || !result || !resultContent || !job
    || content.toolName !== "jobs.get" || content.toolVersion !== "1" || content.status !== "completed" || content.errorCode !== null
    || resultContent.toolCallId !== content.toolCallId || resultContent.errorCode !== null || job.id !== input.jobId
    || call.status !== "completed" || result.status !== "completed" || call.stepId !== result.stepId
    || call.attempt !== attemptCount || result.attempt !== attemptCount || !validId(call.stepId)
    || !validId(result.id) || result.id === call.id
    || !validRevision(call.revision) || !validRevision(result.revision)) return undefined
  return result
}

function validProofRow(
  value: unknown, scope: GraphIdentityScope, node: StoredTaskGraphNode, proof: ScheduledDraftAnalystProof,
  jobId: string, call: Row, result: Row,
): ProofRow | undefined {
  const row = record(value)
  if (!row || row.userId !== scope.userId || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
    || row.rootTaskId !== scope.rootTaskId || row.taskId !== node.taskId || row.attemptCount !== proof.binding.attemptCount
    || row.stepId !== call.stepId || row.toolCallId !== record(call.content)?.toolCallId
    || row.resultItemId !== result.id || row.resultItemRevision !== result.revision || row.jobId !== jobId
    || row.proofSchemaVersion !== ANALYST_SOURCE_PROOF_SCHEMA || typeof row.materialDigest !== "string" || !SHA256.test(row.materialDigest)) return undefined
  return row as unknown as ProofRow
}

async function readCurrentJob(client: Queryable, userId: string, jobId: string, lock: boolean): Promise<JobRecord | undefined> {
  const result = await client.query<JobRecord>(`SELECT "id", "company", "role", "location", "status", "score", "url", "source", "salary", "description", "keywords"
    FROM "Job" WHERE "id" = $1 AND "userId" = $2${lock ? " FOR SHARE" : ""}`, [jobId, userId])
  return result.rows.length === 1 && result.rows[0]?.id === jobId ? result.rows[0] : undefined
}

async function analystMaterialDigest(job: JobRecord): Promise<string | undefined> {
  const moduleValue: unknown = await import("../tools/job-source-proof.js")
  const module = record(moduleValue), schema = module?.ANALYST_JOB_SOURCE_PROOF_SCHEMA
  const digest = module?.analystJobSourceMaterialDigest
  if (schema !== ANALYST_SOURCE_PROOF_SCHEMA || typeof digest !== "function") return undefined
  const value = (digest as (input: unknown) => unknown)(job)
  return typeof value === "string" && SHA256.test(value) ? value : undefined
}

function exactRecord(value: unknown, keys: readonly string[]): Row | undefined {
  const row = record(value), actual = row && Reflect.ownKeys(row)
  return row && actual?.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key)
    && Boolean(Object.getOwnPropertyDescriptor(row, key)?.enumerable && "value" in Object.getOwnPropertyDescriptor(row, key)!))
    ? row : undefined
}

function record(value: unknown): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const row = value as Row
    return Object.getPrototypeOf(row) === Object.prototype || Object.getPrototypeOf(row) === null ? row : undefined
  } catch { return undefined }
}

function sha256(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }
function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 }
function validRevision(value: unknown): boolean { return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 }
