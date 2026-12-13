import { expect, test } from './fixtures'
import type { Page, Response, Route } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { finalTaskGraphArtifactProofInput, parsePlanLedger, parseTaskGraphSnapshot, projectPlanLedger,
  type FinalTaskGraphArtifactRef, type PlanLedger } from '@jobcopilot/agent-protocol'
import { redactStreamEventPayload } from '../apps/web/src/lib/agent/session/stream-redaction'
import { canonicalTaskGraphItemId, canonicalTaskGraphSourceKey, projectFinalTaskGraphSourceDetail } from '../apps/web/src/lib/agent/session/final-task-graph-source-detail'
import { finalTaskGraphSourceArtifactCandidate, verifiedFinalTaskGraphSourceArtifactRef } from '../apps/web/src/lib/agent/session/final-task-graph-source-artifact'
import { TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4 } from '../apps/web/src/lib/agent/session/final-task-graph-source-manifest'
import { taskGraphPlanLabel, type TaskGraphPlanLabelKey } from '../apps/web/src/lib/task-graph-plan-labels'
import { buildGroundedTaskGraphFinalResponse } from '../apps/worker/src/runtime/subagents/task-graph-final-response.js'
import { reduceTaskGraphFinalSummary } from '../apps/worker/src/runtime/subagents/task-graph-final-summary.js'
import type { TaskGraphFinalSummaryBinding } from '../apps/worker/src/runtime/subagents/task-graph-final-summary-binding.js'
import { ROLE_RESULT_SCHEMA } from '../apps/worker/src/runtime/subagents/role-results.js'

const SCHEMA = 'agent-harness.v2'
const GRAPH_SCHEMA = 'agent-harness.v2.task-graph'
const TRACE_SCHEMA = 'agent-harness.v2.plan-ledger-trace'
const DISCOVERY_TRACE_SCHEMA = 'agent-harness.v2.interactive-discovery-trace'
const DISCOVERY_RAW_MODEL_SENTINEL = 'p3-process-restart-discovery-shortlist-ready'
const DISCOVERY_RAW_CANDIDATE_ENVELOPE = JSON.stringify({
  schemaVersion: 'agent-harness.v2.final',
  response: DISCOVERY_RAW_MODEL_SENTINEL,
})
const DISCOVERY_FINAL_LIMITATION = 'These are structured task reports, not independent verification. Prepared materials do not confirm that an application was submitted or received by an employer.'
const DISCOVERY_FINAL_ADVICE_HEADER = 'Suggested next steps (optional):'
const DISCOVERY_FINAL_SECTION_LABELS = [
  'Search results:', 'Analysis results:', 'Preparation outcomes:', 'Artifact references:', 'Reviewer outcomes:',
] as const
const DISCOVERY_FINAL_ADVICE_LINES = new Set([
  'Inspect the reported Analysis task outcome.',
  'Inspect the reported Preparation task outcome.',
  'Inspect the reported Review task outcome.',
  'Inspect the reported Search task outcome.',
  'Inspect the reported Draft writing task outcome.',
  'Inspect the reported Other task outcome.',
  'Inspect the recorded material review marked needs revision.',
  'Inspect the recorded material review marked rejected.',
  'Inspect the recorded material review marked stale.',
  'View the reported Search results.',
  'View the reported Analysis results.',
  'View the reported Preparation results.',
  'View the reported material results.',
])
const DISCOVERY_FINAL_DISPLAY_BINDING: TaskGraphFinalSummaryBinding = {
  graphRevision: 0,
  summary: reduceTaskGraphFinalSummary({ graphRevision: 0, nodes: [] }),
}
const DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT = buildGroundedTaskGraphFinalResponse(DISCOVERY_FINAL_DISPLAY_BINDING)
type DiscoveryDisplayTask = Readonly<{
  taskId: string
  role: 'analyst' | 'prepare' | 'scout'
  taskStatus: 'completed' | 'failed'
  structuredResult?: unknown
}>
function discoveryDisplayBinding(tasks: readonly DiscoveryDisplayTask[]): TaskGraphFinalSummaryBinding {
  const graphRevision = 7
  const summary = reduceTaskGraphFinalSummary({ graphRevision, nodes: tasks.map(task => ({
    kind: 'business' as const, taskId: task.taskId, role: task.role, taskStatus: task.taskStatus,
    ...(task.structuredResult === undefined ? {} : { structuredResult: task.structuredResult }),
  })) })
  return {
    rootTaskId: 'root-task-display', graphItemId: 'graph-item-display', graphRevision, summary,
    members: tasks.map((task, nodeIndex) => ({ nodeIndex, nodeKey: `node-${nodeIndex}`, templateId: `${task.role}-template`,
      taskId: task.taskId, role: task.role, taskType: `${task.role}-task`, taskStatus: task.taskStatus, kind: 'business' as const })),
  }
}
const DISCOVERY_NO_ADVICE_DISPLAY_BINDING = discoveryDisplayBinding([{
  taskId: 'task-complete-analysis', role: 'analyst', taskStatus: 'completed',
  structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: 'analyst', status: 'completed', findings: [], evidence: [], summary: DISCOVERY_RAW_MODEL_SENTINEL },
}])
const DISCOVERY_NO_ADVICE_FINAL_DISPLAY_TEXT = buildGroundedTaskGraphFinalResponse(DISCOVERY_NO_ADVICE_DISPLAY_BINDING)
const DISCOVERY_THREE_ADVICE_DISPLAY_BINDING = discoveryDisplayBinding([
  { taskId: 'task-analysis', role: 'analyst', taskStatus: 'failed' },
  { taskId: 'task-preparation', role: 'prepare', taskStatus: 'failed' },
  { taskId: 'task-search', role: 'scout', taskStatus: 'completed', structuredResult: {
    schemaVersion: ROLE_RESULT_SCHEMA, role: 'scout', status: 'partial',
    candidates: [{ jobId: 'private-discovery-job', source: 'test-source', url: null, evidenceIds: ['evidence-1'] }],
    evidence: [{ id: 'evidence-1', kind: 'job', ref: 'private-discovery-job', source: 'test-source' }],
    summary: DISCOVERY_RAW_MODEL_SENTINEL,
  } },
])
const DISCOVERY_THREE_ADVICE_FINAL_DISPLAY_TEXT = buildGroundedTaskGraphFinalResponse(DISCOVERY_THREE_ADVICE_DISPLAY_BINDING)
const SESSION_B = 'task-graph-session-b'
const TURN_B = 'task-graph-turn-b'
const GOAL_B = 'Compare engineering teams in Amsterdam'
const TIME = '2026-09-24T10:00:00.000Z'

type PersistedGraphNode = {
  key: string
  templateId: string
  goal: string
  successCriteria: string[]
  dependsOn: string[]
  depth: number
  taskId: string
}

type PersistedTaskGraphItem = {
  schemaVersion: string
  id: string
  sessionId: string
  turnId: string
  stepId: string | null
  taskId: string
  type: 'task_graph'
  status: string
  phase: string | null
  revision: number
  content: { schemaVersion: string; nodes: PersistedGraphNode[] }
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

type PersistedTaskRouteRow = {
  schemaVersion: string
  id: string
  sessionId: string
  turnId: string | null
  rootTaskId: string | null
  parentTaskId: string | null
  path: string
  role: string
  taskType: string
  status: string
  goal: string
  confidence: number | null
  failureReason: string | null
  hasResult: boolean
  structuredEvidencePreview?: unknown
  createdAt: string
  updatedAt: string
}

type PersistedGraphEvent = {
  schemaVersion: typeof SCHEMA
  id: string
  sessionId: string
  turnId: string
  itemId: string
  taskId: string
  type: 'item.delta'
  actor: string
  correlationId: string
  causationId: string | null
  idempotencyKey: string | null
  sequence: string
  payload: { kind: 'lifecycle' | 'proposal'; revision: number; item: PersistedTaskGraphItem; event?: Record<string, unknown> }
}

type PersistedPlanLedgerTrace = {
  schemaVersion: typeof TRACE_SCHEMA
  planLedger: PlanLedger
  rootTaskId: string
  graphItem: PersistedTaskGraphItem
  initialGraphItem: PersistedTaskGraphItem
  graphEvents: PersistedGraphEvent[]
  tasks: PersistedTaskRouteRow[]
  interactiveDiscoveryShortlist?: PersistedInteractiveDiscoveryShortlist
}

type TaskGraphIdentity = {
  sessionId: string
  graphItemId: string
  turnId: string
  rootTaskId: string
  revision: number
}

type PersistedInteractiveDiscoveryShortlist = {
  schemaVersion: 1
  status: 'completed'
  items: Array<{ jobId: string; score: number; evidenceIds: string[] }>
  failures: []
}

type InteractiveDiscoveryShortlistResponse = {
  identity: TaskGraphIdentity
  result: PersistedInteractiveDiscoveryShortlist
}

type PlanLedgerResponse = {
  identity: TaskGraphIdentity
  projection: PlanLedger
}

type AcceptedTaskLookup = {
  sessionId: string
  taskIds: string[]
  identity: TaskGraphIdentity
}

type TaskLookupDiagnostic = {
  mode: 'default' | 'live' | 'snapshot-tail'
  session: 'trace' | 'other'
  selectors: TaskGraphSelectorResult['kind']
  revision: number | null
  identityMatchesFinalTrace: boolean | null
  taskIdCount: number
  taskIdsMatchFinalTrace: boolean
  outcome: 'pending' | 'task_list' | 'invalid_task_ids' | 'invalid_selectors' | 'missing_task_ids' | 'unversioned' | 'identity_or_task_ids_mismatch' | 'ledger_unavailable' | 'ledger_returned'
}

type TaskGraphSelectorResult =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'legacy'; revision: number }
  | { kind: 'complete'; identity: TaskGraphIdentity }

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function isBoundedTaskGraphFinalDisplayText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
    || new TextEncoder().encode(value).byteLength > 4_096
    || !value.startsWith('Task-reported results:\n') || value.includes('\r') || value.includes('\0')
    || value.includes(DISCOVERY_RAW_MODEL_SENTINEL) || value === DISCOVERY_RAW_CANDIDATE_ENVELOPE) return false
  const lines = value.split('\n')
  const taskStatesMatches = lines.flatMap((line, index) => line.startsWith('Task states:') ? [index] : [])
  const taskStatesIndex = taskStatesMatches[0] ?? -1
  const blankLineIndexes = lines.flatMap((line, index) => line.length === 0 ? [index] : [])
  const adviceHeaderIndexes = lines.flatMap((line, index) => line === DISCOVERY_FINAL_ADVICE_HEADER ? [index] : [])
  if (lines.at(-1) !== DISCOVERY_FINAL_LIMITATION || taskStatesMatches.length !== 1 || adviceHeaderIndexes.length > 1) return false
  let previousIndex = 0
  for (const label of DISCOVERY_FINAL_SECTION_LABELS) {
    const matches = lines.flatMap((line, index) => line.startsWith(label) ? [index] : [])
    if (matches.length !== 1 || matches[0]! <= previousIndex) return false
    previousIndex = matches[0]!
  }
  if (taskStatesIndex <= previousIndex) return false
  const adviceHeaderIndex = adviceHeaderIndexes[0]
  const footerIndex = lines.length - 1
  const expectedBlankIndexes = new Set<number>()
  if (lines[taskStatesIndex - 1] === '') expectedBlankIndexes.add(taskStatesIndex - 1)
  if (adviceHeaderIndex !== undefined) {
    if (adviceHeaderIndex <= taskStatesIndex || adviceHeaderIndex >= footerIndex || lines[adviceHeaderIndex - 1] !== '') return false
    const adviceLines = lines.slice(adviceHeaderIndex + 1, footerIndex)
    if (adviceLines.length < 1 || adviceLines.length > 3 || new Set(adviceLines).size !== adviceLines.length
      || adviceLines.some(line => !DISCOVERY_FINAL_ADVICE_LINES.has(line))) return false
    expectedBlankIndexes.add(adviceHeaderIndex - 1)
  }
  if (blankLineIndexes.length !== expectedBlankIndexes.size || blankLineIndexes.some(index => !expectedBlankIndexes.has(index))) return false
  const taskOutcomeLines = lines.slice(taskStatesIndex, adviceHeaderIndex === undefined ? footerIndex : adviceHeaderIndex - 1)
  if (!validTaskGraphFinalStateLines(taskOutcomeLines)) return false
  return true
}

function validTaskGraphFinalStateLines(lines: readonly string[]): boolean {
  if (lines.length === 1 && ['Task states: unavailable.', 'Task states: no business tasks recorded.'].includes(lines[0]!)) return true
  if (lines.length < 2 || lines[0] !== 'Task states:') return false
  const outcome = /^(?:Analysis|Preparation|Review|Search|Draft writing|Other): [1-9]\d* (?:queued|running|retrying|waiting|waiting for user|completed|failed|interrupted|cancelled|closed) tasks?; (?:valid structured result reported (?:completed|partial)|structured result missing|structured result invalid|no terminal structured result yet|task type omitted from result details)\.$/
  return lines.slice(1).every(line => outcome.test(line))
}

function expectRejectedDisplayMutation(value: string, before: string, after: string): void {
  const changed = value.replace(before, after)
  expect(changed).not.toBe(value)
  expect(isBoundedTaskGraphFinalDisplayText(changed)).toBe(false)
}

function planLedgerEnumLabel(locale: 'en' | 'zh', group: 'readiness' | 'status', value: string): string {
  const suffix = value.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
  return taskGraphPlanLabel(locale, `agent.taskGraph.${group}.${suffix}` as TaskGraphPlanLabelKey)
}

function isPersistedGraphNode(value: unknown): value is PersistedGraphNode {
  const node = record(value)
  return !!node && typeof node.key === 'string' && typeof node.templateId === 'string' && typeof node.goal === 'string'
    && typeof node.taskId === 'string' && Number.isSafeInteger(node.depth)
    && Array.isArray(node.successCriteria) && node.successCriteria.every(value => typeof value === 'string')
    && Array.isArray(node.dependsOn) && node.dependsOn.every(value => typeof value === 'string')
}

