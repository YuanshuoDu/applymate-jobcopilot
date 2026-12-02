import type { Prisma } from "@prisma/client"
import { OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE, parseObjectiveVerifiedShortlistReceipt, TASK_GRAPH_SCHEMA_VERSION,
  type VerifiedShortlistSourceIdentity } from "@jobcopilot/agent-protocol"
import { hashContent } from "@jobcopilot/shared"

import type { SafeDiscoveryShortlist } from "@/app/api/agent/sessions/[id]/tasks/interactive-discovery-shortlist"
import { canonicalTaskGraphItemId } from "./final-task-graph-source-detail"
import { parseObjectiveShortlistJobLabels, type ObjectiveShortlistJobLabel } from "./objective-verified-shortlist-job-labels"

type Client = Pick<Prisma.TransactionClient, "$queryRaw" | "subAgentTask" | "job">
type AuthorityRow = { terminalEventId: string; finalItemId: string; finalContent: unknown; graphContent: unknown; payload: unknown }
const MAX_SOURCE_NODES = 8
const TERMINAL_STATUSES = ["completed", "failed", "interrupted", "cancelled", "closed"]

export type ObjectiveShortlistReadView = Readonly<{
  result: SafeDiscoveryShortlist
  jobLabels?: readonly ObjectiveShortlistJobLabel[]
}>

/** Reads the original selection authority on the caller's tenant transaction. */
export async function readCompletedObjectiveShortlist(
  client: Client, userId: string, source: VerifiedShortlistSourceIdentity,
): Promise<SafeDiscoveryShortlist | null> {
  return (await readVerifiedObjectiveShortlist(client, userId, source))?.result ?? null
}

/** Projects display metadata from the same material-verified Job rows. */
export async function readCompletedObjectiveShortlistForWorkbench(
  client: Client, userId: string, source: VerifiedShortlistSourceIdentity,
): Promise<ObjectiveShortlistReadView | null> {
  const verified = await readVerifiedObjectiveShortlist(client, userId, source)
  if (!verified) return null
  const { result, jobs } = verified
  const labels = jobs.map(({ id, role, company, location }) => ({
    jobId: id, role, ...(company ? { company } : {}), ...(location ? { location } : {}),
  }))
  const jobLabels = parseObjectiveShortlistJobLabels(labels, result.items.map(item => item.jobId))
  return { result, ...(jobLabels ? { jobLabels } : {}) }
}

async function readVerifiedObjectiveShortlist(client: Client, userId: string, source: VerifiedShortlistSourceIdentity) {
  if (source.graphItemId !== canonicalTaskGraphItemId(source.rootTaskId)) return null
  const row = await readAuthority(client, userId, source)
  if (!row) return null
  const evidence = await readGraphEvidence(client, source, row.graphContent)
  if (!evidence) return null
  const receipt = parseObjectiveVerifiedShortlistReceipt(row.payload, {
    userId, source, terminalEventId: row.terminalEventId, finalItemId: row.finalItemId,
    graphDigest: digest({ snapshot: row.graphContent, evidence: evidence.tasks }), finalEvidenceDigest: digest(row.finalContent),
  })
  if (!receipt || !receipt.candidates.every(({ analyst }) => {
    const node = evidence.nodes.find(candidate => candidate.key === analyst.nodeKey)
    const task = evidence.tasks.find(candidate => candidate.id === analyst.taskId)
    return node?.templateId === "analyst" && node.taskId === analyst.taskId
      && task?.status === "completed" && task.failureReason === null && task.attemptCount === analyst.attemptCount
  })) return null

  const jobs = await client.job.findMany({
    where: { userId, id: { in: receipt.candidates.map(candidate => candidate.jobId) } },
    select: { id: true, company: true, role: true, location: true, url: true, source: true,
      salary: true, description: true, keywords: true },
  })
  const material = new Map(jobs.map(job => [job.id, hashContent(job)]))
  if (jobs.length !== receipt.candidates.length || receipt.candidates.some(candidate => material.get(candidate.jobId) !== candidate.materialDigest)) return null

  const result: SafeDiscoveryShortlist = { schemaVersion: 1, status: "completed", failures: [], items: receipt.candidates.map(({ jobId, score }) => ({
    jobId, score, evidenceIds: ["read:job:" + jobId],
  })) }
  return { result, jobs }
}

