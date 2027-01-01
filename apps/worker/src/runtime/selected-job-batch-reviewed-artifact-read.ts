import type { PoolClient } from "pg"
import {
  parseSelectedJobBatchGraph, parseVerifiedShortlistSelectionBinding,
  SELECTED_JOB_BATCH_PREPARATION_INTENT, SELECTED_JOB_BATCH_SLOT_IDS, type SelectedJobBatchSlotId,
} from "@jobcopilot/agent-protocol"
import { parseSelectedJobBatchReviewedProof, SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
  type SelectedJobBatchReviewedProof } from "@jobcopilot/shared"
import { findCurrentDraftHeadWithClient, findReviewReceiptWithClient } from "../db/agent-artifact-repo.js"
import { isSelectedJobBatchCorrectionSuccessor, readSelectedJobBatchCorrectionPriorEvidence,
  type SelectedJobBatchArtifactVersion, type SelectedJobBatchArtifactVersionScope } from "./multi-selected-job-correction-evidence.js"
import { readSelectedJobBatchToolReceipt } from "./selected-job-batch-reviewed-tool-receipt.js"
import { hashArtifactContent } from "./subagents/artifact-adapters.js"
import { readSelectedJobSourceDigestWithClient } from "./subagents/selected-job-artifact-context.js"
import { writerArtifactReferenceFromTaskContext } from "./subagents/task-graph-dependency-context.js"
import { currentTaskGraph } from "./subagents/task-graph-pg-current-node.js"
import { loadTaskGraph } from "./subagents/task-graph-pg-state.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import type { TaskGraphArtifactProjectionReference, TaskGraphCurrentNode } from "./subagents/task-graph-command-port.js"

type Client = Pick<PoolClient, "query">
export type SelectedJobBatchReviewedArtifactScope = Readonly<{
  userId: string; sessionId: string; sourceTurnId: string; rootTaskId: string
  graphItemId: string; graphRevision: number; slotId: SelectedJobBatchSlotId
}>
type Version = SelectedJobBatchArtifactVersion & Readonly<{ toolCallId: string }>
type Context = Readonly<{ taskId: string; role: string; taskType: string; status: string; context: unknown }>
const SHA = /^sha256:[a-f0-9]{64}$/
const ID = /^[^\s\u0000-\u001f\u007f]{1,256}$/
const GOAL = "Prepare draft materials for the selected Jobs from the verified shortlist. Do not submit applications."