function parsePersistedGraphItem(value: unknown): PersistedTaskGraphItem | null {
  const item = record(value)
  const content = record(item?.content)
  const nodes = Array.isArray(content?.nodes) && content.nodes.every(isPersistedGraphNode) ? content.nodes : null
  if (!item || item.schemaVersion !== SCHEMA || typeof item.id !== 'string' || typeof item.sessionId !== 'string'
    || typeof item.turnId !== 'string' || item.type !== 'task_graph' || typeof item.taskId !== 'string'
    || !Number.isSafeInteger(item.revision) || !content || content.schemaVersion !== GRAPH_SCHEMA || !nodes
    || typeof item.status !== 'string' || (item.phase !== null && typeof item.phase !== 'string')
    || (item.stepId !== null && typeof item.stepId !== 'string')
    || ![item.startedAt, item.completedAt].every(value => value === null || typeof value === 'string')
    || typeof item.createdAt !== 'string' || typeof item.updatedAt !== 'string') return null
  return { ...item, content: { schemaVersion: GRAPH_SCHEMA, nodes } } as unknown as PersistedTaskGraphItem
}

function isValidPersistedGraphEventTaskId(
  event: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
  item: PersistedTaskGraphItem | null,
  rootTaskId: string,
): boolean {
  if (!event || !payload || !item) return false
  if (payload.kind === 'proposal') return event.taskId === rootTaskId
  if (payload.kind !== 'lifecycle') return false
  const nodeKey = record(payload.event)?.nodeKey
  return typeof nodeKey === 'string'
    && item.content.nodes.some(node => node.key === nodeKey && node.taskId === event.taskId)
}

function parsePersistedTrace(value: unknown): PersistedPlanLedgerTrace | null {
  const envelope = record(value)
  const ledger = parsePlanLedger(envelope?.planLedger)
  const graphItem = parsePersistedGraphItem(envelope?.graphItem)
  const initialGraphItem = parsePersistedGraphItem(envelope?.initialGraphItem)
  const content = graphItem?.content
  const nodes = content?.nodes
  const initialContent = initialGraphItem?.content
  const initialNodes = initialContent?.nodes
  const rawGraphEvents = Array.isArray(envelope?.graphEvents) ? envelope.graphEvents.map(record) : null
  const rawTasks = Array.isArray(envelope?.tasks) ? envelope.tasks.map(record) : null
  const rootTaskId = envelope?.rootTaskId
  if (envelope?.schemaVersion !== TRACE_SCHEMA || !ledger || typeof rootTaskId !== 'string' || !graphItem || !content || !nodes || !rawTasks
    || graphItem.sessionId !== ledger.sessionId || graphItem.taskId !== rootTaskId
    || graphItem.revision !== ledger.revision
    || nodes.length !== ledger.nodes.length || nodes.some((node, index) => node.key !== ledger.nodes[index]?.key || node.goal !== ledger.nodes[index]?.goal)
    || !initialGraphItem || initialGraphItem.id !== graphItem.id || initialGraphItem.sessionId !== graphItem.sessionId
    || initialGraphItem.turnId !== graphItem.turnId || initialGraphItem.taskId !== rootTaskId
    || initialGraphItem.revision >= graphItem.revision || !initialContent || !initialNodes || initialNodes.length === 0
    || !rawGraphEvents || rawGraphEvents.length !== graphItem.revision - initialGraphItem.revision
    || !Array.isArray(rawTasks)) return null

  const graphEvents: PersistedGraphEvent[] = []
  let previousSequence = 0n
  for (let index = 0; index < rawGraphEvents.length; index += 1) {
    const event = rawGraphEvents[index]
    const payload = record(event?.payload)
    const item = parsePersistedGraphItem(payload?.item)
    const sequence = typeof event?.sequence === 'string' && /^(0|[1-9]\d*)$/.test(event.sequence)
      ? BigInt(event.sequence)
      : null
    const expectedRevision = initialGraphItem.revision + index + 1
    if (!event || event.schemaVersion !== SCHEMA || typeof event.id !== 'string'
      || event.sessionId !== graphItem.sessionId || event.turnId !== graphItem.turnId
      || event.itemId !== graphItem.id || !isValidPersistedGraphEventTaskId(event, payload, item, rootTaskId)
      || event.type !== 'item.delta'
      || typeof event.actor !== 'string' || typeof event.correlationId !== 'string'
      || (event.causationId !== null && typeof event.causationId !== 'string')
      || (event.idempotencyKey !== null && typeof event.idempotencyKey !== 'string')
      || sequence === null || sequence <= previousSequence
      || (payload?.kind !== 'lifecycle' && payload?.kind !== 'proposal')
      || payload.revision !== expectedRevision || !item || item.id !== graphItem.id
      || item.sessionId !== graphItem.sessionId || item.turnId !== graphItem.turnId
      || item.taskId !== rootTaskId || item.revision !== expectedRevision) return null
    previousSequence = sequence
    graphEvents.push(event as unknown as PersistedGraphEvent)
  }
  const lastGraphEventItem = parsePersistedGraphItem(record(graphEvents.at(-1)?.payload)?.item)
  if (!lastGraphEventItem || JSON.stringify(lastGraphEventItem.content) !== JSON.stringify(graphItem.content)) return null

  const tasks: PersistedTaskRouteRow[] = []
  for (const task of rawTasks) {
    if (!task || task.schemaVersion !== SCHEMA || typeof task.id !== 'string' || task.sessionId !== ledger.sessionId
      || task.turnId !== graphItem.turnId || typeof task.rootTaskId !== 'string'
      || task.rootTaskId !== rootTaskId || (task.parentTaskId !== null && typeof task.parentTaskId !== 'string')
      || typeof task.path !== 'string' || typeof task.role !== 'string' || typeof task.taskType !== 'string'
      || typeof task.status !== 'string' || typeof task.goal !== 'string' || typeof task.hasResult !== 'boolean'
      || (task.confidence !== null && typeof task.confidence !== 'number')
      || (task.failureReason !== null && typeof task.failureReason !== 'string')
      || typeof task.createdAt !== 'string' || typeof task.updatedAt !== 'string' || Object.hasOwn(task, 'result')) return null
    tasks.push(task as unknown as PersistedTaskRouteRow)
  }
  const persistedTaskIds = new Set(tasks.map(task => task.id))
  const root = tasks.find(task => task.id === rootTaskId)
  if (persistedTaskIds.size !== tasks.length || tasks.length !== nodes.length + 1 || !root || root.parentTaskId !== null
    || nodes.some(node => !persistedTaskIds.has(node.taskId)
      || tasks.find(task => task.id === node.taskId)?.parentTaskId !== rootTaskId)) return null

  return {
    schemaVersion: TRACE_SCHEMA,
    planLedger: ledger,
    rootTaskId,
    graphItem,
    initialGraphItem,
    graphEvents,
    tasks,
  }
}

function parsePersistedDiscoveryShortlist(value: unknown): PersistedInteractiveDiscoveryShortlist | null {
  const result = record(value)
  if (!result || Object.keys(result).sort().join(',') !== 'failures,items,schemaVersion,status'
    || result.schemaVersion !== 1 || result.status !== 'completed' || !Array.isArray(result.failures)
    || result.failures.length !== 0 || !Array.isArray(result.items) || result.items.length < 1 || result.items.length > 3) return null
  const items: PersistedInteractiveDiscoveryShortlist['items'] = []
  for (const value of result.items) {
    const item = record(value)
    if (!item || Object.keys(item).sort().join(',') !== 'evidenceIds,jobId,score'
      || typeof item.jobId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(item.jobId)
      || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.score < 0 || item.score > 10
      || !Array.isArray(item.evidenceIds) || item.evidenceIds.length < 1 || item.evidenceIds.length > 50
      || item.evidenceIds.some(id => typeof id !== 'string' || id.length < 1 || id.length > 256)
      || new Set(item.evidenceIds).size !== item.evidenceIds.length) return null
    items.push({ jobId: item.jobId, score: item.score, evidenceIds: [...item.evidenceIds] as string[] })
  }
  if (new Set(items.map(item => item.jobId)).size !== items.length
    || items.some((item, index) => index > 0 && (items[index - 1]!.score < item.score
      || (items[index - 1]!.score === item.score && items[index - 1]!.jobId >= item.jobId)))) return null
  return { schemaVersion: 1, status: 'completed', items, failures: [] }
}

function parsePersistedDiscoveryTrace(value: unknown): PersistedPlanLedgerTrace | null {
  const envelope = record(value)
  if (!envelope || Object.keys(envelope).sort().join(',') !== 'finalOutcome,graph,graphItemId,graphRevision,interactiveDiscoveryShortlist,planLedger,rootTaskId,schemaVersion,sessionId,tasks,turnId') return null
  const sessionId = envelope?.sessionId, turnId = envelope?.turnId, rootTaskId = envelope?.rootTaskId
  const graphItemId = envelope?.graphItemId, graphRevision = envelope?.graphRevision
  const graphSnapshot = parseTaskGraphSnapshot(envelope?.graph)
  const ledger = parsePlanLedger(envelope?.planLedger)
  const shortlist = parsePersistedDiscoveryShortlist(envelope?.interactiveDiscoveryShortlist)
  const rawTasks = Array.isArray(envelope?.tasks) ? envelope.tasks.map(record) : null
  const outcome = record(envelope?.finalOutcome)
  // The Worker producer verifies the owner-scoped current binding and saved final copies before writing this trace; this consumer checks the bounded display wire format and persisted identities.
  if (envelope?.schemaVersion !== DISCOVERY_TRACE_SCHEMA || typeof sessionId !== 'string' || typeof turnId !== 'string'
    || typeof rootTaskId !== 'string' || typeof graphItemId !== 'string' || !Number.isSafeInteger(graphRevision)
    || !graphSnapshot || !ledger || !shortlist || !rawTasks || outcome?.turnStatus !== 'completed'
    || Object.keys(outcome).sort().join(',') !== 'response,turnStatus' || !isBoundedTaskGraphFinalDisplayText(outcome.response)
    || ledger.sessionId !== sessionId || ledger.revision !== graphRevision || graphSnapshot.nodes.length !== ledger.nodes.length) return null

  const graphContent = { schemaVersion: GRAPH_SCHEMA, nodes: graphSnapshot.nodes }
  const graphItem = parsePersistedGraphItem({
    schemaVersion: SCHEMA,
    id: graphItemId,
    sessionId,
    turnId,
    stepId: null,
    taskId: rootTaskId,
    type: 'task_graph',
    status: 'completed',
    phase: null,
    revision: graphRevision,
    content: graphContent,
    startedAt: null,
    completedAt: null,
    createdAt: TIME,
    updatedAt: TIME,
  })
  if (!graphItem) return null

  const tasks: PersistedTaskRouteRow[] = []
  for (const task of rawTasks) {
    const taskKeys = task ? Object.keys(task).sort().join(',') : ''
    if (!task || (taskKeys !== 'confidence,failureReason,goal,hasResult,id,parentTaskId,path,role,rootTaskId,sessionId,status,taskType,turnId'
      && taskKeys !== 'confidence,failureReason,goal,hasResult,id,parentTaskId,path,role,rootTaskId,sessionId,status,structuredEvidencePreview,taskType,turnId')
      || typeof task.id !== 'string' || task.sessionId !== sessionId
      || task.turnId !== turnId || task.rootTaskId !== rootTaskId
      || (task.parentTaskId !== null && typeof task.parentTaskId !== 'string')
      || typeof task.path !== 'string' || typeof task.role !== 'string' || typeof task.taskType !== 'string'
      || typeof task.status !== 'string' || typeof task.goal !== 'string' || typeof task.hasResult !== 'boolean'
      || (task.confidence !== null && typeof task.confidence !== 'number')
      || (task.failureReason !== null && typeof task.failureReason !== 'string')
      || Object.hasOwn(task, 'result')) return null
    tasks.push({
      ...task,
      schemaVersion: SCHEMA,
      createdAt: TIME,
      updatedAt: TIME,
    } as unknown as PersistedTaskRouteRow)
  }
  const taskIds = new Set(tasks.map(task => task.id))
  const root = tasks.find(task => task.id === rootTaskId)
  if (taskIds.size !== tasks.length || tasks.length !== graphSnapshot.nodes.length + 1 || !root
    || root.parentTaskId !== null || root.role !== 'orchestrator' || root.taskType !== 'root'
    || graphSnapshot.nodes.some(node => !taskIds.has(node.taskId)
      || tasks.find(task => task.id === node.taskId)?.parentTaskId !== rootTaskId)) return null

  const projected = projectPlanLedger({ sessionId, revision: graphRevision, rootTaskId, graph: graphContent, tasks })
  if (!projected || JSON.stringify(projected) !== JSON.stringify(ledger)) return null
  return {
    schemaVersion: TRACE_SCHEMA,
    planLedger: ledger,
    rootTaskId,
    graphItem,
    initialGraphItem: graphItem,
    graphEvents: [],
    tasks,
    interactiveDiscoveryShortlist: shortlist,
  }
}

