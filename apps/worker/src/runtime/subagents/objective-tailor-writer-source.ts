import type pg from "pg"
import { AgentArtifactRepositoryError, insertAgentArtifactBaseWithClient, type AgentArtifactTaskFence } from "../../db/agent-artifact-repo.js"
import { artifactTaskFenceIsCurrent, artifactTaskLeaseIsLive } from "../../db/agent-artifact-repo-helpers.js"
import { withFencedArtifactWriteTransaction } from "../../db/agent-artifact-write-transaction.js"
import type { ArtifactToolStore } from "../tools/artifact-tools.js"
import { hashArtifactContent } from "./artifact-adapters.js"
import { canonicalTaskGraphJson } from "./task-graph-snapshot.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import { loadSelectedJobArtifactContext, type CoverLetterBaseReference, type SelectedJobArtifactContextBundle } from "./selected-job-artifact-context.js"
import { readCurrentObjectiveTailorBinding } from "./objective-tailor-current-binding.js"
import { parseObjectiveTailorCandidateWitness, type ObjectiveTailorCandidateWitness } from "./objective-tailor-witness.js"
import { readCurrentScheduledDraftJobMaterialDigest, scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { lockSubagentSession, lockSubagentTurn, SubagentTurnUnavailableError } from "./pg-store-create.js"
import { SubagentLeaseError, type SubagentLease } from "./types.js"
import type { SelectedJobArtifactContextForChild } from "./scheduled-draft-writer-source.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>

export async function resolveObjectiveTailorCoverLetterBase(
  pool: pg.Pool, store: Pick<ArtifactToolStore, "listForUser">, lease: SubagentLease, jobId: string,
): Promise<CoverLetterBaseReference> {
  const { userId, sessionId, turnId, rootTaskId, parentTaskId, id: taskId, ownerId: leaseOwner, attemptCount } = lease
  if (!turnId || lease.role !== "writer" || lease.taskType !== "cover_letter_draft" || lease.signal.aborted) throw baseTaskFenced()
  const fence: AgentArtifactTaskFence = { userId, sessionId, turnId, rootTaskId, parentTaskId, taskId, leaseOwner, attemptCount }
  try {
    const existing = (await store.listForUser(userId, jobId)).find(record =>
      record.type === "cover_letter" && record.lifecycle === "base" && record.id.length > 0 && record.hash.length > 0)
    return await withFencedArtifactWriteTransaction(pool, userId, jobId, async client => {
      // Stop takes the Session lock before writing the Turn.
      await lockSubagentSession(client, fence)
      await lockSubagentTurn(client, fence)
      if (lease.signal.aborted) throw baseTaskFenced()
      if (existing) {
        if (!await artifactTaskFenceIsCurrent(client, fence, jobId) || !await artifactTaskLeaseIsLive(client, fence)) throw baseTaskFenced()
        return { artifactId: existing.id, baseHash: existing.hash }
      }
      const id = `cover-letter-base:${hashArtifactContent({ userId, jobId }).slice(7)}`
      const content = { kind: "cover_letter_base", jobId }, hash = hashArtifactContent(content)
      const base = await insertAgentArtifactBaseWithClient(client, {
        id, userId, jobId, artifactType: "cover_letter", content, hash, constraintHash: hash, provenanceRefs: [id], evidenceRefs: [id],
      }, fence)
      if (lease.signal.aborted) throw baseTaskFenced()
      return { artifactId: base.id, baseHash: base.hash }
    })
  } catch (error: unknown) {
    if (error instanceof SubagentLeaseError || error instanceof SubagentTurnUnavailableError
      || error instanceof AgentArtifactRepositoryError && error.code === "task_fence_denied"
      || error instanceof Error && error.message === "Session is unavailable") throw baseTaskFenced()
    throw new Error("cover_letter_base_unavailable")
  }
}

function baseTaskFenced(): SubagentLeaseError {
  return new SubagentLeaseError("lost", "objective_tailor_base_task_fenced")
}

/** Resolve only the witnessed pair's exact current Job source for its running child lease. */
export async function loadObjectiveTailorChildSource(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph, lease: SubagentLease,
): Promise<SelectedJobArtifactContextForChild | undefined> {
  if (!validLease(lease, scope)) return undefined
  const taskType = lease.role === "writer" ? "cover_letter_draft" : "cover_letter_review"
  const row = await readLiveChild(client, scope, lease, taskType)
  if (!row || !rowMatchesLease(row, scope, lease, taskType)) return undefined
  const binding = await readCurrentObjectiveTailorBinding(client, scope, loaded)
  const taskId = lease.role === "writer" ? binding.status === "bound" && binding.writerTaskId
    : binding.status === "bound" && binding.reviewerTaskId
  if (binding.status !== "bound" || taskId !== lease.id) return undefined
  const jobId = binding.witness.candidate.jobId
  if (!matchesContext(row.context, lease.context, binding.witness, jobId)) return undefined
  let source: SelectedJobArtifactContextBundle
  try { source = await loadSelectedJobArtifactContext(client, scope.userId, jobId) }
  catch { return undefined }
  const jobs = source.transientSources.filter(item => item.sourceRef === `job:${jobId}`)
  if (source.preparation.jobId !== jobId || jobs.length !== 1
    || record(jobs[0]?.content)?.id !== jobId
    || scheduledDraftJobMaterialDigest(jobs[0]?.content) !== binding.witness.candidate.materialDigest) return undefined
  if (lease.role === "reviewer") return { context: source }
  const assertCurrentDraftMaterial = async (current: Queryable, userId: string, currentJobId: string): Promise<boolean> => {
    if (userId !== scope.userId || currentJobId !== jobId) return false
    return await readCurrentScheduledDraftJobMaterialDigest(current, scope.userId, jobId) === binding.witness.candidate.materialDigest
  }
  return { context: source, assertCurrentDraftMaterial }
}

async function readLiveChild(client: Queryable, scope: GraphIdentityScope, lease: SubagentLease, taskType: string): Promise<Row | undefined> {
  const result = await client.query(`WITH live AS MATERIALIZED (SELECT clock_timestamp() AS "at")
    SELECT task."id", session."userId" AS "userId", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId",
      task."role", task."taskType", task."status", task."attemptCount", task."leaseOwner", task."interruptRequestedAt", task."context"
    FROM live JOIN "agent_sessions" AS session ON session."id" = $1 AND session."userId" = $2 AND ${RUNNABLE_SESSION}
    JOIN "agent_turns" AS turn ON turn."id" = $3 AND turn."sessionId" = session."id" AND turn."userId" = session."userId"
      AND turn."rootTaskId" = $4 AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
      AND turn."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled')
    JOIN "sub_agent_tasks" AS root ON root."id" = $4 AND root."sessionId" = session."id" AND root."turnId" = turn."id"
      AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
      AND root."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed') AND root."interruptRequestedAt" IS NULL
    JOIN "sub_agent_tasks" AS task ON task."id" = $5 AND task."sessionId" = session."id"
      AND task."turnId" = turn."id" AND task."rootTaskId" = $4
      AND task."parentTaskId" = $6 AND task."role" = $7 AND task."taskType" = $8
      AND task."status" = 'running' AND task."attemptCount" = $9 AND task."leaseOwner" = $10
      AND task."interruptRequestedAt" IS NULL AND task."leaseExpiresAt" > live."at"`,
  [scope.sessionId, scope.userId, scope.turnId, scope.rootTaskId, lease.id, scope.parentTaskId,
    lease.role, taskType, lease.attemptCount, lease.ownerId])
  return result.rows.length === 1 ? result.rows[0] as Row : undefined
}

function validLease(lease: SubagentLease, scope: GraphIdentityScope): boolean {
  return (lease.role === "writer" && lease.taskType === "cover_letter_draft"
      || lease.role === "reviewer" && lease.taskType === "cover_letter_review")
    && lease.status === "running" && lease.interruptRequestedAt === null && !lease.signal.aborted
    && lease.userId === scope.userId && lease.sessionId === scope.sessionId && lease.turnId === scope.turnId
    && lease.rootTaskId === scope.rootTaskId && lease.parentTaskId === scope.parentTaskId
    && typeof lease.ownerId === "string" && lease.ownerId.trim().length > 0 && lease.leaseOwner === lease.ownerId
    && Number.isSafeInteger(lease.attemptCount) && lease.attemptCount > 0
    && lease.leaseExpiresAt instanceof Date && Number.isFinite(lease.leaseExpiresAt.getTime())
}

function rowMatchesLease(row: Row, scope: GraphIdentityScope, lease: SubagentLease, taskType: string): boolean {
  return row.id === lease.id && row.userId === scope.userId && row.sessionId === scope.sessionId && row.turnId === scope.turnId
    && row.rootTaskId === scope.rootTaskId && row.parentTaskId === scope.parentTaskId && row.role === lease.role
    && row.taskType === taskType && row.status === "running" && row.attemptCount === lease.attemptCount
    && row.leaseOwner === lease.ownerId && row.interruptRequestedAt === null
}

function matchesContext(rowValue: unknown, leaseValue: unknown, witness: ObjectiveTailorCandidateWitness, jobId: string): boolean {
  const row = record(rowValue), lease = record(leaseValue)
  if (!row || !lease || canonicalTaskGraphJson(row) !== canonicalTaskGraphJson(lease)) return false
  const rowWitness = parseObjectiveTailorCandidateWitness(row.objectiveTailorCandidateWitness)
  const selection = record(row.selectedJobPreparation)
  return row.objectiveTailorCandidateMode === true && rowWitness !== undefined
    && canonicalTaskGraphJson(rowWitness) === canonicalTaskGraphJson(witness)
    && selection !== undefined && Object.keys(selection).length === 1 && selection.jobId === jobId
}

function record(value: unknown): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const row = value as Row, keys = Reflect.ownKeys(row)
    return (Object.getPrototypeOf(row) === Object.prototype || Object.getPrototypeOf(row) === null)
      && keys.every(key => typeof key === "string" && Object.getOwnPropertyDescriptor(row, key)?.enumerable
        && "value" in Object.getOwnPropertyDescriptor(row, key)!) ? row : undefined
  } catch { return undefined }
}
