import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type pg from "pg"
import { SELECTED_JOB_BATCH_TEMPLATE_CATALOG } from "@jobcopilot/agent-protocol"
import { isTaskGraphTerminal } from "../planning/task-graph-transition-rules.js"
import { hasScheduledDraftMembershipRequirement, readScheduledDraftAnalystProof, type ScheduledDraftAnalystProof,
  type ScheduledDraftAnalystRepairProof } from "./scheduled-draft-candidate-analyst-proof.js"
import { scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"
import type { JobRecord } from "../tools/read-tools.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphItemId, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { resolveTaskGraphRepairDependencies } from "./task-graph-dependency-context.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport } from "./task-graph-command-port.js"
import { makeObjectiveTailorCandidateSelection, parseObjectiveTailorCandidateWitness,
  type ObjectiveTailorCandidateProof, type ObjectiveTailorCandidateSelection } from "./objective-tailor-witness.js"

export const OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA = "agent-harness.v2.objective-tailor-candidate-catalog.v1" as const
const MAX_ANALYSTS = 8, MAX_FINDINGS = 512, MAX_CANDIDATES = 8
const MAX_RECONCILED_JOBS = MAX_ANALYSTS * MAX_FINDINGS, JOB_READ_BATCH_SIZE = 64
const BATCH_TEMPLATES = new Set<string>(SELECTED_JOB_BATCH_TEMPLATE_CATALOG.flatMap(entry => [entry.writerTemplateId, entry.reviewerTemplateId]))
type Queryable = Pick<pg.PoolClient, "query">
export type ObjectiveTailorCandidateCard = Readonly<{ candidateRef: string; title: string; company: string; score: number }>
export type ObjectiveTailorCandidateCatalog = Readonly<{
  schemaVersion: typeof OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA
  graphRevision: number
  candidates: readonly ObjectiveTailorCandidateCard[]
}>
type CandidateEntry = Readonly<{ selection: ObjectiveTailorCandidateSelection; card: ObjectiveTailorCandidateCard }>
type CandidatePool = Readonly<{ catalog: ObjectiveTailorCandidateCatalog; entries: readonly CandidateEntry[] }>
type CurrentFinding = FindingOccurrence & Readonly<{ jobId: string; materialDigest: string; title: string; company: string }>

/** Build the public-safe selector from the exact graph already locked and loaded by its caller. */
export async function buildObjectiveTailorCandidateCatalog(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph,
): Promise<ObjectiveTailorCandidateCatalog | undefined> {
  return (await objectiveTailorCandidatePool(client, scope, loaded))?.catalog
}

/** Resolve only a selector recomputed from the exact current graph and same transaction client. */
export async function resolveObjectiveTailorCandidate(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph, expectedRevision: unknown, candidateRef: unknown,
): Promise<ObjectiveTailorCandidateSelection | undefined> {
  if (!Number.isSafeInteger(expectedRevision) || typeof candidateRef !== "string") return undefined
  const pool = await objectiveTailorCandidatePool(client, scope, loaded)
  if (!pool || pool.catalog.graphRevision !== expectedRevision) return undefined
  return pool.entries.find(entry => entry.selection.candidateRef === candidateRef)?.selection
}

async function objectiveTailorCandidatePool(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph,
): Promise<CandidatePool | undefined> {
  const graph = validGraph(scope, loaded)
  if (!graph) return undefined
  const proofs = await readAnalystProofs(client, scope, graph.snapshot, graph.state, loaded)
  if (!proofs) return undefined
  const currentFindings = await reconcileCurrentFindings(client, scope.userId, proofs)
  if (!currentFindings) return undefined
  const graphDigest = sha256(graph.snapshot), statusDigest = sha256(graph.state.nodes.map(node => ({ key: node.key, status: node.status })))
  const proofByKey = new Map(proofs.map(proof => [proof.binding.nodeKey, proof] as const))
  const ranked = [...currentFindings.values()]
    .map(finding => ({ ...finding, sourceAnalystKeys: [finding.analystKey], proof: proofByKey.get(finding.analystKey) }))
    .sort((a, b) => b.score - a.score || compare(a.jobId, b.jobId)).slice(0, MAX_CANDIDATES)
  const entries: CandidateEntry[] = []
  for (const rankedJob of ranked) {
    const candidate: ObjectiveTailorCandidateProof = { jobId: rankedJob.jobId, score: rankedJob.score, materialDigest: rankedJob.materialDigest }
    if (!rankedJob.proof) continue
    const selection = makeObjectiveTailorCandidateSelection({ scope, sourceGraphRevision: graph.revision,
      sourceGraphDigest: graphDigest, sourceStatusDigest: statusDigest, analystProofDigest: sha256(rankedJob.proof.binding),
      candidate, sourceAnalystKeys: rankedJob.sourceAnalystKeys })
    if (!selection) continue
    entries.push({ selection, card: { candidateRef: selection.candidateRef, title: rankedJob.title, company: rankedJob.company, score: rankedJob.score } })
  }
  return { catalog: { schemaVersion: OBJECTIVE_TAILOR_CANDIDATE_CATALOG_SCHEMA,
    graphRevision: graph.revision, candidates: entries.map(entry => entry.card) }, entries }
}