test('accepts renderer-grounded TaskGraph display with optional bounded advice and rejects forged output', () => {
  const noAdvice = DISCOVERY_NO_ADVICE_FINAL_DISPLAY_TEXT
  const threeAdvice = DISCOVERY_THREE_ADVICE_FINAL_DISPLAY_TEXT
  expect(buildGroundedTaskGraphFinalResponse(DISCOVERY_NO_ADVICE_DISPLAY_BINDING)).toBe(noAdvice)
  expect(buildGroundedTaskGraphFinalResponse(DISCOVERY_THREE_ADVICE_DISPLAY_BINDING)).toBe(threeAdvice)
  expect(isBoundedTaskGraphFinalDisplayText(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT)).toBe(true)
  expect(isBoundedTaskGraphFinalDisplayText(noAdvice)).toBe(true)
  expect(noAdvice).not.toContain(DISCOVERY_RAW_MODEL_SENTINEL)
  expect(noAdvice.split('\n').filter(line => line.length === 0)).toHaveLength(1)
  expect(isBoundedTaskGraphFinalDisplayText(threeAdvice)).toBe(true)
  expect(threeAdvice).toContain(DISCOVERY_FINAL_ADVICE_HEADER)
  expect(threeAdvice).not.toContain(DISCOVERY_RAW_MODEL_SENTINEL)
  expect(threeAdvice).not.toContain('private-discovery-job')
  expect(new TextEncoder().encode(threeAdvice).byteLength).toBeLessThanOrEqual(4_096)
  const threeAdviceLines = threeAdvice.slice(threeAdvice.indexOf(`${DISCOVERY_FINAL_ADVICE_HEADER}\n`) + DISCOVERY_FINAL_ADVICE_HEADER.length + 1,
    threeAdvice.lastIndexOf(`\n${DISCOVERY_FINAL_LIMITATION}`)).split('\n')
  expect(threeAdviceLines).toEqual([
    'Inspect the reported Analysis task outcome.',
    'Inspect the reported Preparation task outcome.',
    'View the reported Search results.',
  ])
  const threeAdviceLinesText = threeAdvice.split('\n')
  const taskStatesIndex = threeAdviceLinesText.findIndex(line => line.startsWith('Task states:'))
  const adviceHeaderIndex = threeAdviceLinesText.indexOf(DISCOVERY_FINAL_ADVICE_HEADER)
  expect(threeAdviceLinesText.flatMap((line, index) => line.length === 0 ? [index] : []))
    .toEqual([taskStatesIndex - 1, adviceHeaderIndex - 1])
  const oneAdvice = threeAdvice.replace(`${threeAdviceLines[1]}\n${threeAdviceLines[2]}\n${DISCOVERY_FINAL_LIMITATION}`, DISCOVERY_FINAL_LIMITATION)
  expect(oneAdvice).not.toBe(threeAdvice)
  expect(isBoundedTaskGraphFinalDisplayText(oneAdvice)).toBe(true)
  expect(isBoundedTaskGraphFinalDisplayText(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT)).toBe(true)
  expect(isBoundedTaskGraphFinalDisplayText(DISCOVERY_RAW_CANDIDATE_ENVELOPE)).toBe(false)
  expect(isBoundedTaskGraphFinalDisplayText(DISCOVERY_RAW_MODEL_SENTINEL)).toBe(false)
  expect(isBoundedTaskGraphFinalDisplayText('')).toBe(false)
  expect(isBoundedTaskGraphFinalDisplayText(' ')).toBe(false)
  expectRejectedDisplayMutation(threeAdvice,
    `${DISCOVERY_FINAL_ADVICE_HEADER}\n`, `${DISCOVERY_FINAL_ADVICE_HEADER}\n${DISCOVERY_FINAL_ADVICE_HEADER}\n`,
  )
  expectRejectedDisplayMutation(threeAdvice, threeAdviceLines[1]!, threeAdviceLines[0]!)
  expectRejectedDisplayMutation(threeAdvice, threeAdviceLines[1]!, 'Retry the failed tasks immediately.')
  expectRejectedDisplayMutation(threeAdvice,
    `${threeAdviceLines[2]}\n${DISCOVERY_FINAL_LIMITATION}`,
    `${threeAdviceLines[2]}\nInspect the recorded material review marked needs revision.\n${DISCOVERY_FINAL_LIMITATION}`,
  )
  const adviceRemoved = threeAdvice.replace(`\n\n${DISCOVERY_FINAL_ADVICE_HEADER}\n${threeAdviceLines.join('\n')}`, '')
  expect(adviceRemoved).not.toBe(threeAdvice)
  const adviceMovedBeforeTaskStates = adviceRemoved.replace(
    '\n\nTask states:', `\n\n${DISCOVERY_FINAL_ADVICE_HEADER}\n${threeAdviceLines[0]}\n\nTask states:`,
  )
  expect(adviceMovedBeforeTaskStates).not.toBe(adviceRemoved)
  expect(isBoundedTaskGraphFinalDisplayText(adviceMovedBeforeTaskStates)).toBe(false)
  expectRejectedDisplayMutation(threeAdvice,
    `${threeAdviceLines[2]}\n${DISCOVERY_FINAL_LIMITATION}`,
    `${threeAdviceLines[2]}\n${'x'.repeat(4_097)}\n${DISCOVERY_FINAL_LIMITATION}`,
  )
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, 'Task-reported results:', 'Task results:')
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, 'Reviewer outcomes: not requested.\n', '')
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, DISCOVERY_FINAL_LIMITATION, 'Prepared materials do not confirm submission.')
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, 'Task-reported results:\n', 'Task-reported results:\n\n')
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, 'Task states: no business tasks recorded.', 'Task states: no business tasks recorded.\n')
  const oversizedUtf8 = DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT.replace('Task states:', `Task states: ${'é'.repeat(2_000)}`)
  expect(oversizedUtf8).not.toBe(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT)
  expect(oversizedUtf8.length).toBeLessThan(4_096)
  expect(new TextEncoder().encode(oversizedUtf8).byteLength).toBeGreaterThan(4_096)
  expect(isBoundedTaskGraphFinalDisplayText(oversizedUtf8)).toBe(false)
  expectRejectedDisplayMutation(DISCOVERY_TASK_GRAPH_FINAL_DISPLAY_TEXT, DISCOVERY_FINAL_LIMITATION,
    `${'x'.repeat(4_097)}\n${DISCOVERY_FINAL_LIMITATION}`)
})

// CI wraps the public ledger with persisted TaskGraph/task identities for this browser-only handoff.
const traceArtifactPath = process.env.AGENT_PLAN_LEDGER_TRACE_ARTIFACT_PATH
const traceArtifact = traceArtifactPath ? parsePersistedTrace(JSON.parse(readFileSync(traceArtifactPath, 'utf8')) as unknown) : null
if (traceArtifactPath && (!traceArtifact || traceArtifact.planLedger.revision < 2 || traceArtifact.planLedger.nodes.length < 2)) {
  throw new Error('The Worker process-restart trace artifact or its persisted identity envelope is missing or invalid.')
}
const discoveryTraceArtifactPath = process.env.AGENT_INTERACTIVE_DISCOVERY_TRACE_ARTIFACT_PATH
const discoveryTraceArtifact = discoveryTraceArtifactPath
  ? parsePersistedDiscoveryTrace(JSON.parse(readFileSync(discoveryTraceArtifactPath, 'utf8')) as unknown)
  : null
if (discoveryTraceArtifactPath && !discoveryTraceArtifact) {
  throw new Error('The Worker interactive-discovery trace artifact or its persisted Plan Ledger/shortlist identity is missing or invalid.')
}

function json(route: Route, data: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
}

function taskGraphItem(sessionId: string, turnId: string, rootTaskId: string, id: string, nodeKey: string, childTaskId: string, goal: string, revision: number) {
  return {
    schemaVersion: SCHEMA,
    id,
    sessionId,
    turnId,
    stepId: null,
    taskId: rootTaskId,
    type: 'task_graph',
    status: 'streaming',
    phase: 'commentary',
    revision,
    content: {
      schemaVersion: GRAPH_SCHEMA,
      nodes: [{ key: nodeKey, templateId: 'scout', goal, successCriteria: ['Persist employer evidence'], dependsOn: [], depth: 1, taskId: childTaskId }],
    },
    startedAt: TIME,
    completedAt: null,
    createdAt: TIME,
    updatedAt: TIME,
    sequence: null,
  }
}

function graphIdentity(graph: PersistedTaskGraphItem): TaskGraphIdentity {
  return {
    sessionId: graph.sessionId,
    graphItemId: graph.id,
    turnId: graph.turnId,
    rootTaskId: graph.taskId,
    revision: graph.revision,
  }
}

function parseTaskGraphIdentity(value: unknown): TaskGraphIdentity | null {
  const identity = record(value)
  if (!identity || typeof identity.sessionId !== 'string' || typeof identity.graphItemId !== 'string'
    || typeof identity.turnId !== 'string' || typeof identity.rootTaskId !== 'string'
    || !Number.isSafeInteger(identity.revision)) return null
  return {
    sessionId: identity.sessionId,
    graphItemId: identity.graphItemId,
    turnId: identity.turnId,
    rootTaskId: identity.rootTaskId,
    revision: identity.revision as number,
  }
}

function graphTaskIds(graph: PersistedTaskGraphItem): string[] {
  return [...new Set([graph.taskId, ...graph.content.nodes.map(node => node.taskId)])]
}

function parseTaskGraphSelectors(url: URL, sessionId: string): TaskGraphSelectorResult {
  const names = ['graphItemId', 'graphTurnId', 'rootTaskId', 'graphRevision'] as const
  const values = names.map(name => url.searchParams.getAll(name))
  if (values.every(entries => entries.length === 0)) return { kind: 'none' }
  if (values.slice(0, 3).every(entries => entries.length === 0)) {
    const revisions = values[3]!
    const revision = Number(revisions[0])
    return revisions.length === 1 && revisions[0] !== '' && Number.isSafeInteger(revision)
      && revision > 0 && String(revision) === revisions[0]
      ? { kind: 'legacy', revision }
      : { kind: 'invalid' }
  }
  if (values.some(entries => entries.length !== 1 || entries[0] === '')) return { kind: 'invalid' }
  const [graphItemId, turnId, rootTaskId, revisionText] = values.map(entries => entries[0]!)
  const identifiers = [graphItemId, turnId, rootTaskId]
  const revision = Number(revisionText)
  if (identifiers.some(value => value.length > 128 || value.trim() !== value)
    || !Number.isSafeInteger(revision) || revision < 1 || String(revision) !== revisionText) return { kind: 'invalid' }
  return { kind: 'complete', identity: { sessionId, graphItemId, turnId, rootTaskId, revision } }
}

function sameIdentity(left: TaskGraphIdentity, right: TaskGraphIdentity): boolean {
  return left.sessionId === right.sessionId && left.graphItemId === right.graphItemId
    && left.turnId === right.turnId && left.rootTaskId === right.rootTaskId && left.revision === right.revision
}

function sameTaskIdSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left)
  return leftSet.size === left.length && leftSet.size === right.length && right.every(id => leftSet.has(id))
}

function persistedTask(
  sessionId: string,
  turnId: string,
  rootTaskId: string,
  id: string,
  parentTaskId: string | null,
  path: string,
  role: string,
  taskType: string,
  status: string,
  goal: string,
): PersistedTaskRouteRow {
  return {
    schemaVersion: SCHEMA,
    id,
    sessionId,
    turnId,
    rootTaskId,
    parentTaskId,
    path,
    role,
    taskType,
    status,
    goal,
    confidence: null,
    failureReason: null,
    hasResult: false,
    createdAt: TIME,
    updatedAt: TIME,
  }
}

function persistedTraceParserFixture(): PersistedPlanLedgerTrace {
  const sessionId = 'trace-parser-session'
  const turnId = 'trace-parser-turn'
  const rootTaskId = 'trace-parser-root'
  const childTaskId = 'trace-parser-child'
  const itemId = 'trace-parser-item'
  const nodeKey = 'trace-parser-node'
  const goal = 'Review employer profiles'
  const graphItem = parsePersistedGraphItem(taskGraphItem(sessionId, turnId, rootTaskId, itemId, nodeKey, childTaskId, goal, 3))
  const initialGraphItem = parsePersistedGraphItem(taskGraphItem(sessionId, turnId, rootTaskId, itemId, nodeKey, childTaskId, goal, 1))
  const proposalItem = parsePersistedGraphItem(taskGraphItem(sessionId, turnId, rootTaskId, itemId, nodeKey, childTaskId, goal, 2))
  if (!graphItem || !initialGraphItem || !proposalItem) throw new Error('Invalid persisted trace parser fixture item.')
  const graphEvent = (
    revision: number,
    taskId: string,
    kind: 'proposal' | 'lifecycle',
    item: PersistedTaskGraphItem,
    lifecycleEvent?: Record<string, unknown>,
  ): PersistedGraphEvent => ({
    schemaVersion: SCHEMA,
    id: `trace-parser-event-${revision}`,
    sessionId,
    turnId,
    itemId,
    taskId,
    type: 'item.delta',
    actor: 'orchestrator',
    correlationId: turnId,
    causationId: null,
    idempotencyKey: null,
    sequence: String(revision),
    payload: { kind, revision, item, ...(lifecycleEvent ? { event: lifecycleEvent } : {}) },
  })

  const planLedger: PlanLedger = {
    schemaVersion: 'agent-harness.v2.plan-ledger',
    sessionId,
    revision: 3,
    goal: 'Plan employer research',
    nodes: [{
      key: nodeKey,
      goal,
      status: 'running',
      resultAvailable: false,
      evidencePreview: null,
      readiness: 'active',
      dependencies: [],
    }],
  }
  const task = (id: string, parentTaskId: string | null, path: string, role: string, taskType: string, taskGoal: string) => ({
    schemaVersion: SCHEMA,
    id,
    sessionId,
    turnId,
    rootTaskId,
    parentTaskId,
    path,
    role,
    taskType,
    status: 'running',
    goal: taskGoal,
    confidence: null,
    failureReason: null,
    hasResult: false,
    createdAt: TIME,
    updatedAt: TIME,
  })

  return {
    schemaVersion: TRACE_SCHEMA,
    planLedger,
    rootTaskId,
    graphItem,
    initialGraphItem,
    graphEvents: [
      graphEvent(2, rootTaskId, 'proposal', proposalItem),
      graphEvent(3, childTaskId, 'lifecycle', graphItem, { type: 'task.started', nodeKey }),
    ],
    tasks: [
      task(rootTaskId, null, 'root', 'orchestrator', 'root', 'Plan employer research'),
      task(childTaskId, rootTaskId, 'root/research', 'scout', 'research', goal),
    ],
  }
}

