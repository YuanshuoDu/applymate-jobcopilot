import { createHash } from 'node:crypto'
import {
  projectPlanLedger, projectTaskGraphVerificationSummary,
  taskGraphFinalAnalystFreshPlanFactsInput, taskGraphFinalAnalystFreshPlanProofInput,
  taskGraphFinalAnalystReplacementFactsInput, taskGraphFinalAnalystReplacementProofInput,
  type TaskGraphFinalAnalystFreshPlanProofPositions, TASK_GRAPH_VERIFICATION_DISPLAY_V2_VERSION,
  type TaskGraphVerificationDisplayNode,
} from '@jobcopilot/agent-protocol'

import { readWorkbenchTaskGraphSnapshot, WORKBENCH_TASK_GRAPH_READ_OPTIONS } from '@/lib/task-graph-workbench-snapshot'
import {
  parseFinalTaskGraphSourceManifest, parseFinalTaskGraphAnalystReplacementProof,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
  TASK_GRAPH_SOURCE_ROLES, TASK_GRAPH_SOURCE_TASK_STATUSES,
  type FinalTaskGraphSource, type FinalTaskGraphSourceManifest, type TaskGraphSourceRole,
  type TaskGraphSourceResultState, type TaskGraphSourceRoleResultStatus, type TaskGraphSourceTaskStatus,
} from './final-task-graph-source-manifest'
import { parseFinalTaskGraphFreshPlanProof } from './final-task-graph-fresh-plan-manifest'
import {
  hasCanonicalFinalAnswerContent,
  hasCanonicalObjectiveFinalAnswerContent,
  readFinalTaskGraphSourceSnapshot,
} from './objective-tailor-final-source-graph'
import { parseObjectiveTailorFinalOutcomesFromContent } from './objective-tailor-final-content'