/** Revalidates an accepted source proof after the Root lease is released, using the caller-loaded live graph. */
export async function revalidateObjectiveTailorCandidateWitness(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph, witnessValue: unknown,
): Promise<ObjectiveTailorCandidateSelection | undefined> {
  const witness = parseObjectiveTailorCandidateWitness(witnessValue), graph = graphBasis(scope, loaded)
  if (!witness || !graph || graph.revision < witness.admittedRevision || witness.sourceGraphRevision + 1 !== witness.admittedRevision) return undefined
  const nodes = graph.snapshot.nodes, writerIndex = nodes.findIndex(node => node.key === witness.writerNodeKey)
  const reviewerIndex = nodes.findIndex(node => node.key === witness.reviewerNodeKey)
  const writer = nodes[writerIndex], reviewer = nodes[reviewerIndex], sourceNodes = nodes.slice(0, writerIndex), suffix = nodes.slice(reviewerIndex + 1)
  if (writerIndex < 0 || reviewerIndex !== writerIndex + 1 || !writer || !reviewer
    || nodes.filter(node => node.templateId === "cover_letter_writer").length !== 1
    || nodes.filter(node => node.templateId === "cover_letter_reviewer").length !== 1
    || writer.templateId !== "cover_letter_writer" || reviewer.templateId !== "cover_letter_reviewer"
    || loaded.tasks.get(writer.taskId)?.role !== "writer" || loaded.tasks.get(reviewer.taskId)?.role !== "reviewer"
    || canonicalTaskGraphJson(reviewer.dependsOn) !== canonicalTaskGraphJson([writer.key])
    || canonicalTaskGraphJson(writer.dependsOn) !== canonicalTaskGraphJson(witness.sourceAnalystKeys)
    || sourceNodes.some(node => BATCH_TEMPLATES.has(node.templateId) || node.templateId === "scheduled.application.execute" || node.templateId === "scheduled.post_gate_audit")
    || suffix.some(node => (node.templateId !== "scout" && node.templateId !== "analyst")
      || node.dependsOn.includes(writer.key) || node.dependsOn.includes(reviewer.key))) return undefined
  const sourceSnapshot = parseTaskGraphSnapshot({ schemaVersion: graph.snapshot.schemaVersion,
    ...(graph.snapshot.rootSuccessCriteria ? { rootSuccessCriteria: graph.snapshot.rootSuccessCriteria } : {}), nodes: sourceNodes })
  const sourceKeys = new Set(sourceSnapshot.nodes.map(node => node.key))
  const sourceStates = graph.state.nodes.filter(node => sourceKeys.has(node.key))
  if (sourceStates.length !== sourceSnapshot.nodes.length || sourceStates.some(node => !isTaskGraphTerminal(node.status))) return undefined
  const sourceStatusDigest = sha256(sourceStates.map(node => ({ key: node.key, status: node.status })))
  if (sha256(sourceSnapshot) !== witness.sourceGraphDigest || sourceStatusDigest !== witness.sourceStatusDigest) return undefined
  const proofs = await readAnalystProofs(client, scope, sourceSnapshot, graph.state, loaded)
  if (!proofs) return undefined
  const current = await reconcileCurrentFindings(client, scope.userId, proofs, witness.candidate.jobId), finding = current?.get(witness.candidate.jobId)
  const sourceProof = finding && proofs.find(proof => proof.binding.nodeKey === finding.analystKey)
  if (!finding || !sourceProof || finding.analystKey !== witness.sourceAnalystKeys[0] || finding.score !== witness.candidate.score
    || finding.materialDigest !== witness.candidate.materialDigest || sha256(sourceProof.binding) !== witness.analystProofDigest) return undefined
  const sourceAnalystKeys = [finding.analystKey]
  const selection = makeObjectiveTailorCandidateSelection({ scope, sourceGraphRevision: witness.sourceGraphRevision,
    sourceGraphDigest: witness.sourceGraphDigest, sourceStatusDigest: witness.sourceStatusDigest,
    analystProofDigest: witness.analystProofDigest, candidate: witness.candidate, sourceAnalystKeys })
  return selection?.candidateRef === witness.candidateRef ? selection : undefined
}