function mountedFinalTaskGraphSourceFixture(sessionId: string, turnId: string) {
  const userId = 'task-graph-fixture-user'
  const finalItemId = 'fixture-final-cover-letter-item'
  const rootTaskId = 'fixture-final-cover-letter-root'
  const writerTaskId = 'fixture-final-cover-letter-writer'
  const jobId = 'fixture-final-cover-letter-job'
  const graphRevision = 7
  const goal = 'Write a cover letter for Fixture Systems'
  const artifactRef: FinalTaskGraphArtifactRef = {
    artifactId: 'fixture-final-cover-letter-artifact',
    version: 3,
    contentHash: `sha256:${'a'.repeat(64)}`,
    sourceDigest: `sha256:${'b'.repeat(64)}`,
  }
  const sourceKey = canonicalTaskGraphSourceKey(finalItemId, graphRevision, 0)
  const proofInput = finalTaskGraphArtifactProofInput(sourceKey, artifactRef)
  if (!proofInput) throw new Error('Could not bind the final cover-letter fixture proof.')
  const source = {
    sourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed', resultState: 'valid',
    roleResultStatus: 'completed',
    artifactVersionProof: `avp_${createHash('sha256').update(proofInput, 'utf8').digest('hex')}`,
  } as const
  const taskGraphSources = {
    schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
    graphRevision,
    historicalNodeIndices: [],
    retiredNodeIndices: [],
    sources: [source],
  }
  const finalItem = {
    schemaVersion: SCHEMA,
    id: finalItemId,
    sessionId,
    turnId,
    stepId: null,
    taskId: rootTaskId,
    type: 'agent_message',
    status: 'completed',
    phase: 'final_answer',
    revision: 1,
    content: { text: 'The final cover-letter draft is ready.', taskGraphSources },
    startedAt: TIME,
    completedAt: TIME,
    createdAt: TIME,
    updatedAt: TIME,
    sequence: null,
  }
  const graph = {
    id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId,
    type: 'task_graph', revision: graphRevision,
    content: { schemaVersion: GRAPH_SCHEMA, nodes: [{
      key: 'cover-letter', templateId: 'cover_letter_writer', goal,
      successCriteria: ['Save a reviewable cover letter draft'], dependsOn: [], depth: 1, taskId: writerTaskId,
    }] },
  }
  const writerResult = {
    status: 'completed', stepCount: 1, toolCallCount: 1,
    structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: 'writer', status: 'completed', artifactRef },
  }
  const taskRows = [
    { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
      status: 'completed', goal: 'Prepare the selected-job draft', context: null, result: null, hasResult: false, updatedAt: TIME },
    { id: writerTaskId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'writer', taskType: 'cover_letter_draft',
      status: 'completed', goal, context: { selectedJobPreparation: { jobId } }, result: writerResult, hasResult: true, updatedAt: TIME },
  ]
  const ownerSession = { id: sessionId, userId }
  const completedTurn = { id: turnId, sessionId, userId, status: 'completed', rootTaskId }
  const detail = projectFinalTaskGraphSourceDetail({ userId, sessionId, finalItemId, sourceKey,
    session: ownerSession, finalItem, turn: completedTurn, graphRows: [graph], taskRows })
  const candidate = finalTaskGraphSourceArtifactCandidate({ source, sourceKey, graphRevision, graph,
    sessionId, turnId, rootTaskId, taskRows })
  const artifactVersion = candidate ? verifiedFinalTaskGraphSourceArtifactRef(candidate, [{
    ...candidate.artifactRef, userId, sessionId, jobId, artifactType: 'cover_letter', taskId: candidate.artifactTaskId,
  }], { userId, sessionId }) : null
  if (!detail || !artifactVersion) throw new Error('Could not build the exact owned final-source fixture.')
  return { finalItem, finalItemId, sourceKey, detail: { task: { ...detail, artifactRef: artifactVersion } }, artifactRef: artifactVersion }
}

async function installTaskGraphFixture(page: Page, persistedTrace: PersistedPlanLedgerTrace) {
  const persistedLedger = persistedTrace.planLedger
  const persistedGraphItem = persistedTrace.graphItem
  const SESSION_A = persistedLedger.sessionId
  const PLAN_REVISION = persistedLedger.revision
  const GOAL_A = persistedLedger.goal ?? persistedTrace.tasks.find(task => task.id === persistedTrace.rootTaskId)?.goal ?? 'Persisted TaskGraph plan'
  const expectedTaskIds = graphTaskIds(persistedGraphItem)
  const sessionAGraphs = [persistedTrace.initialGraphItem, ...persistedTrace.graphEvents
    .map(event => parsePersistedGraphItem(record(event.payload)?.item)), persistedGraphItem]
    .filter((graph): graph is PersistedTaskGraphItem => graph !== null)
    .filter((graph, index, graphs) => graphs.findIndex(candidate => sameIdentity(graphIdentity(candidate), graphIdentity(graph))) === index)
  const graphsBySession = new Map<string, PersistedTaskGraphItem[]>([[SESSION_A, sessionAGraphs]])
  const tasksBySession = new Map<string, PersistedTaskRouteRow[]>([[SESSION_A, persistedTrace.tasks]])
  const persistedShortlist: InteractiveDiscoveryShortlistResponse | null = persistedTrace.interactiveDiscoveryShortlist
    ? { identity: graphIdentity(persistedGraphItem), result: persistedTrace.interactiveDiscoveryShortlist }
    : null
  let deliveryMode: 'default' | 'live' | 'snapshot-tail' = 'default'
  let releaseLiveDelta!: () => void
  const liveDeltaGate = new Promise<void>(resolve => { releaseLiveDelta = resolve })
  let releaseSnapshotTail!: () => void
  const snapshotTailGate = new Promise<void>(resolve => { releaseSnapshotTail = resolve })
  let releaseSnapshotClose!: () => void
  const snapshotCloseGate = new Promise<void>(resolve => { releaseSnapshotClose = resolve })
  const fixture = {
    sessionA: SESSION_A,
    planRevision: PLAN_REVISION,
    persistedLedger,
    traceGraphIdentities: sessionAGraphs.map(graphIdentity),
    expectedTaskIds,
    eventRequests: new Map<string, Array<string | null>>(),
    requestsByMode: new Map<string, Array<string | null>>(),
    planLedgers: new Map<string, PlanLedgerResponse | null>(),
    discoveryShortlistResponses: [] as InteractiveDiscoveryShortlistResponse[],
    acceptedTaskLookups: [] as AcceptedTaskLookup[],
    taskLookupDiagnostics: [] as TaskLookupDiagnostic[],
    forbiddenApiRequests: [] as string[],
    externalRequests: [] as string[],
    setDeliveryMode(mode: 'live' | 'snapshot-tail') {
      deliveryMode = mode
    },
    releaseLiveDelta() { releaseLiveDelta() },
    releaseSnapshotClose() { releaseSnapshotClose() },
    releaseSnapshotTail() { releaseSnapshotTail() },
  }

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://127.0.0.1:3100') {
      fixture.externalRequests.push(url.origin)
      return route.abort()
    }
    return route.fallback()
  })

  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname
    const method = request.method()
    if (/\/(?:ai|apply|applications|gmail\/send)(?:\/|$)/i.test(pathname)) fixture.forbiddenApiRequests.push(pathname)

    if (pathname === '/api/auth/session') return json(route, {
      user: { id: 'task-graph-fixture-user', email: 'task-graph@applymate.local', name: 'Task Graph Fixture' },
      expires: '2099-01-01T00:00:00.000Z',
    })
    if (pathname === '/api/me') return json(route, { id: 'task-graph-fixture-user', email: 'task-graph@applymate.local', plan: 'pro', onboardedAt: TIME })
    if (pathname.startsWith('/api/jobs')) return json(route, { jobs: [], total: 0, page: 1, pageSize: 100, statusCounts: {} })
    if (pathname.startsWith('/api/resume')) return json(route, [])
    if (pathname === '/api/agent') return json(route, { autoApply: false, requireApproval: true, isRunning: false })
    if (pathname === '/api/agent/roles' || pathname === '/api/agent/roles/custom') return json(route, [])
    if (pathname === '/api/agent/automations') return json(route, { automations: [] })
    if (pathname === '/api/agent/health') return json(route, { successRate: 100, captchaRate: 0, avgDurationMs: 100, patternCacheRate: 100, last24hRuns: 0 })
    if (pathname.startsWith('/api/notifications')) return json(route, { notifications: [], unreadCount: 0 })
    if (pathname === '/api/gmail/unread') return json(route, { hasGmail: false, unread: 0 })

    if (pathname === '/api/agent/sessions') return json(route, {
      sessions: [
        { id: SESSION_A, goal: GOAL_A, status: 'running', updatedAt: TIME, memorySummary: 'Persisted plan A.' },
        { id: SESSION_B, goal: GOAL_B, status: 'running', updatedAt: TIME, memorySummary: 'No persisted TaskGraph data.' },
      ],
      lastOpenedSessionId: SESSION_A,
    })

    const parts = pathname.split('/').filter(Boolean)
    if (parts[0] === 'api' && parts[1] === 'agent' && parts[2] === 'sessions' && parts.length >= 4) {
      const sessionId = parts[3]!
      const turnId = sessionId === SESSION_A ? persistedGraphItem.turnId : TURN_B
      const goal = sessionId === SESSION_A ? GOAL_A : GOAL_B
      const resource = parts[4] ?? ''

      if (resource === 'events') {
        const requests = fixture.eventRequests.get(sessionId) ?? []
        requests.push(url.searchParams.get('afterSequence'))
        fixture.eventRequests.set(sessionId, requests)
        const modeKey = `${deliveryMode}:${sessionId}`
        const modeRequests = fixture.requestsByMode.get(modeKey) ?? []
        modeRequests.push(url.searchParams.get('afterSequence'))
        fixture.requestsByMode.set(modeKey, modeRequests)

        if (sessionId === SESSION_A && deliveryMode === 'live' && modeRequests.length === 1) {
          await liveDeltaGate
          return jsonSse(route, persistedTrace.graphEvents)
        }
        if (sessionId === SESSION_A && deliveryMode === 'snapshot-tail' && modeRequests.length === 1) {
          await snapshotCloseGate
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': task graph fixture stream closed before persisted event\n\n' })
        }
        if (sessionId === SESSION_A && deliveryMode === 'snapshot-tail' && modeRequests.length === 2) {
          await snapshotTailGate
          return jsonSse(route, persistedTrace.graphEvents)
        }
        if (sessionId === SESSION_A && requests.length === 1) {
          return jsonSse(route, persistedTrace.graphEvents)
        }
        // The finite fixture stream closes after each response; the real client must reconnect from its last sequence.
        await new Promise(resolve => setTimeout(resolve, 900))
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': task graph fixture stream\n\n' })
      }
      if (resource === 'timeline') {
        const items = sessionId === SESSION_A ? [persistedTrace.initialGraphItem] : []
        return json(route, { items, agenda: null, page: { hasMore: false, nextCursor: null } })
      }
      if (resource === 'tasks') {
        const requestedTaskIds = url.searchParams.getAll('taskId')
        const isTaskLookup = requestedTaskIds.length > 0
        const selectors = parseTaskGraphSelectors(url, sessionId)
        const diagnostic: TaskLookupDiagnostic = {
          mode: deliveryMode,
          session: sessionId === SESSION_A ? 'trace' : 'other',
          selectors: selectors.kind,
          revision: selectors.kind === 'complete' ? selectors.identity.revision : selectors.kind === 'legacy' ? selectors.revision : null,
          identityMatchesFinalTrace: selectors.kind === 'complete' ? sameIdentity(selectors.identity, graphIdentity(persistedGraphItem)) : null,
          taskIdCount: requestedTaskIds.length,
          taskIdsMatchFinalTrace: sameTaskIdSet(requestedTaskIds, expectedTaskIds),
          outcome: 'pending',
        }
        fixture.taskLookupDiagnostics.push(diagnostic)
        if (fixture.taskLookupDiagnostics.length > 8) fixture.taskLookupDiagnostics.shift()
        const invalidTaskIds = requestedTaskIds.length > 9
          || new Set(requestedTaskIds).size !== requestedTaskIds.length
          || requestedTaskIds.some(taskId => taskId.length < 1 || taskId.length > 128 || taskId.trim() !== taskId)
        if (invalidTaskIds) {
          diagnostic.outcome = 'invalid_task_ids'
          return json(route, { error: { code: 'invalid_task_ids', message: 'taskId values must be unique and bounded', details: {} } }, 400)
        }
        if (selectors.kind === 'invalid') {
          diagnostic.outcome = 'invalid_selectors'
          return json(route, { error: { code: 'invalid_task_graph_identity', message: 'TaskGraph selectors must be supplied once as a complete set', details: {} } }, 400)
        }
        if (selectors.kind !== 'none' && !isTaskLookup) {
          diagnostic.outcome = 'missing_task_ids'
          return json(route, { error: { code: 'task_graph_ids_required', message: 'TaskGraph lookup requires referenced task IDs', details: {} } }, 400)
        }

        const sessionTasks = tasksBySession.get(sessionId) ?? []
        if (!isTaskLookup) {
          diagnostic.outcome = 'task_list'
          return json(route, { tasks: sessionTasks, page: { hasMore: false, nextCursor: null } })
        }
        if (selectors.kind === 'none') {
          diagnostic.outcome = 'unversioned'
          const tasks = sessionTasks.filter(task => requestedTaskIds.includes(task.id))
          return json(route, { tasks, page: { hasMore: false, nextCursor: null } })
        }

        const graphCandidates = graphsBySession.get(sessionId) ?? []
        const selectedGraphs = selectors.kind === 'legacy'
          ? graphCandidates.filter(candidate => candidate.sessionId === sessionId && candidate.revision === selectors.revision)
          : graphCandidates.filter(candidate => sameIdentity(graphIdentity(candidate), selectors.identity))
        const graph = selectedGraphs.length === 1 ? selectedGraphs[0] : undefined
        if (!graph || !sameTaskIdSet(requestedTaskIds, graphTaskIds(graph))) {
          diagnostic.outcome = 'identity_or_task_ids_mismatch'
          return json(route, { tasks: [], planLedger: null, page: { hasMore: false, nextCursor: null } })
        }

        const taskIds = graphTaskIds(graph)
        const tasks = sessionTasks.filter(task => task.sessionId === sessionId && taskIds.includes(task.id))
        const projection = projectPlanLedger({ sessionId, revision: graph.revision, rootTaskId: graph.taskId, graph: graph.content, tasks })
        const planLedger: PlanLedgerResponse | null = projection
          ? { identity: graphIdentity(graph), projection }
          : null
        diagnostic.outcome = planLedger ? 'ledger_returned' : 'ledger_unavailable'
        fixture.acceptedTaskLookups.push({ sessionId, taskIds: requestedTaskIds, identity: graphIdentity(graph) })
        fixture.planLedgers.set(`${sessionId}:${graph.revision}`, planLedger)
        const discoveryShortlist = persistedShortlist && sameIdentity(persistedShortlist.identity, graphIdentity(graph))
          ? persistedShortlist
          : null
        if (discoveryShortlist) fixture.discoveryShortlistResponses.push(discoveryShortlist)
        return json(route, {
          tasks,
          planLedger,
          ...(discoveryShortlist ? { discoveryShortlist } : {}),
          page: { hasMore: false, nextCursor: null },
        })
      }
      if (resource === 'turns') return json(route, {
        turns: [{ id: turnId, sessionId, source: 'message', goal, status: 'in_progress', revision: 1, activeStepId: null, createdAt: TIME, updatedAt: TIME }],
        projection: { activeTurnId: turnId, activeTurn: { id: turnId, status: 'in_progress', revision: 1 }, queuedInputCount: 0 },
      })
      if (!resource && method === 'PATCH') return json(route, {})
      if (!resource) return json(route, { session: { id: sessionId, goal, status: 'running', updatedAt: TIME, tasks: [], approvals: [], applicationTasks: [], questions: [], artifacts: [], qualityScore: 100 } })
      return json(route, {})
    }
    return json(route, {})
  })

  return fixture
}