const MAX_TASK_GRAPH_NODES = 11
export interface FinalTaskGraphSourceDetail {
  readonly goal: string; readonly role: TaskGraphSourceRole; readonly taskStatus: TaskGraphSourceTaskStatus
  readonly resultState: TaskGraphSourceResultState; readonly roleResultStatus?: TaskGraphSourceRoleResultStatus
  readonly verification: TaskGraphVerificationDisplayNode
  readonly verificationSummaryVersion?: typeof TASK_GRAPH_VERIFICATION_DISPLAY_V2_VERSION
}
export function canonicalTaskGraphSourceKey(finalItemId: string, graphRevision: number, nodeIndex: number): string {
  const input = `taskGraphSource:v1\0${finalItemId}\0${graphRevision}\0${nodeIndex}`
  return `src_${createHash('sha256').update(input, 'utf8').digest('base64url')}`
}
export function canonicalTaskGraphItemId(rootTaskId: string): string {
  return `task-graph-${createHash('sha256').update(rootTaskId, 'utf8').digest('hex')}`
}
export function readFinalTaskGraphSourceSnapshotForWorkbench(graphContent: unknown, finalContent: unknown, graphRevision: unknown) {
  const workbench = readWorkbenchTaskGraphSnapshot(graphContent)
  const sourceGraph = readFinalTaskGraphSourceSnapshot(workbench?.content ?? graphContent, finalContent, graphRevision)
  if (!sourceGraph || (sourceGraph.kind === 'objective-tailor' && !hasCanonicalObjectiveFinalAnswerContent(finalContent))) return null
  const display = sourceGraph.kind === 'objective-tailor'
    ? readWorkbenchTaskGraphSnapshot(sourceGraph.graph) : workbench
  const snapshot = display?.snapshot
  if (!snapshot || snapshot.nodes.length !== sourceGraph.snapshot.nodes.length
    || !snapshot.nodes.every((node, index) => {
      const source = sourceGraph.snapshot.nodes[index]
      return source?.key === node.key && source.taskId === node.taskId && source.templateId === node.templateId
    })) return null
  return { ...sourceGraph, graph: display.content, snapshot }
}
export function isCanonicalTaskGraphSourceManifest(finalItemId: string, manifest: FinalTaskGraphSourceManifest): boolean {
  return manifest.sources.every(source => source.sourceKey
    === canonicalTaskGraphSourceKey(finalItemId, manifest.graphRevision, source.nodeIndex))
}
export function projectFinalAnswerTaskGraphSourceContent(
  finalItemId: string, phase: unknown, status: unknown, answerText: string, summary: string | undefined,
  answerEvidence: unknown, rawContent: unknown,
): Record<string, unknown> {
  const manifest = phase === 'final_answer' && status === 'completed'
    ? parseFinalTaskGraphSourceManifest(record(rawContent)?.taskGraphSources) : null
  const taskGraphSources = manifest && isCanonicalTaskGraphSourceManifest(finalItemId, manifest) ? manifest : undefined
  const objectiveTailorFinalOutcomes = phase === 'final_answer' && status === 'completed' && hasCanonicalFinalAnswerContent(rawContent)
    ? parseObjectiveTailorFinalOutcomesFromContent(rawContent) : undefined
  return { text: answerText, ...(summary ? { summary } : {}), ...(answerEvidence ? { answerEvidence } : {}),
    ...(taskGraphSources ? { taskGraphSources } : {}), ...(objectiveTailorFinalOutcomes ? { objectiveTailorFinalOutcomes } : {}) }
}
export function projectFinalTaskGraphSourceDetail(input: {
  readonly userId: string; readonly sessionId: string; readonly finalItemId: string; readonly sourceKey: string
  readonly session: unknown; readonly finalItem: unknown; readonly turn: unknown
  readonly graphRows: readonly unknown[]; readonly taskRows: readonly unknown[]
}): FinalTaskGraphSourceDetail | null {
  const session = record(input.session), finalItem = record(input.finalItem), turn = record(input.turn)
  if (!session || session.id !== input.sessionId || session.userId !== input.userId || !finalItem || !turn
    || finalItem.id !== input.finalItemId || finalItem.sessionId !== input.sessionId || finalItem.type !== 'agent_message'
    || finalItem.status !== 'completed' || finalItem.phase !== 'final_answer' || !boundedId(finalItem.turnId)
    || !boundedId(finalItem.taskId) || turn.id !== finalItem.turnId || turn.sessionId !== input.sessionId
    || turn.userId !== input.userId || turn.status !== 'completed' || turn.rootTaskId !== finalItem.taskId) return null
  const content = record(finalItem.content)
  const manifest = content ? parseFinalTaskGraphSourceManifest(content.taskGraphSources) : null
  const sources = manifest?.sources.filter(source => source.sourceKey === input.sourceKey) ?? []
  if (!manifest || sources.length !== 1 || canonicalTaskGraphSourceKey(input.finalItemId, manifest.graphRevision, sources[0]!.nodeIndex) !== input.sourceKey) return null
  const graphRows = input.graphRows.map(record)
  if (graphRows.length !== 1 || !graphRows[0]) return null
  const graph = graphRows[0]
  if (graph.id !== canonicalTaskGraphItemId(turn.rootTaskId as string) || graph.sessionId !== input.sessionId
    || graph.turnId !== finalItem.turnId || graph.taskId !== turn.rootTaskId
    || graph.type !== 'task_graph' || graph.revision !== manifest.graphRevision) return null
  const sourceGraph = readFinalTaskGraphSourceSnapshotForWorkbench(graph.content, finalItem.content, graph.revision)
  if (!sourceGraph) return null
  const snapshot = sourceGraph.snapshot
  if (snapshot.nodes.length < 1) return null
  const taskIds = [turn.rootTaskId as string, ...snapshot.nodes.map(node => node.taskId)]
  if (new Set(taskIds).size !== taskIds.length || taskIds.some(id => !boundedId(id))) return null
  const rows = input.taskRows.map(record)
  if (rows.length !== taskIds.length || rows.some(row => !row || !taskIds.includes(String(row.id)))) return null
  const taskById = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    if (!row || !boundedId(row.id) || taskById.has(row.id) || row.sessionId !== input.sessionId
      || row.turnId !== finalItem.turnId || row.rootTaskId !== turn.rootTaskId
      || typeof row.role !== 'string' || typeof row.taskType !== 'string'
      || !oneOf(row.status, TASK_GRAPH_SOURCE_TASK_STATUSES)) return null
    taskById.set(row.id, row)
  }
  if (taskIds.some(id => !taskById.has(id))) return null
  const root = taskById.get(turn.rootTaskId as string)
  if (!root || root.parentTaskId !== null || root.role !== 'orchestrator' || root.taskType !== 'root') return null
  if (sourceGraph.kind === 'objective-tailor' && root.status !== 'completed') return null
  for (const id of taskIds.slice(1)) {
    const task = taskById.get(id)!
    if (task.parentTaskId !== turn.rootTaskId) return null
  }
  if (!isCanonicalTaskGraphSourceManifest(input.finalItemId, manifest)) return null
  const replacement = parseFinalTaskGraphAnalystReplacementProof(content?.taskGraphSources)
  const freshPlanReplacement = parseFinalTaskGraphFreshPlanProof(content?.taskGraphSources)
  if (replacement && freshPlanReplacement) return null
  if (replacement) {
    const { proof, ...positions } = replacement
    const facts = taskGraphFinalAnalystReplacementFactsInput(finalItem.taskId, graph.content, rows, positions)
    const preimage = facts && taskGraphFinalAnalystReplacementProofInput({ finalItemId: input.finalItemId, graphRevision: manifest.graphRevision,
      rootTaskId: finalItem.taskId, userId: input.userId, sessionId: input.sessionId, turnId: finalItem.turnId,
      positions, factsDigest: createHash('sha256').update(facts).digest('hex') })
    if (!preimage || createHash('sha256').update(preimage).digest('hex') !== proof) return null
  }
  if (freshPlanReplacement && !validFreshPlanReplacement(input, finalItem, graph, rows, manifest.graphRevision, freshPlanReplacement)) return null
  const failedHistoricalIndex = replacement?.originalNodeIndex ?? freshPlanReplacement?.originalNodeIndex
  const historicalNodeIndices = manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2
    || manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3 || manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4
    ? new Set(manifest.historicalNodeIndices) : new Set<number>()
  for (const nodeIndex of historicalNodeIndices) {
    const historicalNode = snapshot.nodes[nodeIndex]
    const historicalTask = historicalNode && taskById.get(historicalNode.taskId)
    if (nodeIndex === failedHistoricalIndex && historicalTask?.status === 'failed') continue
    if (!historicalNode || !historicalTask || historicalTask.status !== 'completed'
      || (historicalTask.role !== 'scout' && historicalTask.role !== 'analyst')
      || historicalNode.templateId !== historicalTask.role) return null
  }
  const retiredNodeIndices = manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3 || manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4
    ? new Set(manifest.retiredNodeIndices) : new Set<number>()
  for (const nodeIndex of retiredNodeIndices) {
    const retiredNode = snapshot.nodes[nodeIndex]
    const retiredTask = retiredNode && taskById.get(retiredNode.taskId)
    if (!retiredNode || !retiredTask || retiredNode.templateId !== 'scout' || retiredTask.role !== 'scout'
      || retiredTask.taskType !== 'job_discovery' || retiredTask.status !== 'interrupted') return null
  }
  const businessNodes = snapshot.nodes.flatMap((node, nodeIndex) => {
    const task = taskById.get(node.taskId)!
    return task.role === 'auditor' && task.taskType === 'native_verification' ? [] : [{ node, nodeIndex, task }]
  })
  const sourcedNodes = businessNodes.filter(member => !historicalNodeIndices.has(member.nodeIndex) && !retiredNodeIndices.has(member.nodeIndex))
  if (manifest.sources.length !== sourcedNodes.length) return null
  for (const [index, member] of sourcedNodes.entries()) {
    const source = manifest.sources[index]!
    if (source.nodeIndex !== member.nodeIndex || source.taskStatus !== member.task.status || !sourceRoleMatches(member.task, source)
      || source.resultState === 'valid' && !roleResultMatches(member.task.result, source)) return null
    if (sourceGraph.kind === 'objective-tailor' && !objectiveSourceMatches(member.node, member.task, source)) return null
  }

  const selectedSource = sources[0]!
  const node = snapshot.nodes[selectedSource.nodeIndex]
  const selectedTask = node ? taskById.get(node.taskId) : undefined
  if (!node || !selectedTask) return null

  const scopedRows = rows as Record<string, unknown>[]
  const publicTasks = scopedRows.map(row => ({
    id: row.id, sessionId: row.sessionId, turnId: row.turnId, rootTaskId: row.rootTaskId,
    parentTaskId: row.parentTaskId, role: row.role, taskType: row.taskType, status: row.status,
    goal: row.goal, result: row.result, hasResult: row.result !== null && row.result !== undefined, updatedAt: row.updatedAt,
  }))
  const plan = projectPlanLedger({ sessionId: input.sessionId, revision: manifest.graphRevision,
    rootTaskId: turn.rootTaskId, graph: sourceGraph.graph, tasks: publicTasks }, WORKBENCH_TASK_GRAPH_READ_OPTIONS)
  const goal = plan?.nodes[selectedSource.nodeIndex]?.goal
  if (!goal) return null
  const evidencePreview = plan?.nodes[selectedSource.nodeIndex]?.evidencePreview
  if (sourceGraph.kind === 'objective-tailor' && (!evidencePreview || evidencePreview.role !== selectedSource.role)) return null
  const verification = plan ? projectTaskGraphVerificationSummary({
    sessionId: input.sessionId, turnId: finalItem.turnId as string, rootTaskId: turn.rootTaskId as string,
    revision: manifest.graphRevision, graph: sourceGraph.graph, tasks: scopedRows,
    digestCanonicalJson: canonicalJson => createHash('sha256').update(canonicalJson, 'utf8').digest('hex'),
  }, plan, { displayVersion: TASK_GRAPH_VERIFICATION_DISPLAY_V2_VERSION,
    workbench: WORKBENCH_TASK_GRAPH_READ_OPTIONS })?.nodes[selectedSource.nodeIndex] : undefined

  return {
    goal,
    role: selectedSource.role,
    taskStatus: selectedSource.taskStatus,
    resultState: selectedSource.resultState,
    ...(selectedSource.roleResultStatus ? { roleResultStatus: selectedSource.roleResultStatus } : {}),
    ...publicSourceVerification(verification),
  }
}