/** Read only: callers hold the tenant transaction, user source-material fence, and exact owner Session/Turn locks. */
export async function readSelectedJobBatchReviewedArtifactWithClient(
  client: Client, scope: SelectedJobBatchReviewedArtifactScope,
): Promise<SelectedJobBatchReviewedProof | null> {
  try {
    if (!validScope(scope)) return null
    const binding = await readBatchBinding(client, scope)
    if (!binding || binding.source.sessionId !== scope.sessionId) return null
    const slotIds = SELECTED_JOB_BATCH_SLOT_IDS.slice(0, binding.selectedJobIds.length)
    const slotIndex = slotIds.indexOf(scope.slotId), jobId = binding.selectedJobIds[slotIndex]
    if (slotIndex < 0 || !jobId) return null
    const graph = await loadTaskGraph(client, { userId: scope.userId, sessionId: scope.sessionId,
      turnId: scope.sourceTurnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId }, false)
    if (!graph.item || graph.item.id !== scope.graphItemId || graph.item.revision !== scope.graphRevision
      || !graph.snapshot || !graph.state || scope.graphItemId !== taskGraphItemId(scope.rootTaskId)) return null
    const current = currentTaskGraph(graph), chains = parseSelectedJobBatchGraph(current.nodes, slotIds)
    if (current.revision !== scope.graphRevision || !chains || chains.length !== binding.selectedJobIds.length) return null
    const chain = chains[slotIndex]
    if (!chain || chain.slotId !== scope.slotId || new Set(current.nodes.map(node => node.taskId)).size !== current.nodes.length) return null
    const sourceDigest = await readSelectedJobSourceDigestWithClient(client, scope.userId, jobId)
    if (!sourceDigest || !SHA.test(sourceDigest)) return null
    const taskIds = [chain.initial.writer.taskId, chain.initial.reviewer.taskId,
      ...(chain.correction ? [chain.correction.writer.taskId, chain.correction.reviewer.taskId] : [])]
    if (taskIds.some(id => !id)) return null
    const contexts = await readContexts(client, scope, taskIds as string[])
    if (!contexts || !validContexts(chain.initial.writer, chain.initial.reviewer, jobId, contexts)) return null
    const { writer, reviewer } = chain.effective
    if (chain.correction && !validContexts(writer, reviewer, jobId, contexts, true)) return null
    const writerProjection = writer.resultProjection, reviewProjection = reviewer.resultProjection
    if (writer.status !== "completed" || reviewer.status !== "completed" || !writer.taskId || !reviewer.taskId
      || !writerProjection || writerProjection.availability !== "available" || writerProjection.role !== "writer"
      || !reviewProjection || reviewProjection.availability !== "available" || reviewProjection.role !== "reviewer"
      || reviewProjection.reviewStatus !== "passed" || !sameRef(writerProjection.artifactRef, reviewProjection.artifactRef)
      || writerProjection.artifactRef.sourceDigest !== sourceDigest) return null
    const ref = writerProjection.artifactRef
    const head = await findCurrentDraftHeadWithClient(client, { userId: scope.userId, sessionId: scope.sessionId, jobId, artifactId: ref.artifactId })
    if (!sameRef(head, ref)) return null
    const versionScope = { userId: scope.userId, sessionId: scope.sessionId, jobId, artifactId: ref.artifactId,
      taskId: writer.taskId, version: ref.version }
    const version = await readVersion(client, versionScope)
    const review = await findReviewReceiptWithClient(client, { ...versionScope, taskId: reviewer.taskId,
      contentHash: ref.contentHash, sourceDigest, currentSourceDigest: sourceDigest, status: "passed", reviewHash: reviewProjection.reviewHash })
    if (!version || !sameRef(version, ref) || !review || !sameReview(review, { ...versionScope,
      taskId: reviewer.taskId, contentHash: ref.contentHash, sourceDigest, reviewHash: reviewProjection.reviewHash }, "passed")) return null
    if (!await readSelectedJobBatchToolReceipt(client, scope, writer.taskId, version.toolCallId, "writer", ref)
      || !await readSelectedJobBatchToolReceipt(client, scope, reviewer.taskId, review.toolCallId, "passed", ref)) return null
    if (chain.correction) {
      const correctionContext = record(contexts.get(writer.taskId)?.context)
      const dependency = record(correctionContext?.taskGraphDependencyResults), items = dependency?.items
      const priorReviewers = Array.isArray(items) ? items.map(record).filter(item => item?.role === "reviewer") : []
      if (!Array.isArray(items) || items.length !== 1 || priorReviewers.length !== 1 || priorReviewers[0]?.dependencyKey !== chain.initial.reviewer.key
        || priorReviewers[0]?.dependencyTaskId !== chain.initial.reviewer.taskId) return null
      const prior = await readSelectedJobBatchCorrectionPriorEvidence({ userId: scope.userId, sessionId: scope.sessionId, jobId,
        writer: chain.initial.writer, reviewer: chain.initial.reviewer,
        correctionWriterContext: contexts.get(writer.taskId)?.context, requireWriterDependency: true,
        readCurrentSourceDigest: id => readSelectedJobSourceDigestWithClient(client, scope.userId, id),
        readArtifactVersion: value => readVersion(client, value), readCurrentReviewReceipt: value => findReviewReceiptWithClient(client, value) })
      if (!prior || !isSelectedJobBatchCorrectionSuccessor(prior, version)) return null
      const priorVersion = await readVersion(client, { ...versionScope, taskId: prior.writerTaskId, version: prior.artifactRef.version })
      const priorScope = { ...versionScope, taskId: prior.reviewerTaskId, version: prior.artifactRef.version,
        contentHash: prior.artifactRef.contentHash, sourceDigest, currentSourceDigest: sourceDigest,
        status: "needs_revision" as const, reviewHash: prior.reviewHash }
      const priorReview = await findReviewReceiptWithClient(client, priorScope)
      if (!priorVersion || !sameRef(priorVersion, prior.artifactRef) || !priorReview || !sameReview(priorReview, priorScope, "needs_revision")
        || !await readSelectedJobBatchToolReceipt(client, scope, prior.writerTaskId, priorVersion.toolCallId, "writer", prior.artifactRef)
        || !await readSelectedJobBatchToolReceipt(client, scope, prior.reviewerTaskId, priorReview.toolCallId, "needs_revision", prior.artifactRef)) return null
    }
    if (await readSelectedJobSourceDigestWithClient(client, scope.userId, jobId) !== sourceDigest) return null
    return parseSelectedJobBatchReviewedProof({ schemaVersion: SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
      ...scope, jobId, writerTaskId: writer.taskId, reviewerTaskId: reviewer.taskId,
      reviewerToolCallId: review.toolCallId, reviewHash: review.reviewHash, ...ref })
  } catch { return null }
}