async function installObjectiveReplacementFixture(page: Page) {
  const sessionId = 'objective-replacement-session'
  const sessionGoal = 'Compare engineering teams in Amsterdam'
  const oldTurnId = 'objective-replacement-turn-old'
  const oldTurnGoal = 'Find backend engineering roles in Dublin'
  const successorTurnId = 'objective-replacement-turn-successor'
  const successorGoal = 'Compare senior engineering teams in Amsterdam'
  let replaced = false
  const turnPageResponses: Array<{ turns: Array<{ id: string; sessionId: string; goal: string; status: string; revision: number }>; projection: { activeTurnId: string; activeTurn: { id: string; status: string; revision: number; goal: string }; queuedInputCount: number } }> = []
  const turnPageLimits: Array<string | null> = []
  const replacementRequests: unknown[] = []
  const externalRequests: string[] = []
  const localOrigin = new URL(process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3100').origin

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== localOrigin) {
      externalRequests.push(url.origin)
      return route.abort()
    }
    return route.fallback()
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const { pathname } = url
    const method = request.method()

    if (pathname === '/api/auth/session') return json(route, {
      user: { id: 'objective-fixture-user', email: 'objective@applymate.local', name: 'Objective Fixture' },
      expires: '2099-01-01T00:00:00.000Z',
    })
    if (pathname === '/api/me') return json(route, { id: 'objective-fixture-user', email: 'objective@applymate.local', plan: 'pro', onboardedAt: TIME })
    if (pathname.startsWith('/api/jobs')) return json(route, { jobs: [], total: 0, page: 1, pageSize: 100, statusCounts: {} })
    if (pathname.startsWith('/api/resume')) return json(route, [])
    if (pathname === '/api/agent') return json(route, { autoApply: false, requireApproval: true, isRunning: false })
    if (pathname === '/api/agent/roles' || pathname === '/api/agent/roles/custom') return json(route, [])
    if (pathname === '/api/agent/automations') return json(route, { automations: [] })
    if (pathname === '/api/agent/health') return json(route, { successRate: 100, captchaRate: 0, avgDurationMs: 100, patternCacheRate: 100, last24hRuns: 0 })
    if (pathname.startsWith('/api/notifications')) return json(route, { notifications: [], unreadCount: 0 })
    if (pathname === '/api/gmail/unread') return json(route, { hasGmail: false, unread: 0 })
    if (pathname === '/api/agent/sessions') return json(route, {
      sessions: [{ id: sessionId, goal: sessionGoal, status: 'running', updatedAt: TIME, memorySummary: 'Original conversation metadata.' }],
      lastOpenedSessionId: sessionId,
    })

    const parts = pathname.split('/').filter(Boolean)
    if (parts[0] !== 'api' || parts[1] !== 'agent' || parts[2] !== 'sessions' || parts[3] !== sessionId) return json(route, {})
    const resource = parts[4] ?? ''
    if (resource === 'turns' && method === 'GET') {
      const activeTurnId = replaced ? successorTurnId : oldTurnId
      const activeGoal = replaced ? successorGoal : oldTurnGoal
      const turnResponse = {
        // The chronological limit=1 page still contains the replaced Turn.
        turns: [{ id: oldTurnId, sessionId, goal: oldTurnGoal, status: 'in_progress', revision: 4 }],
        // The owner-scoped active projection identifies the successor outside that page.
        projection: { activeTurnId, activeTurn: { id: activeTurnId, status: 'in_progress', revision: replaced ? 1 : 4, goal: activeGoal }, queuedInputCount: 0 },
      }
      if (url.searchParams.get('limit') === '1') {
        turnPageLimits.push(url.searchParams.get('limit'))
        turnPageResponses.push(turnResponse)
      }
      return json(route, turnResponse)
    }
    if (resource === 'replace-objective' && method === 'POST') {
      replacementRequests.push(await request.postDataJSON())
      replaced = true
      return json(route, { inputId: 'objective-fixture-input', turnId: successorTurnId, disposition: 'started', sequence: '2' }, 202)
    }
    if (resource === 'timeline') return json(route, { items: [], page: { hasMore: false, nextCursor: null }, agenda: null })
    if (resource === 'events') return json(route, { events: [] })
    if (resource === 'tasks') return json(route, { tasks: [], page: { hasMore: false, nextCursor: null } })
    if (!resource && method === 'PATCH') return json(route, {})
    if (!resource) return json(route, { session: { id: sessionId, goal: sessionGoal, status: 'running', updatedAt: TIME, tasks: [], approvals: [], applicationTasks: [], questions: [], artifacts: [], qualityScore: 100 } })
    return json(route, {})
  })

  return { sessionId, sessionGoal, oldTurnId, oldTurnGoal, successorTurnId, successorGoal, turnPageResponses, turnPageLimits, replacementRequests, externalRequests }
}

function isPlanLedgerResponseFor(response: Response, identity: TaskGraphIdentity): boolean {
  const request = response.request()
  if (request.method() !== 'GET') return false
  const url = new URL(response.url())
  const prefix = '/api/agent/sessions/'
  const suffix = '/tasks'
  if (!url.pathname.startsWith(prefix) || !url.pathname.endsWith(suffix)) return false
  let sessionId: string
  try {
    sessionId = decodeURIComponent(url.pathname.slice(prefix.length, -suffix.length))
  } catch {
    return false
  }
  if (sessionId !== identity.sessionId) return false
  const selectors = parseTaskGraphSelectors(url, sessionId)
  return selectors.kind === 'complete' && sameIdentity(selectors.identity, identity)
}

function recentTaskLookupDiagnostics(
  fixture: Awaited<ReturnType<typeof installTaskGraphFixture>>,
  mode: 'default' | 'live' | 'snapshot-tail',
): TaskLookupDiagnostic[] {
  return fixture.taskLookupDiagnostics
    .filter(lookup => lookup.mode === mode && lookup.session === 'trace')
    .slice(-8)
}

async function waitForPlanLedgerResponse(
  page: Page,
  identity: TaskGraphIdentity,
  fixture: Awaited<ReturnType<typeof installTaskGraphFixture>>,
  mode: 'default' | 'live' | 'snapshot-tail',
  label: string,
): Promise<PlanLedgerResponse> {
  let response: Response
  try {
    response = await page.waitForResponse(candidate => isPlanLedgerResponseFor(candidate, identity), { timeout: 10_000 })
  } catch (error) {
    const recentLookups = recentTaskLookupDiagnostics(fixture, mode)
    const errorText = (error instanceof Error ? error.message : 'Unknown Playwright response wait error')
      .replace(/https?:\/\/\S+|\/api\/agent\/\S+/gi, '[request]')
      .slice(0, 240)
    throw new Error(`${label}: no browser response for the expected session/revision ledger identity; recent sanitized lookups=${JSON.stringify(recentLookups)}; ${errorText}`)
  }

  if (response.status() !== 200) {
    const recentLookups = recentTaskLookupDiagnostics(fixture, mode)
    throw new Error(`${label}: matching task lookup returned HTTP ${response.status()}; recent sanitized lookups=${JSON.stringify(recentLookups)}`)
  }
  const body = record(await response.json())
  const rawLedger = record(body?.planLedger)
  const responseIdentity = parseTaskGraphIdentity(rawLedger?.identity)
  const projection = parsePlanLedger(rawLedger?.projection)
  if (!responseIdentity || !projection || !sameIdentity(responseIdentity, identity)
    || projection.sessionId !== identity.sessionId || projection.revision !== identity.revision) {
    const recentLookups = recentTaskLookupDiagnostics(fixture, mode)
    throw new Error(`${label}: browser received the exact selector request but it did not return the expected session/revision ledger; recent sanitized lookups=${JSON.stringify(recentLookups)}`)
  }
  return { identity: responseIdentity, projection }
}

function jsonSse(route: Route, events: readonly PersistedGraphEvent[]) {
  return route.fulfill({
    status: 200,
    contentType: 'text/event-stream',
    body: events.map(event => {
      const redactedEvent = {
        ...event,
        payload: redactStreamEventPayload(event.type, event.payload, {
          sessionId: event.sessionId,
          turnId: event.turnId,
          itemId: event.itemId,
          taskId: event.taskId,
        }),
      }
      return `event: ${event.type}\nid: ${event.sequence}\ndata: ${JSON.stringify(redactedEvent)}\n\n`
    }).join(''),
  })
}

async function readTaskGraphProjection(plan: ReturnType<Page['locator']>) {
  return plan.evaluate(element => ({
    sessionId: element.getAttribute('data-agent-task-graph-session'),
    revision: element.getAttribute('data-agent-task-graph-revision'),
    goal: element.querySelector('[data-agent-task-graph-goal="true"]')?.textContent?.trim() ?? null,
    nodes: Array.from(element.querySelectorAll('ol > li'), node => node.textContent?.replace(/\s+/g, ' ').trim() ?? ''),
    evidence: Array.from(element.querySelectorAll('[data-task-graph-evidence="preview"]'), node => node.textContent?.replace(/\s+/g, ' ').trim() ?? ''),
  }))
}

function requireProductionTraceArtifact(): PersistedPlanLedgerTrace {
  if (!traceArtifact) test.skip(true, 'Requires the disposable PostgreSQL Worker process-restart trace artifact.')
  return traceArtifact!
}

function requireInteractiveDiscoveryTraceArtifact(): PersistedPlanLedgerTrace {
  if (!discoveryTraceArtifact) test.skip(true, 'Requires the disposable Worker interactive-discovery restart trace artifact.')
  return discoveryTraceArtifact!
}

test('persisted Plan Ledger parser validates proposal and lifecycle task attribution', () => {
  const trace = persistedTraceParserFixture()
  expect(trace.graphEvents[0]?.taskId).toBe(trace.rootTaskId)
  expect(trace.graphEvents[1]?.taskId).toBe(trace.graphItem.content.nodes[0]?.taskId)
  expect(parsePersistedTrace(trace)).not.toBeNull()

  const mismatchedProposal = structuredClone(trace)
  mismatchedProposal.graphEvents[0] = { ...mismatchedProposal.graphEvents[0]!, taskId: trace.graphItem.content.nodes[0]!.taskId }
  expect(parsePersistedTrace(mismatchedProposal)).toBeNull()

  for (const taskId of [trace.rootTaskId, 'trace-parser-wrong-child']) {
    const mismatchedLifecycle = structuredClone(trace)
    mismatchedLifecycle.graphEvents[1] = { ...mismatchedLifecycle.graphEvents[1]!, taskId }
    expect(parsePersistedTrace(mismatchedLifecycle)).toBeNull()
  }

  const unknownLifecycleNode = structuredClone(trace)
  const lifecycleEvent = unknownLifecycleNode.graphEvents[1]!
  unknownLifecycleNode.graphEvents[1] = {
    ...lifecycleEvent,
    payload: { ...lifecycleEvent.payload, event: { ...lifecycleEvent.payload.event, nodeKey: 'unknown-node' } },
  }
  expect(parsePersistedTrace(unknownLifecycleNode)).toBeNull()
})

async function showTaskDetails(page: Page, locale: 'en' | 'zh' = 'en') {
  const toggle = page.getByRole('button', { name: locale === 'zh' ? /^任务与结果/ : /^Tasks & results/ })
  await expect(toggle).toBeVisible({ timeout: 20_000 })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('[data-agent-supervisor-panel]')).toBeVisible()
}