function validFreshPlanReplacement(input: { finalItemId: string; userId: string; sessionId: string }, finalItem: Record<string, unknown>,
  graph: Record<string, unknown>, rows: readonly unknown[], graphRevision: number,
  privateProof: TaskGraphFinalAnalystFreshPlanProofPositions & { proof: string }): boolean {
  const { proof, ...positions } = privateProof
  const digestCanonicalJson = (canonicalJson: string) => createHash('sha256').update(canonicalJson, 'utf8').digest('hex')
  const facts = taskGraphFinalAnalystFreshPlanFactsInput(finalItem.taskId as string, graph.content, rows, positions, digestCanonicalJson)
  const preimage = facts && taskGraphFinalAnalystFreshPlanProofInput({ finalItemId: input.finalItemId, graphRevision,
    rootTaskId: finalItem.taskId as string, userId: input.userId, sessionId: input.sessionId, turnId: finalItem.turnId as string,
    positions, factsDigest: digestCanonicalJson(facts) })
  return !!preimage && digestCanonicalJson(preimage) === proof
}
function publicSourceVerification(verification: TaskGraphVerificationDisplayNode | undefined):
  Pick<FinalTaskGraphSourceDetail, 'verification' | 'verificationSummaryVersion'> {
  if (!verification || !('checks' in verification)) return { verification: verification ?? { status: 'unavailable' } }
  if (verification.checks.some(check => check.kind === 'candidate_location_in')) {
    return { verification, verificationSummaryVersion: TASK_GRAPH_VERIFICATION_DISPLAY_V2_VERSION }
  }
  return { verification: { ...verification, checks: verification.checks.map(({ displayReason: _reason, ...check }) => check) } }
}
export function parseTaskGraphSourcesFromFinalContent(value: unknown): FinalTaskGraphSourceManifest | null {
  const content = record(value)
  return content ? parseFinalTaskGraphSourceManifest(content.taskGraphSources) : null
}
function sourceRoleMatches(task: Record<string, unknown>, source: FinalTaskGraphSource): boolean {
  if (source.role !== 'unsupported') return task.role === source.role
  return typeof task.role === 'string' && !oneOf(task.role, TASK_GRAPH_SOURCE_ROLES.slice(0, -1))
    && !(task.role === 'auditor' && task.taskType === 'native_verification')
}
function objectiveSourceMatches(node: { templateId: string }, task: Record<string, unknown>, source: FinalTaskGraphSource): boolean {
  const taskType = node.templateId === 'scout' ? 'job_discovery' : node.templateId === 'analyst' ? 'job_analysis' : null
  return taskType !== null && source.role === node.templateId && source.resultState === 'valid'
    && task.status === 'completed' && task.role === node.templateId && task.taskType === taskType
}
function roleResultMatches(value: unknown, source: FinalTaskGraphSource): boolean {
  const envelope = parseRecord(value)
  const result = envelope && record(envelope.structuredResult)
  return !!result && result.role === source.role && result.status === source.roleResultStatus
}
function parseRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return record(value)
  try { return record(JSON.parse(value) as unknown) } catch { return null }
}
function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
  } catch { return null }
}
function boundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === 'string' && values.includes(value as T)
}
