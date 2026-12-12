import type pg from "pg"
import { OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE, OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, SELECTED_JOB_BATCH_SLOT_IDS,
  parseObjectiveVerifiedShortlistReceipt, type ObjectiveVerifiedShortlistAuthority,
  type ObjectiveVerifiedShortlistReceipt, type VerifiedShortlistSourceIdentity } from "@jobcopilot/agent-protocol"
import { hashContent } from "@jobcopilot/shared"

import { isTaskGraphTerminal } from "../planning/task-graph-transition-rules.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import { createPostgresReadToolDataSource } from "../tools/read-data-source.js"
import type { JobRecord } from "../tools/read-tools.js"
import { hasScheduledDraftMembershipRequirement, readScheduledDraftAnalystProof } from "./scheduled-draft-candidate-analyst-proof.js"
import { scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport } from "./task-graph-command-port.js"
import {
  TASK_GRAPH_FINAL_SOURCE_MANIFEST_SCHEMA,
  TASK_GRAPH_FINAL_SOURCE_MANIFEST_HISTORY_SCHEMA,
  TASK_GRAPH_FINAL_SOURCE_MANIFEST_RETIREMENT_SCHEMA,
} from "./task-graph-final-source-manifest.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./task-graph-final-summary-binding.js"
import { loadTaskGraph, type GraphIdentityScope, type LoadedGraph } from "./task-graph-pg-state.js"
import type { AtomicTurnCompletionInput } from "../turns/turn-engine-types.js"

type Client = Pick<pg.PoolClient, "query">
type Candidate = ObjectiveVerifiedShortlistReceipt["candidates"][number]
type JobMaterial = Omit<JobRecord, "status" | "score">
type TerminalEvidence = { terminalEventId: string; finalItemId: string; finalContent: unknown }
type VerifiedGraph = { scope: GraphIdentityScope; graph: LoadedGraph; analystIndexes: readonly number[]; authority: ObjectiveVerifiedShortlistAuthority }
type Finding = { jobId: string; score: number; observedMaterial: string; analyst: Candidate["analyst"] }
const MAX_SOURCE_NODES = 8
const MAX_ANALYST_FINDINGS = 512

/** Called after the existing atomic writer has proved and saved the exact terminal receipt. */
export async function buildCompletedObjectiveShortlist(
  client: Client, scope: GraphIdentityScope, terminal: AtomicTurnCompletionInput, terminalEventId: string,
): Promise<ObjectiveVerifiedShortlistReceipt | null> {
  const binding = terminal[TASK_GRAPH_FINAL_SUMMARY_BINDING]
  if (!binding?.graphItemId || binding.rootTaskId !== scope.rootTaskId || !binding.members?.length) return null
  const { graphItemId, graphRevision, members } = binding

  return withVerifiedReads(client, async observed => {
    const source = { sessionId: scope.sessionId, sourceTurnId: scope.turnId, rootTaskId: scope.rootTaskId,
      graphItemId, graphRevision }
    const graph = await readVerifiedGraph(observed, scope.userId, source, {
      terminalEventId, finalItemId: terminal.finalItemId, finalContent: terminal.finalContent,
    })
    if (!graph || graph.graph.snapshot?.nodes.length !== members.length
      || !members.every((member, index) => {
        const node = graph.graph.snapshot?.nodes[index]
        return member.nodeIndex === index && node?.key === member.nodeKey
          && node.taskId === member.taskId && node.templateId === member.role
      }) || graph.analystIndexes.some(index => members[index]?.kind !== "business"
        || members[index]?.taskStatus !== "completed")) return null
    const candidates = await deriveCandidates(observed, graph)
    return parseObjectiveVerifiedShortlistReceipt({ schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, authority: graph.authority, candidates }, graph.authority)
  })
}

/** Reads the original terminal chain and independently reconstructs the exact shortlist on the batch's tenant client. */
export async function readCompletedObjectiveShortlist(
  client: Client, userId: string, source: VerifiedShortlistSourceIdentity,
): Promise<ObjectiveVerifiedShortlistReceipt | null> {
  return withVerifiedReads(client, async observed => {
    const row = await readTerminalAuthority(observed, userId, source)
    if (!row) return null
    const graph = await readVerifiedGraph(observed, userId, source, row)
    if (!graph) return null
    const receipt = parseObjectiveVerifiedShortlistReceipt(row.payload, graph.authority)
    if (!receipt) return null
    const current = await deriveCandidates(observed, graph)
    return current && hashContent(current) === hashContent(receipt.candidates) ? receipt : null
  })
}