test('mounted Workbench refreshes scoped submission evidence and rejects an old Session response', async ({ page }) => {
  const fixture = await installTaskGraphFixture(page, persistedTraceParserFixture())
  const sessionA = fixture.sessionA
  fixture.setDeliveryMode('snapshot-tail')
  const unknown = { visible: true, availability: 'unknown', workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' }
  const verified = { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified' }
  const detail = (sessionId: string, evidence: typeof unknown) => ({ session: {
    id: sessionId, goal: sessionId === sessionA ? 'Plan employer research' : GOAL_B, status: 'running', updatedAt: TIME,
    tasks: [], approvals: [], questions: [], artifacts: [], qualityScore: 100,
    applicationTasks: [{ id: sessionId === sessionA ? 'application-a' : 'application-b', status: 'submitted',
      checkpoint: 'submission_verified', error: null, question: null,
      job: { company: sessionId === sessionA ? 'Synthetic Alpha' : 'Synthetic Beta', role: 'Engineer' }, submissionEvidence: evidence }],
  } })
  let state: 'unknown' | 'verified' | 'hold' = 'unknown'
  let verifiedReads = 0
  let releaseLate!: () => void, noteLateStarted!: () => void, noteLateFinished!: () => void
  const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
  const lateStarted = new Promise<void>(resolve => { noteLateStarted = resolve })
  const lateFinished = new Promise<void>(resolve => { noteLateFinished = resolve })
  let held = false
  await page.route(url => url.pathname === `/api/agent/sessions/${sessionA}` || url.pathname === `/api/agent/sessions/${SESSION_B}`, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-1)!
    if (sessionId === SESSION_B) return json(route, detail(sessionId, unknown))
    if (state === 'hold' && !held) {
      held = true
      noteLateStarted()
      await lateGate
      try {
        await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'x-test-held-session-detail': '1' },
          body: JSON.stringify(detail(sessionA, verified)) })
      } finally { noteLateFinished() }
      return
    }
    if (state === 'verified') verifiedReads++
    return json(route, detail(sessionA, state === 'unknown' ? unknown : verified))
  })

  // Keep the first two synthetic SSE responses open until the real page has rendered each connection state.
  await page.addInitScript(id => {
    const originalFetch = window.fetch
    const releases: Array<() => void> = []
    ;(window as Window & { releaseEvidenceStream?: (index: number) => void }).releaseEvidenceStream = index => releases[index]?.()
    let streamCount = 0
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
      if (url.pathname !== `/api/agent/sessions/${encodeURIComponent(id)}/events` || streamCount >= 2) return originalFetch.call(window, input, init)
      const index = streamCount++
      const response = await originalFetch.call(window, input, init)
      if (!response.body) return response
      const reader = response.body.getReader()
      let cancelled = false
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      releases[index] = release
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          void (async () => {
            try {
              for (;;) {
                const next = await reader.read()
                if (next.done) break
                controller.enqueue(next.value)
              }
              await gate
              if (!cancelled) controller.close()
            } catch (error) { if (!cancelled) controller.error(error) }
          })()
        },
        cancel() { cancelled = true; release(); void reader.cancel().catch(() => undefined) },
      })
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
    }
  }, sessionA)

  try {
    await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${encodeURIComponent(sessionA)}`)
    const console = page.locator('.agent-session-console')
    const mobile = await page.evaluate(() => window.innerWidth) <= 900
    if (mobile) await page.getByRole('button', { name: 'Conversations', exact: true }).click()
    await expect(console.getByText('Synthetic Alpha · Engineer')).toBeVisible()
    await expect(console.getByText('Unknown').first()).toBeVisible()
    await expect(console.getByText('System recorded a submission')).toHaveCount(0)
    await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionA}`)?.length ?? 0).toBe(1)

    fixture.releaseSnapshotClose()
    const connection = page.locator('[data-agent-supervisor-connection]')
    await expect(connection).toHaveAttribute('data-agent-supervisor-connection', 'connected')
    await page.evaluate(id => {
      document.documentElement.dataset.evidenceReconnect = 'waiting'
      window.addEventListener('applymate:sessions-changed', event => {
        if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId === id) {
          document.documentElement.dataset.evidenceReconnect = 'observed'
        }
      })
    }, sessionA)
    state = 'verified'
    await page.evaluate(() => (window as Window & { releaseEvidenceStream: (index: number) => void }).releaseEvidenceStream(0))
    await expect(connection).toHaveAttribute('data-agent-supervisor-connection', 'reconnecting')
    await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionA}`)?.length ?? 0).toBeGreaterThanOrEqual(2)
    fixture.releaseSnapshotTail()
    await expect(connection).toHaveAttribute('data-agent-supervisor-connection', 'connected')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.evidenceReconnect)).toBe('observed')
    await expect.poll(() => verifiedReads).toBeGreaterThan(0)
    await expect(console.getByText('System recorded a submission')).toBeVisible()
    await expect(console.getByText('Not verified')).toBeVisible()

    // Observe the real response parser without replacing its result or the mounted hook.
    await page.evaluate(() => {
      const originalJson = Response.prototype.json
      document.documentElement.dataset.heldSessionDetail = 'waiting'
      Response.prototype.json = function (this: Response) {
        const result = originalJson.call(this)
        if (this.headers.get('x-test-held-session-detail') === '1') {
          Response.prototype.json = originalJson
          void result.then(() => {
            const channel = new MessageChannel()
            channel.port1.onmessage = () => {
              document.documentElement.dataset.heldSessionDetail = 'consumed'
              channel.port1.close()
              channel.port2.close()
            }
            channel.port2.postMessage(null)
          }, () => { document.documentElement.dataset.heldSessionDetail = 'failed' })
        }
        return result
      }
    })
    state = 'hold'
    await page.evaluate(id => window.dispatchEvent(new CustomEvent('applymate:sessions-changed', { detail: { sessionId: id } })), sessionA)
    await lateStarted
    await expect(console.getByText('Loading tasks…')).toBeVisible()
    await console.getByRole('button').filter({ hasText: GOAL_B }).first().click()
    if (mobile) await page.getByRole('button', { name: 'Conversations', exact: true }).click()
    await expect(console.getByText('Synthetic Beta · Engineer')).toBeVisible()
    await expect(console.getByText('Unknown').first()).toBeVisible()
    releaseLate()
    await lateFinished
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.heldSessionDetail)).toBe('consumed')
    await expect(console.getByText('Synthetic Alpha · Engineer')).toHaveCount(0)
    await expect(console.getByText('System recorded a submission')).toHaveCount(0)
    await expect(console.getByText('Synthetic Beta · Engineer')).toBeVisible()
    expect(fixture.forbiddenApiRequests).toEqual([])
    expect(fixture.externalRequests).toEqual([])
  } finally {
    releaseLate()
    fixture.releaseSnapshotClose()
    fixture.releaseSnapshotTail()
    await page.evaluate(() => {
      const release = (window as Window & { releaseEvidenceStream?: (index: number) => void }).releaseEvidenceStream
      release?.(0); release?.(1)
    }).catch(() => undefined)
  }
})

test('Plan Ledger restores the same persisted trace session after SSE reconnect without leaking across sessions', async ({ page }, testInfo) => {
  const persistedTrace = requireProductionTraceArtifact()
  const persistedLedger = persistedTrace.planLedger
  const locale = testInfo.project.name.endsWith('-zh') ? 'zh' : 'en'
  const dependentNode = persistedLedger.nodes.find(node => node.dependencies.length > 0)
  if (!dependentNode) throw new Error('Persisted Worker trace has no dependent Plan Ledger node.')
  const dependency = dependentNode.dependencies[0]
  if (!dependency || !dependency.status || !dependentNode.status) throw new Error('Persisted Worker trace dependency/status is incomplete.')
  const graphNode = persistedTrace.graphItem.content.nodes.find(node => node.key === dependentNode.key)
  expect(graphNode?.dependsOn).toEqual(dependentNode.dependencies.map(item => item.key))
  expect(dependency.label.trim().length).toBeGreaterThan(0)
  expect(dependentNode.readiness).not.toBe('unavailable')
  const fixture = await installTaskGraphFixture(page, persistedTrace)
  const sessionA = fixture.sessionA, revision = fixture.planRevision
  const expectedIdentity = graphIdentity(persistedTrace.graphItem)
  const ledgerResponsePromise = waitForPlanLedgerResponse(page, expectedIdentity, fixture, 'default', 'persisted trace')
  await page.goto(`/agent-preview?supervisor=1&locale=${locale}&sessionId=${sessionA}`)
  await showTaskDetails(page, locale)

  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  const dependentRow = plan.locator('ol > li').nth(persistedLedger.nodes.indexOf(dependentNode))
  const renderedDependency = dependentRow.locator('ul > li').filter({ hasText: dependency.label })
  const sourcePreview = plan.locator('ol > li').first().locator('[data-task-graph-evidence="preview"]')
  await expect(plan).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => fixture.eventRequests.get(sessionA)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  await expect(plan).toHaveAttribute('data-agent-task-graph-session', sessionA)
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(revision))
  if (persistedLedger.goal) await expect(plan.locator('[data-agent-task-graph-goal="true"]')).toHaveText(persistedLedger.goal)
  else await expect(plan.locator('[data-agent-task-graph-goal="true"]')).toHaveCount(0)
  for (const node of persistedLedger.nodes) await expect(plan).toContainText(node.goal)
  await expect(dependentRow.locator('div').first()).toContainText(planLedgerEnumLabel(locale, 'status', dependentNode.status))
  await expect(dependentRow).toContainText(taskGraphPlanLabel(locale, 'agent.taskGraph.readiness'))
  await expect(dependentRow).toContainText(planLedgerEnumLabel(locale, 'readiness', dependentNode.readiness))
  await expect(renderedDependency).toHaveCount(1)
  await expect(renderedDependency).toContainText(dependency.label)
  await expect(renderedDependency).toContainText(planLedgerEnumLabel(locale, 'status', dependency.status))
  await expect(plan).not.toContainText(GOAL_B)
  const interceptedResponse = await ledgerResponsePromise
  expect(interceptedResponse).toEqual({ identity: expectedIdentity, projection: persistedLedger })
  expect(fixture.planLedgers.get(`${sessionA}:${revision}`)).toEqual(interceptedResponse)
  expect(fixture.acceptedTaskLookups).toContainEqual({ sessionId: sessionA, taskIds: fixture.expectedTaskIds, identity: expectedIdentity })
  const interceptedLedger = interceptedResponse.projection
  expect(interceptedLedger.schemaVersion).toBe('agent-harness.v2.plan-ledger')
  expect(parsePlanLedger(JSON.stringify(interceptedLedger))).toEqual(persistedLedger)
  const serializedLedger = JSON.stringify(interceptedResponse)
  for (const secret of ['taskId', 'jobId', 'score', 'url', 'evidenceIds', 'finalText', 'task-graph.result-projection', 'fixture-job-restart', 'p3-process-restart-source-result']) {
    expect(serializedLedger).not.toContain(secret)
  }
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  await expect(plan).not.toContainText('fixture-job-restart')
  await expect(plan).not.toContainText('p3-process-restart-source-result')
  expect(fixture.eventRequests.get(sessionA)?.slice(0, 2)).toEqual([null, persistedTrace.graphEvents.at(-1)!.sequence])

  const replacedChildTaskId = fixture.expectedTaskIds[1]!
  const mismatchedLookup = await page.evaluate(async ({ sessionId, taskIds, identity, replacedChildTaskId }) => {
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId === replacedChildTaskId ? 'mismatched-task-id' : taskId)
    query.set('graphItemId', identity.graphItemId)
    query.set('graphTurnId', identity.turnId)
    query.set('rootTaskId', identity.rootTaskId)
    query.set('graphRevision', String(identity.revision))
    const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
    const body = await response.json() as { tasks: Array<{ id: string }>; planLedger?: unknown }
    return { status: response.status, taskIds: body.tasks.map(task => task.id), planLedger: body.planLedger ?? null }
  }, { sessionId: sessionA, taskIds: fixture.expectedTaskIds, identity: expectedIdentity, replacedChildTaskId })
  expect(mismatchedLookup.status).toBe(200)
  expect(mismatchedLookup.planLedger).toBeNull()
  expect(mismatchedLookup.taskIds).toEqual([])

  const mismatchedLegacyLookup = await page.evaluate(async ({ sessionId, taskIds, identity, replacedChildTaskId }) => {
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId === replacedChildTaskId ? 'mismatched-task-id' : taskId)
    query.set('graphRevision', String(identity.revision))
    const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
    const body = await response.json() as { tasks: Array<{ id: string }>; planLedger?: unknown }
    return { status: response.status, taskIds: body.tasks.map(task => task.id), planLedger: body.planLedger ?? null }
  }, { sessionId: sessionA, taskIds: fixture.expectedTaskIds, identity: expectedIdentity, replacedChildTaskId })
  expect(mismatchedLegacyLookup.status).toBe(200)
  expect(mismatchedLegacyLookup.taskIds).toEqual([])
  expect(mismatchedLegacyLookup.planLedger).toBeNull()

  const mismatchedIdentityLookups = await page.evaluate(async ({ sessionId, taskIds, identity }) => {
    const selectors = ['graphItemId', 'graphTurnId', 'rootTaskId', 'graphRevision'] as const
    return Promise.all(selectors.map(async selector => {
      const query = new URLSearchParams()
      for (const taskId of taskIds) query.append('taskId', taskId)
      query.set('graphItemId', identity.graphItemId)
      query.set('graphTurnId', identity.turnId)
      query.set('rootTaskId', identity.rootTaskId)
      query.set('graphRevision', String(identity.revision))
      query.set(selector, selector === 'graphRevision' ? String(identity.revision + 1) : `mismatched-${query.get(selector)}`)
      const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
      const body = await response.json() as { tasks: Array<{ id: string }>; planLedger?: unknown }
      return { selector, status: response.status, taskIds: body.tasks.map(task => task.id), planLedger: body.planLedger ?? null }
    }))
  }, { sessionId: sessionA, taskIds: fixture.expectedTaskIds, identity: expectedIdentity })
  for (const lookup of mismatchedIdentityLookups) {
    expect(lookup.status).toBe(200)
    expect(lookup.taskIds).toEqual([])
    expect(lookup.planLedger).toBeNull()
  }

  const partialIdentityLookup = await page.evaluate(async ({ sessionId, taskIds, identity }) => {
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId)
    query.set('graphItemId', identity.graphItemId)
    query.set('graphTurnId', identity.turnId)
    query.set('rootTaskId', identity.rootTaskId)
    const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
    const body = await response.json() as { tasks?: unknown; planLedger?: unknown }
    return { status: response.status, planLedger: body.planLedger ?? null }
  }, { sessionId: sessionA, taskIds: fixture.expectedTaskIds, identity: expectedIdentity })
  expect(partialIdentityLookup.status).toBe(400)
  expect(partialIdentityLookup.planLedger).toBeNull()

  const missingTaskIdLookups = await page.evaluate(async ({ sessionId, identity }) => {
    const exact = new URLSearchParams({
      graphItemId: identity.graphItemId,
      graphTurnId: identity.turnId,
      rootTaskId: identity.rootTaskId,
      graphRevision: String(identity.revision),
    })
    const legacy = new URLSearchParams({ graphRevision: String(identity.revision) })
    return Promise.all([exact, legacy].map(async query => {
      const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
      const body = await response.json() as { error?: { code?: string }; planLedger?: unknown }
      return { status: response.status, code: body.error?.code, planLedger: body.planLedger ?? null }
    }))
  }, { sessionId: sessionA, identity: expectedIdentity })
  expect(missingTaskIdLookups).toEqual([
    { status: 400, code: 'task_graph_ids_required', planLedger: null },
    { status: 400, code: 'task_graph_ids_required', planLedger: null },
  ])

  const unversionedLookup = await page.evaluate(async ({ sessionId, taskIds }) => {
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId)
    const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
    const body = await response.json() as { planLedger?: unknown }
    return { status: response.status, planLedger: body.planLedger ?? null }
  }, { sessionId: sessionA, taskIds: fixture.expectedTaskIds })
  expect(unversionedLookup.status).toBe(200)
  expect(unversionedLookup.planLedger).toBeNull()

  const viewportWidth = await page.evaluate(() => window.innerWidth)
  if (viewportWidth <= 900) await page.getByRole('button', { name: locale === 'zh' ? '对话' : 'Conversations', exact: true }).click()
  await page.locator('.agent-session-console').getByRole('button').filter({ hasText: GOAL_B }).first().click()
  await showTaskDetails(page, locale)

  const switchedPlan = page.locator('[data-agent-task-graph-plan="true"]')
  await expect.poll(() => fixture.eventRequests.get(SESSION_B)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThan(0)
  await expect(switchedPlan).toHaveCount(0, { timeout: 10_000 })

  const sessionBIsolation = await page.evaluate(async ({ sessionId, taskIds, identity }) => {
    const base = `/api/agent/sessions/${encodeURIComponent(sessionId)}`
    const [timelineResponse, tasksResponse] = await Promise.all([
      fetch(`${base}/timeline`),
      fetch(`${base}/tasks`),
    ])
    const timeline = await timelineResponse.json() as { items: unknown[] }
    const tasks = await tasksResponse.json() as { tasks: Array<{ id: string }> }
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId)
    query.set('graphItemId', identity.graphItemId)
    query.set('graphTurnId', identity.turnId)
    query.set('rootTaskId', identity.rootTaskId)
    query.set('graphRevision', String(identity.revision))
    const lookupResponse = await fetch(`${base}/tasks?${query}`)
    const lookup = await lookupResponse.json() as { tasks: Array<{ id: string }>; planLedger?: unknown }
    return {
      timelineItems: timeline.items,
      taskIds: tasks.tasks.map(task => task.id),
      crossSessionLookup: {
        status: lookupResponse.status,
        taskIds: lookup.tasks.map(task => task.id),
        planLedger: lookup.planLedger ?? null,
      },
    }
  }, { sessionId: SESSION_B, taskIds: fixture.expectedTaskIds, identity: expectedIdentity })
  expect(sessionBIsolation).toEqual({
    timelineItems: [],
    taskIds: [],
    crossSessionLookup: { status: 200, taskIds: [], planLedger: null },
  })
  expect([...fixture.planLedgers.keys()].some(key => key.startsWith(`${SESSION_B}:`))).toBe(false)
  const nonNullPlanLedgers = [...fixture.planLedgers.values()].filter((response): response is PlanLedgerResponse => response !== null)
  expect(nonNullPlanLedgers.length).toBeGreaterThan(0)
  for (const response of nonNullPlanLedgers) {
    expect(response.identity.sessionId).toBe(sessionA)
    expect(fixture.traceGraphIdentities).toContainEqual(response.identity)
  }
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})

test('TaskGraph reconnect snapshot plus event tail matches the persisted trace plan projection', async ({ page }) => {
  const persistedTrace = requireProductionTraceArtifact()
  const persistedLedger = persistedTrace.planLedger
  const fixture = await installTaskGraphFixture(page, persistedTrace)
  const sessionA = fixture.sessionA, revision = fixture.planRevision
  fixture.setDeliveryMode('live')
  const initialIdentity = graphIdentity(persistedTrace.initialGraphItem)
  const initialResponsePromise = waitForPlanLedgerResponse(page, initialIdentity, fixture, 'live', 'live initial snapshot')
  await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${sessionA}`)
  await showTaskDetails(page)

  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  const sourcePreview = plan.locator('ol > li').first().locator('[data-task-graph-evidence="preview"]')
  await expect(plan).toBeVisible({ timeout: 20_000 })
  const initialResponse = await initialResponsePromise
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  expect(initialResponse.identity).toEqual(initialIdentity)
  expect(initialResponse.projection.revision).toBe(initialIdentity.revision)
  expect(fixture.planLedgers.get(`${sessionA}:${initialIdentity.revision}`)).toEqual(initialResponse)
  expect(fixture.acceptedTaskLookups).toContainEqual({
    sessionId: sessionA,
    taskIds: graphTaskIds(persistedTrace.initialGraphItem),
    identity: initialIdentity,
  })
  const liveIdentity = graphIdentity(persistedTrace.graphItem)
  const liveResponsePromise = waitForPlanLedgerResponse(page, liveIdentity, fixture, 'live', 'live event-tail ledger')
  fixture.releaseLiveDelta()
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(revision))
  await expect.poll(() => fixture.requestsByMode.get(`live:${sessionA}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  const liveLedger = await liveResponsePromise
  expect(liveLedger).toEqual({ identity: liveIdentity, projection: persistedLedger })
  expect(fixture.planLedgers.get(`${sessionA}:${revision}`)).toEqual(liveLedger)
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  const liveProjection = await readTaskGraphProjection(plan)
  expect(liveProjection.evidence[0]).toContain(persistedLedger.nodes[0]!.evidencePreview!.summary)
  expect(fixture.requestsByMode.get(`live:${sessionA}`)?.slice(0, 2)).toEqual([null, persistedTrace.graphEvents.at(-1)!.sequence])

  fixture.setDeliveryMode('snapshot-tail')
  const snapshotInitialResponsePromise = waitForPlanLedgerResponse(page, initialIdentity, fixture, 'snapshot-tail', 'snapshot initial response')
  await page.reload()
  await showTaskDetails(page)
  await expect(plan).toBeVisible({ timeout: 20_000 })
  const snapshotInitialResponse = await snapshotInitialResponsePromise
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  expect(snapshotInitialResponse?.identity).toEqual(initialIdentity)
  expect(fixture.planLedgers.get(`${sessionA}:${initialIdentity.revision}`)).toEqual(snapshotInitialResponse)
  fixture.releaseSnapshotClose()
  await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionA}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  const resumedIdentity = graphIdentity(persistedTrace.graphItem)
  const resumedResponsePromise = waitForPlanLedgerResponse(page, resumedIdentity, fixture, 'snapshot-tail', 'resumed event-tail ledger')
  fixture.releaseSnapshotTail()
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(revision))
  await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionA}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
  const resumedLedger = await resumedResponsePromise
  expect(resumedLedger).toEqual({ identity: resumedIdentity, projection: persistedLedger })
  expect(fixture.planLedgers.get(`${sessionA}:${revision}`)).toEqual(resumedLedger)
  await expect(sourcePreview).toContainText(persistedLedger.nodes[0]!.evidencePreview!.summary)
  const resumedProjection = await readTaskGraphProjection(plan)

  expect(fixture.requestsByMode.get(`snapshot-tail:${sessionA}`)?.slice(0, 3)).toEqual([null, '0', persistedTrace.graphEvents.at(-1)!.sequence])
  expect(resumedProjection).toEqual(liveProjection)
  await expect(plan).not.toContainText('fixture-job-restart')
  await expect(plan).not.toContainText('p3-process-restart-source-result')
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})

test('persisted Plan Ledger and discovery shortlist survive SSE disconnect, reconnect, and reload', async ({ page }) => {
  const persistedTrace = requireInteractiveDiscoveryTraceArtifact()
  const fixture = await installTaskGraphFixture(page, persistedTrace)
  const sessionId = fixture.sessionA
  const identity = graphIdentity(persistedTrace.graphItem)
  const expectedShortlist: InteractiveDiscoveryShortlistResponse = {
    identity,
    result: persistedTrace.interactiveDiscoveryShortlist!,
  }
  fixture.setDeliveryMode('snapshot-tail')
  const firstLedgerResponse = waitForPlanLedgerResponse(page, identity, fixture, 'snapshot-tail', 'discovery restart trace')
  await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${encodeURIComponent(sessionId)}`)
  await showTaskDetails(page)

  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  const shortlist = page.locator('[data-agent-discovery-shortlist="true"]')
  await expect(plan).toBeVisible({ timeout: 20_000 })
  await expect(plan).toHaveAttribute('data-agent-task-graph-session', identity.sessionId)
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(identity.revision))
  const firstLedger = await firstLedgerResponse
  expect(firstLedger).toEqual({ identity, projection: persistedTrace.planLedger })
  await expect(shortlist).toBeVisible()
  await expect(shortlist).toHaveAttribute('data-discovery-shortlist-status', 'completed')

  const assertPersistedShortlist = async () => {
    const rows = shortlist.locator('[data-discovery-job-id]')
    await expect(rows).toHaveCount(expectedShortlist.result.items.length)
    const renderedJobIds = await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-discovery-job-id')))
    expect(renderedJobIds).toEqual(expectedShortlist.result.items.map(item => item.jobId))
    for (const item of expectedShortlist.result.items) {
      const row = shortlist.locator(`[data-discovery-job-id="${item.jobId}"]`)
      await expect(row).toContainText(item.jobId)
      await expect(row).toContainText(`Score: ${item.score} / 10`)
      for (const evidenceId of item.evidenceIds) await expect(row).toContainText(evidenceId)
    }
  }

  await assertPersistedShortlist()
  expect(fixture.discoveryShortlistResponses.length).toBeGreaterThan(0)
  expect(fixture.discoveryShortlistResponses.every(response => JSON.stringify(response) === JSON.stringify(expectedShortlist))).toBe(true)
  expect(fixture.acceptedTaskLookups).toContainEqual({ sessionId, taskIds: fixture.expectedTaskIds, identity })
  const staleRevisionLookup = await page.evaluate(async ({ sessionId, taskIds, identity }) => {
    const query = new URLSearchParams()
    for (const taskId of taskIds) query.append('taskId', taskId)
    query.set('graphItemId', identity.graphItemId)
    query.set('graphTurnId', identity.turnId)
    query.set('rootTaskId', identity.rootTaskId)
    query.set('graphRevision', String(identity.revision + 1))
    const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/tasks?${query}`)
    const body = await response.json() as { tasks: Array<{ id: string }>; planLedger?: unknown; discoveryShortlist?: unknown }
    return { status: response.status, taskIds: body.tasks.map(task => task.id), planLedger: body.planLedger ?? null, discoveryShortlist: body.discoveryShortlist ?? null }
  }, { sessionId, taskIds: fixture.expectedTaskIds, identity })
  expect(staleRevisionLookup).toEqual({ status: 200, taskIds: [], planLedger: null, discoveryShortlist: null })

  await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionId}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThan(0)
  fixture.releaseSnapshotClose()
  await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionId}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  fixture.releaseSnapshotTail()
  await expect.poll(() => fixture.requestsByMode.get(`snapshot-tail:${sessionId}`)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(identity.revision))
  await expect(shortlist).toHaveCount(1)
  await assertPersistedShortlist()

  const reloadLedgerResponse = waitForPlanLedgerResponse(page, identity, fixture, 'snapshot-tail', 'reloaded discovery trace')
  await page.reload()
  await showTaskDetails(page)
  await expect(plan).toBeVisible({ timeout: 20_000 })
  expect(await reloadLedgerResponse).toEqual({ identity, projection: persistedTrace.planLedger })
  await expect(plan).toHaveAttribute('data-agent-task-graph-session', identity.sessionId)
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', String(identity.revision))
  await expect(shortlist).toHaveCount(1)
  await assertPersistedShortlist()
  expect(fixture.discoveryShortlistResponses.every(response => JSON.stringify(response) === JSON.stringify(expectedShortlist))).toBe(true)
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})

test('mounted Workbench shows the successor objective after replacement and reload while the limit-one Turn page stays old', async ({ page }) => {
  const fixture = await installObjectiveReplacementFixture(page)
  await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${encodeURIComponent(fixture.sessionId)}`)

  const objective = page.getByRole('region', { name: 'Current objective' })
  await expect(objective).toContainText(fixture.oldTurnGoal)
  await expect(page.locator('.agent-session-console')).toContainText(fixture.sessionGoal)
  const beforeReplacement = fixture.turnPageResponses.length
  await page.getByTestId('open-objective-replacement').click()
  await page.getByRole('textbox', { name: 'New objective' }).fill(fixture.successorGoal)
  const submitReplacement = page.getByTestId('submit-objective-replacement')
  await expect(submitReplacement).toBeEnabled()
  const replacementResponse = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname.endsWith('/replace-objective'), { timeout: 10_000 })
  await submitReplacement.click()
  expect((await replacementResponse).status()).toBe(202)

  await expect(objective).toContainText(fixture.successorGoal)
  await expect.poll(() => fixture.turnPageResponses.length).toBeGreaterThan(beforeReplacement)
  expect(fixture.replacementRequests).toHaveLength(1)
  expect(fixture.replacementRequests[0]).toMatchObject({
    expectedTurnId: fixture.oldTurnId,
    expectedRevision: 4,
    content: [{ type: 'text', text: fixture.successorGoal }],
  })
  const replacedPage = fixture.turnPageResponses.at(-1)
  expect(fixture.turnPageLimits.at(-1)).toBe('1')
  expect(replacedPage?.turns.map(turn => turn.id)).toEqual([fixture.oldTurnId])
  expect(replacedPage?.projection).toMatchObject({
    activeTurnId: fixture.successorTurnId,
    activeTurn: { id: fixture.successorTurnId, goal: fixture.successorGoal },
  })

  const beforeReload = fixture.turnPageResponses.length
  await page.reload()
  const restoredObjective = page.getByRole('region', { name: 'Current objective' })
  await expect(restoredObjective).toContainText(fixture.successorGoal)
  await expect.poll(() => fixture.turnPageResponses.length).toBeGreaterThan(beforeReload)
  const restoredPage = fixture.turnPageResponses.at(-1)
  expect(fixture.turnPageLimits.at(-1)).toBe('1')
  expect(restoredPage?.turns.map(turn => turn.id)).toEqual([fixture.oldTurnId])
  expect(restoredPage?.projection).toMatchObject({
    activeTurnId: fixture.successorTurnId,
    activeTurn: { id: fixture.successorTurnId, goal: fixture.successorGoal },
  })
  await expect(page.locator('.agent-session-console')).toContainText(fixture.sessionGoal)
  expect(fixture.externalRequests).toEqual([])
})