type EligibleGraph = Readonly<{ revision: number; snapshot: NonNullable<LoadedGraph["snapshot"]>; state: NonNullable<LoadedGraph["state"]> }>
function graphBasis(scope: GraphIdentityScope, loaded: LoadedGraph): EligibleGraph | undefined {
  const { item, snapshot, state } = loaded
  if (loaded.discoveryTurnEligibility !== "ordinary" || loaded.rootTaskId !== scope.rootTaskId || scope.parentTaskId !== scope.rootTaskId
    || !item || !snapshot || !state || item.id !== taskGraphItemId(scope.parentTaskId)
    || !Number.isSafeInteger(item.revision) || item.revision < 1 || state.revision !== item.revision
    || loaded.tasks.size !== snapshot.nodes.length || state.nodes.length !== snapshot.nodes.length) return undefined
  const persisted = parseTaskGraphSnapshot(item.content)
  if (canonicalTaskGraphJson(persisted) !== canonicalTaskGraphJson(snapshot)) return undefined
  const currentByKey = new Map(state.nodes.map(node => [node.key, node] as const))
  if (currentByKey.size !== snapshot.nodes.length) return undefined
  for (const node of snapshot.nodes) {
    const task = loaded.tasks.get(node.taskId), current = currentByKey.get(node.key)
    if (!task || task.id !== node.taskId || !current || current.taskId !== node.taskId || current.status !== task.status
      || current.templateId !== node.templateId || canonicalTaskGraphJson(current.dependsOn) !== canonicalTaskGraphJson(node.dependsOn)) return undefined
    if (BATCH_TEMPLATES.has(node.templateId)
      || node.templateId === "scheduled.application.execute" || node.templateId === "scheduled.post_gate_audit") return undefined
  }
  return { revision: item.revision, snapshot, state }
}
function validGraph(scope: GraphIdentityScope, loaded: LoadedGraph): EligibleGraph | undefined {
  const graph = graphBasis(scope, loaded)
  return graph && graph.state.nodes.every(node => isTaskGraphTerminal(node.status))
    && !graph.snapshot.nodes.some(node => node.templateId === "cover_letter_writer" || node.templateId === "cover_letter_reviewer"
    || BATCH_TEMPLATES.has(node.templateId) || node.templateId === "scheduled.application.execute" || node.templateId === "scheduled.post_gate_audit") ? graph : undefined
}
async function readAnalystProofs(client: Queryable, scope: GraphIdentityScope, snapshot: EligibleGraph["snapshot"],
  state: EligibleGraph["state"], loaded: LoadedGraph): Promise<ScheduledDraftAnalystProof[] | undefined> {
  const analysts = snapshot.nodes.filter(node => node.templateId === "analyst" && node.verificationDisposition === "typed"
    && hasScheduledDraftMembershipRequirement(node.verification)
    && state.nodes.find(current => current.key === node.key)?.status === "completed")
  if (analysts.length > MAX_ANALYSTS) return undefined
  const readProof = createObjectiveTailorAnalystProofReader(client, scope, snapshot, loaded.tasks)
  if (!readProof) return undefined
  const proofs: ScheduledDraftAnalystProof[] = []
  for (const node of analysts) {
    const proof = await readProof(node)
    if (!proof || proof.result.findings.length > MAX_FINDINGS) return undefined
    proofs.push(proof)
  }
  return proofs
}