/** A skipped row cannot authorize a slot. The caller retains row locks through its transaction. */
export async function lockCurrentObjectiveShortlistJobMaterial(
  client: Client, userId: string, selected: readonly Pick<Candidate, "jobId" | "materialDigest">[],
): Promise<boolean> {
  const ids = selected.map(({ jobId }) => jobId)
  if (ids.length < 2 || ids.length > SELECTED_JOB_BATCH_SLOT_IDS.length || new Set(ids).size !== ids.length) return false
  const { rows } = await client.query<JobMaterial>(
    `SELECT "id", "company", "role", "location", "url", "source", "salary", "description", "keywords"
     FROM "Job" WHERE "userId" = $1 AND "id" = ANY($2::text[])
     ORDER BY "id" COLLATE "C" FOR SHARE SKIP LOCKED`, [userId, ids],
  )
  const locked = new Map(rows.map(row => [row.id, row]))
  return rows.length === ids.length && locked.size === ids.length && selected.every(({ jobId, materialDigest }) => {
    const job = locked.get(jobId)
    return job !== undefined && jobMaterialDigest(job) === materialDigest
  })
}

async function readVerifiedGraph(client: Client, userId: string, source: VerifiedShortlistSourceIdentity,
  terminal: TerminalEvidence): Promise<VerifiedGraph | null> {
  const scope = { userId, sessionId: source.sessionId, turnId: source.sourceTurnId,
    rootTaskId: source.rootTaskId, parentTaskId: source.rootTaskId }
  let graph: LoadedGraph
  try { graph = await loadTaskGraph(client, scope, false) }
  catch (error) {
    if (error instanceof Error && /^task_graph_[a-z_]+$/.test(error.message)) return null
    throw error
  }
  const { item, snapshot, state, tasks } = graph
  if (graph.discoveryTurnEligibility !== "ordinary" || graph.rootTaskId !== scope.rootTaskId
    || !item || item.id !== source.graphItemId || item.revision !== source.graphRevision || state?.revision !== item.revision
    || !snapshot || snapshot.nodes.length < 2 || snapshot.nodes.length > MAX_SOURCE_NODES
    || tasks.size !== snapshot.nodes.length || state.nodes.length !== tasks.size) return null

  const evidence = []
  for (const [index, node] of snapshot.nodes.entries()) {
    const task = tasks.get(node.taskId), current = state.nodes[index]
    if ((node.templateId !== "scout" && node.templateId !== "analyst")
      || !task || task.id !== node.taskId || task.role !== node.templateId
      || current?.taskId !== node.taskId || current.status !== task.status || !isTaskGraphTerminal(current.status) || current.key !== node.key
      || !Number.isSafeInteger(task.attemptCount) || task.attemptCount! < 0) return null
    const { id, attemptCount, role, taskType, status, failureReason, result, allowedActions, expectedOutputSchema } = task
    evidence.push({ id, attemptCount, role, taskType, status, failureReason, result, allowedActions, expectedOutputSchema })
  }

  const analystIndexes = effectiveAnalystIndexes(terminal.finalContent, graph, item.revision)
  if (!analystIndexes?.length) return null
  return { scope, graph, analystIndexes, authority: { userId, source, graphDigest: digest({ snapshot: item.content, evidence }),
    terminalEventId: terminal.terminalEventId, finalItemId: terminal.finalItemId, finalEvidenceDigest: digest(terminal.finalContent) } }
}