test('mounted Workbench opens the exact historical cover-letter version only after the source and version clicks', async ({ page }, testInfo) => {
  const persistedTrace = persistedTraceParserFixture()
  const fixture = await installTaskGraphFixture(page, persistedTrace)
  const sourceFixture = mountedFinalTaskGraphSourceFixture(fixture.sessionA, persistedTrace.graphItem.turnId)
  const sourceDetailRequests: string[] = []
  const artifactRequests: string[] = []
  const timelinePath = `/api/agent/sessions/${fixture.sessionA}/timeline`
  const sessionPath = timelinePath.replace(/\/timeline$/, '')
  const sourcePath = `${sessionPath}/final-items/${sourceFixture.finalItemId}/task-graph-sources/${sourceFixture.sourceKey}`
  const artifactPath = `${sessionPath}/artifacts/${sourceFixture.artifactRef.artifactId}/versions/${sourceFixture.artifactRef.version}`
  const artifactPrefix = `${sessionPath}/artifacts/`
  const pathMatches = (path: string) => (url: URL) => url.pathname === path
  const headArtifactVersion = sourceFixture.artifactRef.version + 1
  const draftText = 'Exact immutable historical cover-letter version 3.'

  await page.route(pathMatches(timelinePath), route => json(route, {
    items: [sourceFixture.finalItem], agenda: null, page: { hasMore: false, nextCursor: null },
  }))
  await page.route(pathMatches(sourcePath), route => {
    sourceDetailRequests.push(route.request().url())
    return json(route, sourceFixture.detail)
  })
  await page.route((url: URL) => url.pathname.startsWith(artifactPrefix), route => {
    const requestedUrl = new URL(route.request().url())
    artifactRequests.push(requestedUrl.toString())
    if (requestedUrl.pathname !== artifactPath) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not_found' }) })
    }
    return json(route, {
      job: { company: 'Fixture Systems', role: 'Systems Engineer' },
      isCurrentVersion: sourceFixture.artifactRef.version === headArtifactVersion,
      artifact: { ...sourceFixture.artifactRef, content: { text: draftText },
        provenanceRefs: ['job:fixture-final-cover-letter-job'], evidenceRefs: ['job:fixture-final-cover-letter-job'] },
      review: null,
      sourceEvidence: { freshness: 'stale', items: [] },
    })
  })

  const locale = testInfo.project.name.endsWith('-zh') ? 'zh' : 'en'
  await page.goto(`/agent-preview?supervisor=1&locale=${locale}&sessionId=${encodeURIComponent(fixture.sessionA)}`)
  const finalItem = page.locator(`[data-agent-harness-item="${sourceFixture.finalItemId}"]`)
  const sources = finalItem.locator('[data-agent-related-task-sources="true"]')
  await expect(sources).toBeVisible({ timeout: 20_000 })
  expect(sourceDetailRequests).toEqual([])
  expect(artifactRequests).toEqual([])

  const sourceRow = sources.getByRole('button')
  await expect(sourceRow).toHaveCount(1)
  await sourceRow.click()
  const versionLabel = locale === 'zh' ? '查看求职信第 3 版' : 'View cover letter version 3'
  const versionButton = sources.getByRole('button', { name: versionLabel })
  await expect(versionButton).toBeVisible()
  expect(sourceDetailRequests).toHaveLength(1)
  expect(new URL(sourceDetailRequests[0]!).pathname).toBe(sourcePath)
  expect(artifactRequests).toEqual([])

  await versionButton.click()
  const draft = sources.locator('[data-selected-job-draft="true"]')
  await expect(draft).toContainText(draftText, { timeout: 10_000 })
  await expect(draft.locator('[data-draft-version-state="historical"]')).toBeVisible()
  await expect.poll(() => artifactRequests.length).toBe(1)
  const requestedArtifact = new URL(artifactRequests[0]!)
  expect(requestedArtifact.pathname).toBe(artifactPath)
  expect(requestedArtifact.searchParams.get('contentHash')).toBe(sourceFixture.artifactRef.contentHash)
  expect(requestedArtifact.searchParams.get('sourceDigest')).toBe(sourceFixture.artifactRef.sourceDigest)

  const viewportWidth = await page.evaluate(() => window.innerWidth)
  if (viewportWidth <= 900) await page.getByRole('button', { name: locale === 'zh' ? '对话' : 'Conversations', exact: true }).click()
  await page.locator('.agent-session-console').getByRole('button').filter({ hasText: GOAL_B }).first().click()
  await showTaskDetails(page, locale)
  await expect.poll(() => fixture.eventRequests.get(SESSION_B)?.length ?? 0, { timeout: 10_000 }).toBeGreaterThan(0)
  await expect(page.locator('[data-agent-related-task-sources="true"]')).toHaveCount(0)
  await expect(page.locator('[data-selected-job-draft="true"]')).toHaveCount(0)

  if (viewportWidth <= 900) await page.getByRole('button', { name: locale === 'zh' ? '对话' : 'Conversations', exact: true }).click()
  await page.locator('.agent-session-console').getByRole('button').filter({ hasText: persistedTrace.planLedger.goal! }).first().click()
  if (viewportWidth > 900) await showTaskDetails(page, locale)
  await expect(sources).toBeVisible({ timeout: 10_000 })
  await expect(sources.locator('[data-task-graph-source-detail="true"]')).toHaveCount(0)
  expect(sourceDetailRequests).toHaveLength(1)
  expect(artifactRequests).toHaveLength(1)
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})