async function readBatchBinding(client: Client, scope: SelectedJobBatchReviewedArtifactScope) {
  const rows = await client.query(`SELECT turn."id", turn."sessionId", turn."userId", turn."rootTaskId", turn."input"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id"=turn."sessionId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
      AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND session."userId"=$3
      AND session."status" NOT IN ('aborted','archived') AND turn."rootTaskId"=$4
      AND turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."status"='completed'
      AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0 AND root."status"='completed'`,
  [scope.sourceTurnId, scope.sessionId, scope.userId, scope.rootTaskId])
  if (rows.rows.length !== 1) return null
  const row = rows.rows[0], input = record(row.input), intent = record(input?.intent)
  const content = input?.content, part = Array.isArray(content) && content.length === 1 ? record(content[0]) : null
  if (row.id !== scope.sourceTurnId || row.sessionId !== scope.sessionId || row.userId !== scope.userId || row.rootTaskId !== scope.rootTaskId
    || !input || !keys(input, "clientMessageId,content,goal,intent,verifiedShortlistSelection") || !boundedMessageId(input.clientMessageId)
    || input.goal !== GOAL || !part || !keys(part, "text,type") || part.type !== "text" || part.text !== GOAL
    || !intent || !keys(intent, "kind,version") || intent.kind !== SELECTED_JOB_BATCH_PREPARATION_INTENT.kind
    || intent.version !== SELECTED_JOB_BATCH_PREPARATION_INTENT.version) return null
  return parseVerifiedShortlistSelectionBinding(input.verifiedShortlistSelection)
}

async function readContexts(client: Client, scope: SelectedJobBatchReviewedArtifactScope, ids: string[]): Promise<Map<string, Context> | null> {
  if (new Set(ids).size !== ids.length) return null
  const rows = await client.query(`SELECT task."id" AS "taskId", task."role", task."taskType", task."status", task."context" FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id"=task."sessionId"
    WHERE task."id"=ANY($1::text[]) AND task."sessionId"=$2 AND task."turnId"=$3 AND task."rootTaskId"=$4
      AND task."parentTaskId"=$4 AND session."userId"=$5`, [ids, scope.sessionId, scope.sourceTurnId, scope.rootTaskId, scope.userId])
  if (rows.rows.length !== ids.length) return null
  const result = new Map<string, Context>()
  for (const row of rows.rows) {
    if (!ids.includes(row.taskId) || result.has(row.taskId)) return null
    result.set(row.taskId, row as Context)
  }
  return result.size === ids.length ? result : null
}

function validContexts(writer: TaskGraphCurrentNode, reviewer: TaskGraphCurrentNode, jobId: string,
  contexts: Map<string, Context>, correction = false): boolean {
  if (!writer.taskId || !reviewer.taskId) return false
  const w = contexts.get(writer.taskId), r = contexts.get(reviewer.taskId)
  const wc = record(w?.context), rc = record(r?.context), ws = record(wc?.selectedJobPreparation), rs = record(rc?.selectedJobPreparation)
  if (w?.role !== "writer" || w.taskType !== "cover_letter_draft" || w.status !== "completed"
    || r?.role !== "reviewer" || r.taskType !== "cover_letter_review" || r.status !== "completed" || !wc || !rc || !ws || !rs
    || !keys(ws, "jobId") || !keys(rs, "jobId") || ws.jobId !== jobId || rs.jobId !== jobId
    || !correction && Object.hasOwn(wc, "taskGraphDependencyResults")) return false
  const dependency = record(rc.taskGraphDependencyResults), items = dependency?.items
  const writerItems = Array.isArray(items) ? items.map(record).filter(item => item?.role === "writer") : []
  if (!Array.isArray(items) || items.length !== 1 || writerItems.length !== 1 || writerItems[0]?.dependencyKey !== writer.key
    || Object.hasOwn(writerItems[0]!, "dependencyTaskId")) return false
  const projection = writer.resultProjection
  return !!projection && projection.availability === "available" && projection.role === "writer"
    && sameRef(writerArtifactReferenceFromTaskContext(rc, jobId), projection.artifactRef)
}