async function deriveCandidates(client: Client, { scope, graph, analystIndexes }: VerifiedGraph): Promise<Candidate[] | null> {
  const snapshot = graph.snapshot!
  const findings = new Map<string, Finding>()
  for (const index of analystIndexes) {
    const node = snapshot.nodes[index]!
    if (node.verificationDisposition !== "typed" || !hasScheduledDraftMembershipRequirement(node.verification)) continue
    const proof = await readEffectiveAnalystProof(client, scope, graph, node)
    if (!proof || proof.result.findings.length > MAX_ANALYST_FINDINGS) return null
    const { nodeKey, taskId, attemptCount } = proof.binding
    const analyst = { nodeKey, taskId, attemptCount, proofDigest: digest(proof.binding) }
    for (const finding of proof.result.findings) {
      const { jobId, score, evidenceIds } = finding
      const observedMaterial = proof.materialDigests.get(jobId)
      if (!observedMaterial || !isCanonicalJobId(jobId) || !evidenceIds.includes("read:job:" + jobId)) continue
      const earlier = findings.get(jobId)
      if (earlier && (earlier.observedMaterial !== observedMaterial || earlier.score !== score)) return null
      if (!earlier) findings.set(jobId, { jobId, score, observedMaterial, analyst })
    }
  }

  const ranked = [...findings.values()].sort((a, b) => b.score - a.score || (a.jobId < b.jobId ? -1 : 1))
    .slice(0, SELECTED_JOB_BATCH_SLOT_IDS.length)
  if (ranked.length < 2) return null
  const jobs = createPostgresReadToolDataSource(client), candidates: Candidate[] = []
  for (const { jobId, score, analyst, observedMaterial } of ranked) {
    const job = await jobs.getJob(scope.userId, jobId)
    if (!job || job.id !== jobId || scheduledDraftJobMaterialDigest(job) !== observedMaterial) return null
    candidates.push({ jobId, score, analyst, materialDigest: jobMaterialDigest(job) })
  }
  return candidates
}

/** The committed final manifest identifies effective business sources, including across replans. */
function effectiveAnalystIndexes(finalContent: unknown, graph: LoadedGraph, revision: number): readonly number[] | null {
  const manifest = record(record(finalContent)?.taskGraphSources)
  if (!manifest || (manifest.schemaVersion !== TASK_GRAPH_FINAL_SOURCE_MANIFEST_SCHEMA
    && manifest.schemaVersion !== TASK_GRAPH_FINAL_SOURCE_MANIFEST_HISTORY_SCHEMA
    && manifest.schemaVersion !== TASK_GRAPH_FINAL_SOURCE_MANIFEST_RETIREMENT_SCHEMA)
    || manifest.graphRevision !== revision || !Array.isArray(manifest.sources) || manifest.sources.length > MAX_SOURCE_NODES) return null
  const indexes = new Set<number>(), analysts: number[] = []
  for (const source of manifest.sources) {
    const row = record(source), index = row?.nodeIndex
    if (typeof index !== "number" || !Number.isSafeInteger(index) || indexes.has(index)) return null
    const node = graph.snapshot?.nodes[index], task = node && graph.tasks.get(node.taskId)
    if (!node || !task || row?.role !== node.templateId || row.taskStatus !== task.status) return null
    indexes.add(index)
    if (node.templateId === "analyst" && row.taskStatus === "completed" && row.resultState === "valid"
      && row.roleResultStatus === "completed") analysts.push(index)
  }
  return analysts.sort((a, b) => a - b)
}