async function readGraphEvidence(client: Client, source: VerifiedShortlistSourceIdentity, graphContent: unknown) {
  const nodes = graphReferences(graphContent)
  if (!nodes) return null
  const rows = await client.subAgentTask.findMany({
    where: { sessionId: source.sessionId, turnId: source.sourceTurnId, rootTaskId: source.rootTaskId, parentTaskId: source.rootTaskId,
      id: { in: nodes.map(node => node.taskId) }, status: { in: TERMINAL_STATUSES } },
    select: { id: true, sessionId: true, turnId: true, rootTaskId: true, parentTaskId: true, status: true, failureReason: true,
      attemptCount: true, role: true, taskType: true, result: true, allowedActions: true, expectedOutputSchema: true },
    take: nodes.length + 1,
  })
  if (rows.length !== nodes.length) return null
  const byId = new Map(rows.map(task => [task.id, task]))
  const tasks = []
  for (const node of nodes) {
    const task = byId.get(node.taskId)
    if (!task || (node.templateId !== "scout" && node.templateId !== "analyst") || task.role !== node.templateId
      || task.sessionId !== source.sessionId || task.turnId !== source.sourceTurnId || task.rootTaskId !== source.rootTaskId
      || task.parentTaskId !== source.rootTaskId || !TERMINAL_STATUSES.includes(task.status)
      || !Number.isSafeInteger(task.attemptCount) || task.attemptCount < 0) return null
    const { id, attemptCount, role, taskType, status, failureReason, result, allowedActions, expectedOutputSchema } = task
    tasks.push({ id, attemptCount, role, taskType, status, failureReason: failureReason?.trim() ? failureReason : null,
      result, allowedActions, expectedOutputSchema })
  }
  return { nodes, tasks }
}

/** Read coordinates only. The full graph bytes, including verification contracts, must match the private receipt. */
function graphReferences(value: unknown) {
  const graph = record(value)
  if (!graph || graph.schemaVersion !== TASK_GRAPH_SCHEMA_VERSION || !Array.isArray(graph.nodes)
    || graph.nodes.length < 2 || graph.nodes.length > MAX_SOURCE_NODES
    || Object.keys(graph).some(key => key !== "nodes" && key !== "schemaVersion" && key !== "rootSuccessCriteria")) return null
  const nodes = []
  for (const value of graph.nodes) {
    const node = record(value)
    if (!node || !id(node.key) || !id(node.taskId) || (node.templateId !== "scout" && node.templateId !== "analyst")) return null
    nodes.push({ key: node.key, taskId: node.taskId, templateId: node.templateId })
  }
  return new Set(nodes.map(node => node.taskId)).size === nodes.length
    && new Set(nodes.map(node => node.key)).size === nodes.length ? nodes : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value
}

async function readAuthority(client: Client, userId: string, source: VerifiedShortlistSourceIdentity): Promise<AuthorityRow | null> {
  const prefix = "turn:" + source.sourceTurnId + ":event:"
  const rows = await client.$queryRaw<AuthorityRow[]>`
    SELECT terminal."id" AS "terminalEventId", final."id" AS "finalItemId", final."content" AS "finalContent", receipt."payload", graph."content" AS "graphContent"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = ${userId}
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
      AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'completed' AND root."failureReason" IS NULL
      AND root."leaseOwner" IS NULL AND root."result"->>'status' = 'completed'
    JOIN "agent_items" AS graph ON graph."id" = ${source.graphItemId} AND graph."sessionId" = turn."sessionId"
      AND graph."turnId" = turn."id" AND graph."taskId" = root."id" AND graph."type" = 'task_graph' AND graph."revision" = ${source.graphRevision}
    JOIN "agent_events" AS terminal ON terminal."sessionId" = turn."sessionId" AND terminal."turnId" = turn."id"
      AND terminal."taskId" = root."id" AND terminal."idempotencyKey" = ${prefix + "turn-completed"} AND terminal."type" = 'turn.completed'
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
      AND completed."idempotencyKey" = ${prefix + "final-completed:"} || final."id" || ':1' AND completed."correlationId" = final."id"
      AND completed."sequence" < terminal."sequence"
      AND completed."payload" = jsonb_build_object('itemId', final."id", 'status', 'completed', 'content', final."content")
    JOIN "agent_events" AS receipt ON receipt."id" = ${prefix + "objective-verified-shortlist"} AND receipt."idempotencyKey" = ${prefix + "objective-verified-shortlist"} AND receipt."type" = ${OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE}
      AND receipt."sessionId" = turn."sessionId" AND receipt."turnId" = turn."id" AND receipt."taskId" = root."id"
      AND receipt."itemId" = final."id" AND receipt."correlationId" = ${source.graphItemId} AND receipt."actor" = 'orchestrator'
      AND receipt."causationId" = terminal."id" AND receipt."sequence" > terminal."sequence"
    WHERE turn."id" = ${source.sourceTurnId} AND turn."sessionId" = ${source.sessionId} AND turn."userId" = ${userId} AND root."id" = ${source.rootTaskId}
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND turn."status" = 'completed'
      AND turn."leaseOwnerId" IS NULL AND turn."input"->'intent' = '{"kind":"objective_task_graph_execution","version":1}'::jsonb
      AND NOT (turn."input" ?| ARRAY['automationRunMode', 'selectedJobPreparation', 'verifiedShortlistSelection'])
    LIMIT 2`
  return rows.length === 1 ? rows[0]! : null
}

function digest(value: unknown): string { return hashContent(value).slice("sha256:".length) }