async function readVersion(client: Client, scope: SelectedJobBatchArtifactVersionScope): Promise<Version | null> {
  const rows = await client.query(`SELECT "artifactId", "artifactType", "taskId", "version", "content", "contentHash", "sourceDigest", "previousHash", "toolCallId"
    FROM "agent_artifact_version" WHERE "userId"=$1 AND "sessionId"=$2 AND "jobId"=$3 AND "artifactId"=$4
      AND "version"=$5 AND "artifactType"='cover_letter' AND "taskId"=$6 LIMIT 2`,
  [scope.userId, scope.sessionId, scope.jobId, scope.artifactId, scope.version, scope.taskId])
  if (rows.rows.length !== 1) return null
  const row = rows.rows[0]
  if (row.artifactId !== scope.artifactId || row.artifactType !== "cover_letter" || row.taskId !== scope.taskId || row.version !== scope.version
    || typeof row.content !== "string" || !row.content.trim() || row.content.length > 20_000 || hashArtifactContent(row.content) !== row.contentHash
    || typeof row.sourceDigest !== "string" || !SHA.test(row.sourceDigest) || !toolId(row.toolCallId)
    || !(row.previousHash === null || typeof row.previousHash === "string" && SHA.test(row.previousHash))) return null
  return { artifactId: row.artifactId, artifactType: row.artifactType, taskId: row.taskId, version: row.version,
    contentHash: row.contentHash, sourceDigest: row.sourceDigest, previousHash: row.previousHash, toolCallId: row.toolCallId }
}

function sameReview(value: Record<string, unknown>, expected: Record<string, unknown>, status: string): boolean {
  return ["userId", "sessionId", "jobId", "artifactId", "version", "taskId", "contentHash", "sourceDigest", "reviewHash"]
    .every(key => value[key] === expected[key]) && value.currentSourceDigest === expected.sourceDigest && value.status === status && toolId(value.toolCallId)
}
function sameRef(value: unknown, ref: TaskGraphArtifactProjectionReference): boolean {
  const row = record(value)
  return !!row && row.artifactId === ref.artifactId && row.version === ref.version
    && row.contentHash === ref.contentHash && row.sourceDigest === ref.sourceDigest
}
function validScope(value: unknown): value is SelectedJobBatchReviewedArtifactScope {
  const row = record(value)
  return !!row && keys(row, "graphItemId,graphRevision,rootTaskId,sessionId,slotId,sourceTurnId,userId")
    && [row.userId, row.sessionId, row.sourceTurnId, row.rootTaskId, row.graphItemId].every(id)
    && Number.isSafeInteger(row.graphRevision) && Number(row.graphRevision) > 0
    && SELECTED_JOB_BATCH_SLOT_IDS.some(slot => slot === row.slotId)
}
function id(value: unknown): value is string { return typeof value === "string" && ID.test(value) }
function boundedMessageId(value: unknown): value is string { return typeof value === "string" && /^[!-~]{1,128}$/.test(value) }
function toolId(value: unknown): value is string { return typeof value === "string" && value.length <= 256 && value.trim().length > 0 }
function keys(row: Record<string, unknown>, expected: string): boolean { return Object.keys(row).sort().join(",") === expected }
function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") { try { value = JSON.parse(value) as unknown } catch { return null } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const proto = Object.getPrototypeOf(value), descriptors = Object.getOwnPropertyDescriptors(value)
    if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).some(key => typeof key !== "string"
      || !descriptors[key]?.enumerable || !("value" in descriptors[key]!))) return null
    return value as Record<string, unknown>
  } catch { return null }
}