type ScheduledRecoveryPhase = 'waiting' | 'stopped' | 'new-turn' | 'clear'

function scheduledRecoveryTurnResponse(sessionId: string, phase: ScheduledRecoveryPhase) {
  const active = phase === 'waiting' || phase === 'new-turn'
  const turn = active ? {
    id: phase === 'new-turn' ? 'scheduled-source-recovery-successor' : 'scheduled-source-recovery-waiting',
    sessionId,
    goal: 'Synthetic scheduled objective',
    status: phase === 'waiting' ? 'waiting_for_dependency' : 'in_progress',
    revision: phase === 'new-turn' ? 2 : 1,
  } : null
  return {
    turns: turn ? [turn] : [],
    projection: {
      activeTurnId: turn?.id ?? null,
      activeTurn: turn ? { id: turn.id, status: turn.status, revision: turn.revision } : null,
      queuedInputCount: 0,
      scheduledPipelineRecoveryReason: phase === 'waiting' || phase === 'stopped'
        ? 'scheduled_pipeline_source_changed'
        : null,
    },
  }
}

async function installScheduledSourceRecoveryFixture(page: Page) {
  const base = await installTaskGraphFixture(page, persistedTraceParserFixture())
  let phase: ScheduledRecoveryPhase = 'waiting'
  let holdSessionB = false
  let signalSessionBRead!: () => void
  let releaseSessionBGate!: () => void
  let sessionBReadSignaled = false
  const sessionBReadStarted = new Promise<void>(resolve => { signalSessionBRead = resolve })
  const sessionBGate = new Promise<void>(resolve => { releaseSessionBGate = resolve })
  const turnReads = new Map<string, number>()
  const lastTurnResponses = new Map<string, ReturnType<typeof scheduledRecoveryTurnResponse>>()
  const apiWrites: string[] = []

  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/') && request.method() !== 'GET') {
      apiWrites.push(`${request.method()} ${url.pathname}`)
    }
  })
  await page.route(url => /^\/api\/agent\/sessions\/[^/]+\/turns$/.test(url.pathname), async route => {
    const request = route.request()
    if (request.method() !== 'GET') return route.fallback()
    const segments = new URL(request.url()).pathname.split('/')
    const sessionId = decodeURIComponent(segments.at(-2) ?? '')
    if (sessionId !== base.sessionA && sessionId !== SESSION_B) return route.fallback()
    if (sessionId === SESSION_B && holdSessionB) {
      if (!sessionBReadSignaled) {
        sessionBReadSignaled = true
        signalSessionBRead()
      }
      await sessionBGate
    }
    const response = scheduledRecoveryTurnResponse(sessionId, sessionId === base.sessionA ? phase : 'clear')
    turnReads.set(sessionId, (turnReads.get(sessionId) ?? 0) + 1)
    lastTurnResponses.set(sessionId, response)
    return json(route, response)
  })

  return {
    ...base,
    apiWrites,
    lastTurnResponse(sessionId: string) { return lastTurnResponses.get(sessionId) ?? null },
    holdSessionBReads() { holdSessionB = true },
    releaseSessionBReads() { releaseSessionBGate() },
    sessionBReadStarted,
    setPhase(next: ScheduledRecoveryPhase) { phase = next },
    turnReadCount(sessionId: string) { return turnReads.get(sessionId) ?? 0 },
  }
}

test('mounted Workbench shows scheduled source recovery and clears it after a refreshed Turn', async ({ page }) => {
  const fixture = await installScheduledSourceRecoveryFixture(page)
  await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${encodeURIComponent(fixture.sessionA)}`)
  const notice = page.getByTestId('source-change-recovery-notice')
  await expect.poll(() => fixture.turnReadCount(fixture.sessionA)).toBeGreaterThan(0)
  await expect(notice).toContainText('This scheduled run cannot continue')
  await expect(notice).toContainText('Stop this run')
  await expect(notice).toContainText('Run Now')
  await expect(notice).toContainText('current settings')
  await expect(notice.locator('button, a, form')).toHaveCount(0)

  fixture.setPhase('stopped')
  let previousReads = fixture.turnReadCount(fixture.sessionA)
  await page.reload()
  await expect.poll(() => fixture.turnReadCount(fixture.sessionA)).toBeGreaterThan(previousReads)
  await expect(notice).toContainText('This scheduled run stopped')
  await expect(notice).not.toContainText('Stop this run')
  await expect(notice).toContainText('Run Now')

  fixture.setPhase('new-turn')
  previousReads = fixture.turnReadCount(fixture.sessionA)
  await page.reload()
  await expect.poll(() => fixture.turnReadCount(fixture.sessionA)).toBeGreaterThan(previousReads)
  expect(fixture.lastTurnResponse(fixture.sessionA)?.projection).toMatchObject({
    activeTurnId: 'scheduled-source-recovery-successor',
    scheduledPipelineRecoveryReason: null,
  })
  await expect(notice).toHaveCount(0)
  expect(fixture.apiWrites).toEqual([])
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})

test('mounted Workbench hides the previous Session notice while the new Session read is pending', async ({ page }) => {
  const fixture = await installScheduledSourceRecoveryFixture(page)
  fixture.holdSessionBReads()
  await page.goto(`/agent-preview?supervisor=1&locale=en&sessionId=${encodeURIComponent(fixture.sessionA)}`)
  const notice = page.getByTestId('source-change-recovery-notice')
  await expect(notice).toContainText('Stop this run')

  const mobile = await page.evaluate(() => window.innerWidth <= 900)
  if (mobile) await page.getByRole('button', { name: 'Conversations', exact: true }).click()
  await page.locator('.agent-session-console').getByRole('button').filter({ hasText: GOAL_B }).first().click()
  try {
    await fixture.sessionBReadStarted
    await expect(notice).toHaveCount(0)
  } finally {
    fixture.releaseSessionBReads()
  }

  await expect.poll(() => fixture.turnReadCount(SESSION_B)).toBeGreaterThan(0)
  expect(fixture.lastTurnResponse(SESSION_B)?.projection).toMatchObject({
    activeTurnId: null,
    scheduledPipelineRecoveryReason: null,
  })
  await expect(notice).toHaveCount(0)
  expect(fixture.apiWrites).toEqual([`PATCH /api/agent/sessions/${SESSION_B}`])
  expect(fixture.forbiddenApiRequests).toEqual([])
  expect(fixture.externalRequests).toEqual([])
})