async function readEffectiveAnalystProof(client: Client, scope: GraphIdentityScope, graph: LoadedGraph,
  node: NonNullable<LoadedGraph["snapshot"]>["nodes"][number]) {
  const snapshot = graph.snapshot!, relation = node.repairOf
  if (!relation) return readScheduledDraftAnalystProof(client, scope, snapshot, node)
  const result = record(graph.tasks.get(node.taskId)?.result)
  if (!result || !node.verification || !graph.state?.repairSatisfiedNodeKeys?.includes(relation.nodeKey)) return null
  const report = parseTaskGraphVerificationReport(result.taskGraphVerificationReport, node.verification.criteria.map(criterion => criterion.id))
  const receipt = parseTaskGraphRepairReceipt(result.taskGraphRepairReceipt, { repairOf: relation, repairNodeKey: node.key, repairTaskId: node.taskId, report })
  return receipt ? readScheduledDraftAnalystProof(client, scope, snapshot, node, { repairOf: relation, receipt }) : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

async function readTerminalAuthority(client: Client, userId: string, source: VerifiedShortlistSourceIdentity):
  Promise<(TerminalEvidence & { payload: unknown }) | null> {
  const prefix = "turn:" + source.sourceTurnId + ":event:"
  const result = await client.query<TerminalEvidence & { payload: unknown }>(`
    SELECT terminal."id" AS "terminalEventId", final."id" AS "finalItemId", final."content" AS "finalContent", receipt."payload"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
      AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'completed' AND root."failureReason" IS NULL
      AND root."leaseOwner" IS NULL AND root."result"->>'status' = 'completed'
    JOIN "agent_events" AS terminal ON terminal."sessionId" = turn."sessionId" AND terminal."turnId" = turn."id"
      AND terminal."taskId" = root."id" AND terminal."idempotencyKey" = $5 AND terminal."type" = 'turn.completed'
      AND terminal."actor" = 'orchestrator' AND terminal."payload" = jsonb_build_object(
        'turnId', turn."id", 'taskId', root."id", 'finalItemId', terminal."itemId", 'usage', terminal."payload"->'usage')
      AND terminal."payload" ? 'usage'
    JOIN "agent_items" AS final ON final."id" = terminal."itemId" AND final."id" = root."result"->>'finalItemId'
      AND final."sessionId" = turn."sessionId" AND final."turnId" = turn."id" AND final."taskId" = root."id"
      AND final."stepId" = terminal."correlationId" AND final."type" = 'agent_message' AND final."phase" = 'final_answer'
      AND final."status" = 'completed' AND final."revision" = 1
    JOIN "agent_steps" AS step ON step."id" = final."stepId" AND step."sessionId" = turn."sessionId"
      AND step."turnId" = turn."id" AND step."taskId" = root."id" AND step."status" = 'completed' AND step."attempt" = 1
    JOIN "agent_events" AS completed ON completed."id" = terminal."causationId" AND completed."sessionId" = turn."sessionId"
      AND completed."turnId" = turn."id" AND completed."taskId" = root."id" AND completed."itemId" = final."id"
      AND completed."type" = 'item.completed' AND completed."actor" = 'orchestrator'
      AND completed."idempotencyKey" = $6 || final."id" || ':1' AND completed."correlationId" = final."id"
      AND completed."sequence" < terminal."sequence"
      AND completed."payload" = jsonb_build_object('itemId', final."id", 'status', 'completed', 'content', final."content")
    JOIN "agent_events" AS receipt ON receipt."id" = $7 AND receipt."idempotencyKey" = $7 AND receipt."type" = $8
      AND receipt."sessionId" = turn."sessionId" AND receipt."turnId" = turn."id" AND receipt."taskId" = root."id"
      AND receipt."itemId" = final."id" AND receipt."correlationId" = $9 AND receipt."actor" = 'orchestrator'
      AND receipt."causationId" = terminal."id" AND receipt."sequence" > terminal."sequence"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND root."id" = $4
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND turn."status" = 'completed'
      AND turn."leaseOwnerId" IS NULL AND turn."input"->'intent' = '{"kind":"objective_task_graph_execution","version":1}'::jsonb
      AND NOT (turn."input" ?| ARRAY['automationRunMode', 'selectedJobPreparation', 'verifiedShortlistSelection'])
    LIMIT 2`,
  [source.sourceTurnId, source.sessionId, userId, source.rootTaskId, prefix + "turn-completed", prefix + "final-completed:",
    prefix + "objective-verified-shortlist", OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE, source.graphItemId])
  return result.rows.length === 1 ? result.rows[0]! : null
}

function jobMaterialDigest({ id, company, role, location, url, source, salary, description, keywords }: JobMaterial): string {
  return hashContent({ id, company, role, location, url, source, salary, description, keywords })
}

function digest(value: unknown): string { return hashContent(value).slice("sha256:".length) }

/** Older proof readers can classify a query error as unavailable. Preserve the underlying transaction failure here. */
async function withVerifiedReads<T>(client: Client, read: (observed: Client) => Promise<T>): Promise<T> {
  let failure: { error: unknown } | undefined
  const query = (async (...args: unknown[]) => {
    try { return await Reflect.apply(client.query, client, args) }
    catch (error) { failure ??= { error }; throw error }
  }) as Client["query"]
  const result = await read({ query })
  if (failure) throw failure.error
  return result
}
