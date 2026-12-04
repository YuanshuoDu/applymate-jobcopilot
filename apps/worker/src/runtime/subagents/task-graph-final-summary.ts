import { validateRoleResult, type ArtifactVersionReference, type StructuredRole, type StructuredRoleResult } from "./role-results.js"
import { TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { isTerminalSubagentStatus, type SubagentTaskStatus } from "./types.js"
import { parseSponsorshipObservationPublicFrame, type SponsorshipObservationPublicFrame } from "./sponsorship-observation-contract.js"
export type TaskGraphSponsorshipObservation = Readonly<{ jobId: string; sourceRef: "saved_job_listing"; observation: SponsorshipObservationPublicFrame }>
export type TaskGraphFinalSummaryNode = Readonly<{
  kind: "business" | "internal_control"
  taskId: string
  role: string
  taskStatus: SubagentTaskStatus
  attemptCount?: number
  structuredResult?: unknown
  sponsorshipObservations?: readonly TaskGraphSponsorshipObservation[]
}>
export type TaskGraphFinalSummaryInput = Readonly<{
  graphRevision: number
  nodes: readonly TaskGraphFinalSummaryNode[]
}>
export type TaskGraphSummaryCoverage = "complete" | "partial" | "unavailable" | "not_requested"
export type TaskGraphSummaryCount = Readonly<{ knownCount: number | null; coverage: TaskGraphSummaryCoverage }>
export type TaskGraphFinalSummary = Readonly<{
  graphRevision: number
  counts: Readonly<{
    discoveredJobs: TaskGraphSummaryCount
    analyzedJobs: TaskGraphSummaryCount
    prepareJobs: TaskGraphSummaryCount
    artifactReferences: TaskGraphSummaryCount
    reviewOutcomes: TaskGraphSummaryCount
  }>
  discoveredJobs: readonly Readonly<{ jobId: string; taskIds: readonly string[] }>[]
  sponsorshipObservations?: readonly Readonly<{ jobId: string; taskIds: readonly string[]; observation: SponsorshipObservationPublicFrame }>[]
  analyzedJobs: readonly Readonly<{ jobId: string; findings: readonly Readonly<{ taskId: string; score: number }>[] }>[]
  prepareResults: readonly Readonly<{
    taskId: string
    attemptCount: number
    resultStatus: "completed" | "partial"
    snapshotDigest: string
    checkpointDigest: string
    jobs: readonly Readonly<{
      jobId: string
      status: "prepared" | "skipped" | "failed"
      materials: readonly Readonly<{ kind: "resume" | "cover_letter"; artifactRef: ArtifactVersionReference }>[]
    }>[]
  }>[]
  artifactReferences: readonly Readonly<{ artifactRef: ArtifactVersionReference; taskIds: readonly string[] }>[]
  reviewOutcomes: readonly Readonly<{ artifactRef: ArtifactVersionReference; reviewStatus: "passed" | "needs_revision" | "rejected" | "stale"; taskIds: readonly string[] }>[]
  taskOutcomes: readonly Readonly<{
    taskId: string
    role: StructuredRole | "unsupported"
    taskStatus: SubagentTaskStatus
    resultState: "valid" | "missing" | "invalid" | "unsupported_role" | "not_terminal"
    roleResultStatus?: "completed" | "partial"
  }>[]
}>
type SummaryNode = TaskGraphFinalSummaryNode
type SummaryTask = Readonly<{ node: SummaryNode; result?: StructuredRoleResult; resultState: TaskGraphFinalSummary["taskOutcomes"][number]["resultState"]; sponsorshipObservations?: readonly TaskGraphSponsorshipObservation[] }>
type ProvenanceSet = Map<string, Set<string>>
const STATUSES = new Set<SubagentTaskStatus>(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"])
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
export function reduceTaskGraphFinalSummary(input: TaskGraphFinalSummaryInput): TaskGraphFinalSummary {
  const { graphRevision, nodes } = validateEnvelope(input)
  const seenTaskIds = new Set<string>()
  for (const node of nodes) {
    if (seenTaskIds.has(node.taskId)) throw new Error("task_graph_final_summary_task_identity_conflict")
    seenTaskIds.add(node.taskId)
  }
  const tasks: SummaryTask[] = nodes.filter(node => node.kind === "business").map(summarizeTask)
  const discovered = new Map<string, Set<string>>()
  const analyzed = new Map<string, Map<string, Set<number>>>()
  const artifacts = new Map<string, { artifactRef: ArtifactVersionReference; taskIds: Set<string> }>()
  const reviews = new Map<string, { artifactRef: ArtifactVersionReference; reviewStatus: "passed" | "needs_revision" | "rejected" | "stale"; taskIds: Set<string> }>()
  const sponsorship = new Map<string, { observation: SponsorshipObservationPublicFrame; taskIds: Set<string> }>()
  const conflictedSponsorship = new Set<string>()
  for (const task of tasks) {
    const { node, result } = task
    if (!result) continue
    if (result.role === "scout") for (const candidate of result.candidates) addTask(discovered, candidate.jobId, node.taskId)
    if (result.role === "scout") for (const item of task.sponsorshipObservations ?? []) {
      if (conflictedSponsorship.has(item.jobId)) continue
      const current = sponsorship.get(item.jobId)
      if (current && JSON.stringify(current.observation) !== JSON.stringify(item.observation)) {
        sponsorship.delete(item.jobId); conflictedSponsorship.add(item.jobId); continue
      }
      const entry = current ?? { observation: item.observation, taskIds: new Set<string>() }
      entry.taskIds.add(node.taskId); sponsorship.set(item.jobId, entry)
    }
    if (result.role === "analyst") for (const finding of result.findings) {
      let findings = analyzed.get(finding.jobId)
      if (!findings) analyzed.set(finding.jobId, findings = new Map())
      let scores = findings.get(node.taskId)
      if (!scores) findings.set(node.taskId, scores = new Set())
      scores.add(finding.score)
    }
    if (result.role === "writer" || result.role === "reviewer") addArtifact(artifacts, result.artifactRef, node.taskId)
    if (result.role === "prepare") for (const material of result.materials) addArtifact(artifacts, material.artifactRef, node.taskId)
    if (result.role === "reviewer") addReview(reviews, result.artifactRef, result.reviewStatus, node.taskId)
  }
  const scouts = tasks.filter(task => task.node.role === "scout")
  const analysts = tasks.filter(task => task.node.role === "analyst")
  const prepares = tasks.filter(task => task.node.role === "prepare")
  const artifactTasks = tasks.filter(task => task.node.role === "writer" || task.node.role === "reviewer" || task.node.role === "prepare")
  const reviewerTasks = tasks.filter(task => task.node.role === "reviewer")
  const prepareResults = prepares.flatMap(task => {
    const result = task.result
    if (result?.role !== "prepare") return []
    return [{
      taskId: task.node.taskId, attemptCount: result.attemptCount, resultStatus: result.status, snapshotDigest: result.snapshotDigest, checkpointDigest: result.checkpointDigest,
      jobs: [...result.jobs].sort((left, right) => compareText(left.jobId, right.jobId)).map(job => ({
        jobId: job.jobId, status: job.status,
        materials: result.materials.filter(material => material.jobId === job.jobId)
          .sort((left, right) => compareText(left.kind, right.kind) || compareArtifact(left.artifactRef, right.artifactRef))
          .map(material => ({ kind: material.kind, artifactRef: material.artifactRef })),
      })),
    }]
  }).sort((left, right) => compareText(left.taskId, right.taskId))
  return {
    graphRevision,
    counts: {
      discoveredJobs: count(scouts, discovered.size), analyzedJobs: count(analysts, analyzed.size),
      prepareJobs: count(prepares, prepares.reduce((total, task) => total + (task.result?.role === "prepare" ? task.result.jobs.length : 0), 0)),
      artifactReferences: count(artifactTasks, artifacts.size), reviewOutcomes: count(reviewerTasks, reviews.size),
    },
    discoveredJobs: [...discovered].sort(([left], [right]) => compareText(left, right))
      .map(([jobId, taskIds]) => ({ jobId, taskIds: sorted(taskIds) })),
    ...(sponsorship.size ? { sponsorshipObservations: [...sponsorship].sort(([left], [right]) => compareText(left, right))
      .map(([jobId, value]) => ({ jobId, taskIds: sorted(value.taskIds), observation: value.observation })) } : {}),
    analyzedJobs: [...analyzed].sort(([left], [right]) => compareText(left, right)).map(([jobId, findings]) => ({
      jobId, findings: [...findings].flatMap(([taskId, scores]) => [...scores].map(score => ({ taskId, score })))
        .sort((left, right) => compareText(left.taskId, right.taskId) || left.score - right.score),
    })),
    prepareResults,
    artifactReferences: [...artifacts.values()].sort((left, right) => compareArtifact(left.artifactRef, right.artifactRef))
      .map(item => ({ artifactRef: item.artifactRef, taskIds: sorted(item.taskIds) })),
    reviewOutcomes: [...reviews.values()].sort((left, right) => compareArtifact(left.artifactRef, right.artifactRef) || compareText(left.reviewStatus, right.reviewStatus))
      .map(item => ({ artifactRef: item.artifactRef, reviewStatus: item.reviewStatus, taskIds: sorted(item.taskIds) })),
    taskOutcomes: tasks.map(task => {
      const role: StructuredRole | "unsupported" = isRole(task.node.role) ? task.node.role : "unsupported"
      return { taskId: task.node.taskId, role, taskStatus: task.node.taskStatus, resultState: task.resultState,
        ...(task.result ? { roleResultStatus: task.result.status } : {}) }
    })
      .sort((left, right) => compareText(left.taskId, right.taskId)),
  }
}
function summarizeTask(node: SummaryNode): SummaryTask {
  if (!isRole(node.role)) return { node, resultState: "unsupported_role" }
  if (!isTerminalSubagentStatus(node.taskStatus)) return { node, resultState: "not_terminal" }
  if (node.structuredResult === undefined || node.structuredResult === null) return { node, resultState: "missing" }
  try {
    if (!hasDenseJsonArrays(node.structuredResult)) return { node, resultState: "invalid" }
    const result = validateRoleResult(node.structuredResult, node.role)
    if (result.role === "prepare" && (result.taskId !== node.taskId || result.attemptCount !== node.attemptCount)) return { node, resultState: "invalid" }
    if (!safeResultIdentifiers(result)) return { node, resultState: "invalid" }
    if (node.sponsorshipObservations !== undefined && result.role !== "scout") return { node, resultState: "invalid" }
    const sponsorshipObservations = result.role === "scout" ? readSponsorshipObservations(node.sponsorshipObservations, result.candidates.map(candidate => candidate.jobId)) : undefined
    if (sponsorshipObservations === null) return { node, resultState: "invalid" }
    return { node, result, resultState: "valid", ...(sponsorshipObservations ? { sponsorshipObservations } : {}) }
  }
  catch { return { node, resultState: "invalid" } }
}
function readSponsorshipObservations(value: readonly TaskGraphSponsorshipObservation[] | undefined,
  candidateIds: readonly string[]): readonly TaskGraphSponsorshipObservation[] | null | undefined {
  if (value === undefined) return undefined
  if (!denseArray(value) || value.length === 0 || value.length !== candidateIds.length || value.length > 50) return null
  const seen = new Set<string>(), observations: TaskGraphSponsorshipObservation[] = []
  for (const [index, item] of value.entries()) {
    const row = record(item), candidateId = candidateIds[index]
    if (!row || Object.keys(row).sort().join(",") !== "jobId,observation,sourceRef"
      || typeof row.jobId !== "string" || row.jobId !== candidateId || seen.has(row.jobId)
      || row.sourceRef !== "saved_job_listing") return null
    const observation = parseSponsorshipObservationPublicFrame(row.observation)
    if (!observation || observation.status === "explicit") return null
    seen.add(row.jobId); observations.push({ jobId: row.jobId, sourceRef: "saved_job_listing", observation })
  }
  return observations
}
function hasDenseJsonArrays(value: unknown, seen = new WeakSet<object>()): boolean {
  if (!value || typeof value !== "object" || seen.has(value)) return true
  seen.add(value)
  if (Array.isArray(value) && !denseArray(value)) return false
  return Object.values(value).every(child => hasDenseJsonArrays(child, seen))
}
function safeResultIdentifiers(result: StructuredRoleResult): boolean {
  if (result.role === "scout") return result.candidates.every(candidate => SAFE_IDENTIFIER.test(candidate.jobId))
  if (result.role === "analyst") return result.findings.every(finding => SAFE_IDENTIFIER.test(finding.jobId))
  if (result.role === "prepare") return SAFE_IDENTIFIER.test(result.taskId) && result.jobs.every(job => SAFE_IDENTIFIER.test(job.jobId))
    && result.materials.every(material => SAFE_IDENTIFIER.test(material.jobId) && SAFE_IDENTIFIER.test(material.artifactRef.artifactId))
  return SAFE_IDENTIFIER.test(result.artifactRef.artifactId)
}
function count(tasks: readonly SummaryTask[], knownCount: number): TaskGraphSummaryCount {
  if (tasks.length === 0) return { knownCount: null, coverage: "not_requested" }
  const complete = tasks.every(task => task.node.taskStatus === "completed" && task.result?.status === "completed")
  if (complete) return { knownCount, coverage: "complete" }
  return { knownCount: tasks.some(task => task.result) ? knownCount : null, coverage: tasks.some(task => task.result) ? "partial" : "unavailable" }
}
function validateEnvelope(input: unknown): { graphRevision: number; nodes: SummaryNode[] } {
  const row = record(input)
  if (!row || !exactKeys(row, "graphRevision,nodes") || !Number.isSafeInteger(row.graphRevision) || Number(row.graphRevision) < 0
    || !denseArray(row.nodes) || row.nodes.length > TASK_GRAPH_LIMITS.maxPersistedNodes
    || row.graphRevision === 0 && row.nodes.length > 0) throw new Error("task_graph_final_summary_envelope_invalid")
  const nodes = row.nodes.map(value => {
    const node = record(value), hasResult = !!node && Object.hasOwn(node, "structuredResult")
    const hasAttempt = !!node && Object.hasOwn(node, "attemptCount")
    const hasSponsorship = !!node && Object.hasOwn(node, "sponsorshipObservations")
    const keys = (hasResult ? "kind,role,structuredResult,taskId,taskStatus" : "kind,role,taskId,taskStatus")
      .split(",").concat(hasAttempt ? ["attemptCount"] : [], hasSponsorship ? ["sponsorshipObservations"] : []).sort().join(",")
    if (!node || !exactKeys(node, keys) || (node.kind !== "business" && node.kind !== "internal_control")
      || typeof node.taskId !== "string" || !node.taskId.trim() || node.taskId.length > TASK_GRAPH_LIMITS.maxKeyLength
      || !SAFE_IDENTIFIER.test(node.taskId)
      || typeof node.role !== "string" || !node.role.trim() || node.role.length > 64 || !STATUSES.has(node.taskStatus as SubagentTaskStatus)
      || hasAttempt && (!Number.isSafeInteger(node.attemptCount) || Number(node.attemptCount) < 1)) {
      throw new Error("task_graph_final_summary_node_invalid")
    }
    return node as unknown as SummaryNode
  })
  return { graphRevision: Number(row.graphRevision), nodes }
}

function addTask(index: ProvenanceSet, id: string, taskId: string): void {
  let tasks = index.get(id)
  if (!tasks) index.set(id, tasks = new Set())
  tasks.add(taskId)
}
function addArtifact(index: Map<string, { artifactRef: ArtifactVersionReference; taskIds: Set<string> }>, artifactRef: ArtifactVersionReference, taskId: string): void {
  const key = artifactKey(artifactRef), item = index.get(key) ?? { artifactRef, taskIds: new Set<string>() }
  item.taskIds.add(taskId); index.set(key, item)
}
function addReview(index: Map<string, { artifactRef: ArtifactVersionReference; reviewStatus: "passed" | "needs_revision" | "rejected" | "stale"; taskIds: Set<string> }>, artifactRef: ArtifactVersionReference, reviewStatus: "passed" | "needs_revision" | "rejected" | "stale", taskId: string): void {
  const key = JSON.stringify([artifactKey(artifactRef), reviewStatus]), item = index.get(key) ?? { artifactRef, reviewStatus, taskIds: new Set<string>() }
  item.taskIds.add(taskId); index.set(key, item)
}
function artifactKey(value: ArtifactVersionReference): string { return JSON.stringify([value.artifactId, value.version, value.contentHash, value.sourceDigest]) }
function compareArtifact(left: ArtifactVersionReference, right: ArtifactVersionReference): number {
  return compareText(left.artifactId, right.artifactId) || left.version - right.version || compareText(left.contentHash, right.contentHash) || compareText(left.sourceDigest, right.sourceDigest)
}
function sorted(values: ReadonlySet<string>): string[] { return [...values].sort(compareText) }
function compareText(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0 }
function isRole(value: string): value is StructuredRole { return value === "scout" || value === "analyst" || value === "writer" || value === "reviewer" || value === "prepare" }
function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { return (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) && Object.getOwnPropertySymbols(value).length === 0 ? value as Record<string, unknown> : null }
  catch { return null }
}
function exactKeys(value: Record<string, unknown>, expected: string): boolean {
  const keys = Reflect.ownKeys(value)
  return keys.every((key): key is string => typeof key === "string") && keys.sort().join(",") === expected
}
function denseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false
  return Reflect.ownKeys(value).every(key => key === "length" || typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length)
}