/** Revalidates exact Analyst evidence against the caller's owned source graph and completed task rows. */
export function createObjectiveTailorAnalystProofReader(client: Queryable, scope: GraphIdentityScope,
  snapshot: TaskGraphSnapshot, tasks: LoadedGraph["tasks"]): ((node: StoredTaskGraphNode) => Promise<ScheduledDraftAnalystProof | null>) | undefined {
  let repairedTargets: Set<string> | undefined
  if (snapshot.nodes.some(node => node.repairOf)) {
    try { repairedTargets = new Set(resolveTaskGraphRepairDependencies(snapshot, tasks, scope.rootTaskId).satisfied) }
    catch { return undefined }
  }
  return async node => {
    const task = tasks.get(node.taskId)
    if (task?.status !== "completed") return null
    if (!node.repairOf) return readScheduledDraftAnalystProof(client, scope, snapshot, node)
    if (!repairedTargets?.has(node.repairOf.nodeKey)) return null
    return readRepairedAnalystProof(client, scope, snapshot, node, task)
  }
}
async function reconcileCurrentFindings(client: Queryable, userId: string, proofs: readonly ScheduledDraftAnalystProof[], onlyJobId?: string): Promise<Map<string, CurrentFinding> | undefined> {
  const occurrences = collectFindings(proofs)
  if (occurrences.size > MAX_RECONCILED_JOBS) return undefined
  const jobIds = [...occurrences.keys()].filter(id => !onlyJobId || id === onlyJobId)
  return readCurrentJobs(client, userId, jobIds, occurrences)
}
async function readCurrentJobs(client: Queryable, userId: string, jobIds: readonly string[], occurrences: ReadonlyMap<string, readonly FindingOccurrence[]>): Promise<Map<string, CurrentFinding> | undefined> {
  if (!userId.trim() || jobIds.length > MAX_RECONCILED_JOBS || jobIds.some(id => !isCanonicalJobId(id))) return undefined
  const ids = [...new Set(jobIds)].sort(compare), current = new Map<string, CurrentFinding>()
  for (let offset = 0; offset < ids.length; offset += JOB_READ_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + JOB_READ_BATCH_SIZE), requested = new Set(batch), seen = new Set<string>()
    const result = await client.query<JobRecord>(`SELECT "id", "company", "role", "location", "status", "score", "url", "source", "salary", "description", "keywords"
      FROM "Job" WHERE "userId" = $1 AND "id" = ANY($2::text[])`, [userId, batch])
    for (const row of result.rows) {
      if (!requested.has(row.id) || seen.has(row.id)) return undefined
      seen.add(row.id)
      const job = normalizeJob(row), materialDigest = validDisplayJob(job, row.id) ? scheduledDraftJobMaterialDigest(job) : null
      const selected = materialDigest && currentOccurrence((occurrences.get(row.id) ?? []).filter(item => item.materialDigest === materialDigest))
      if (selected && materialDigest) current.set(row.id, { ...selected, jobId: row.id, materialDigest,
        title: job.role.trim().slice(0, 160).trim(), company: job.company.trim().slice(0, 160).trim() })
    }
  }
  return current
}
function normalizeJob(row: JobRecord): JobRecord {
  return { id: row.id, company: row.company, role: row.role, location: row.location ?? null, status: row.status,
    score: row.score ?? null, url: row.url ?? null, source: row.source ?? null, salary: row.salary ?? null,
    description: row.description ?? null, keywords: row.keywords ?? null }
}
async function readRepairedAnalystProof(client: Queryable, scope: GraphIdentityScope, snapshot: EligibleGraph["snapshot"],
  node: EligibleGraph["snapshot"]["nodes"][number], task: NonNullable<ReturnType<LoadedGraph["tasks"]["get"]>>): Promise<ScheduledDraftAnalystProof | null> {
  const relation = node.repairOf, result = recordJson(task.result), verification = node.verification
  if (!relation || !result || !verification) return null
  const report = parseTaskGraphVerificationReport(result.taskGraphVerificationReport, verification.criteria.map(item => item.id))
  const receipt = parseTaskGraphRepairReceipt(result.taskGraphRepairReceipt, { repairOf: relation,
    repairNodeKey: node.key, repairTaskId: node.taskId, report })
  if (!receipt) return null
  const repair: ScheduledDraftAnalystRepairProof = { repairOf: relation, receipt }
  return readScheduledDraftAnalystProof(client, scope, snapshot, node, repair)
}
function recordJson(value: unknown): Record<string, unknown> | undefined {
  let parsed = value
  if (typeof value === "string") { try { parsed = JSON.parse(value) as unknown } catch { return undefined } }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  try { return (Object.getPrototypeOf(parsed) === Object.prototype || Object.getPrototypeOf(parsed) === null)
    ? parsed as Record<string, unknown> : undefined } catch { return undefined }
}
type FindingOccurrence = Readonly<{ analystKey: string; score: number; materialDigest?: string }>
function collectFindings(proofs: readonly ScheduledDraftAnalystProof[]): Map<string, FindingOccurrence[]> {
  const result = new Map<string, FindingOccurrence[]>()
  for (const proof of proofs) for (const finding of proof.result.findings) {
    if (!isCanonicalJobId(finding.jobId) || !Number.isFinite(finding.score) || finding.score < 0 || finding.score > 10) continue
    const list = result.get(finding.jobId) ?? []
    list.push({ analystKey: proof.binding.nodeKey, score: finding.score, materialDigest: proof.materialDigests.get(finding.jobId) })
    result.set(finding.jobId, list)
  }
  return result
}
function currentOccurrence(rows: readonly FindingOccurrence[]): FindingOccurrence | undefined {
  const byAnalyst = new Map<string, FindingOccurrence>()
  for (const row of rows) {
    if (byAnalyst.has(row.analystKey)) return undefined
    byAnalyst.set(row.analystKey, row)
  }
  return [...rows].sort((a, b) => b.score - a.score || compare(a.analystKey, b.analystKey))[0]
}
function validDisplayJob(job: JobRecord | null, jobId: string): job is JobRecord {
  return Boolean(job && job.id === jobId && typeof job.role === "string" && job.role.trim().length > 0
    && job.role.trim().length <= 500 && typeof job.company === "string" && job.company.trim().length > 0 && job.company.trim().length <= 500)
}
function sha256(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }
function compare(left: string, right: string): number { return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")) }
