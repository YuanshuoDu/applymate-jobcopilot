import React from 'react'
import { createHash } from 'node:crypto'
import { canonicalJson } from '@jobcopilot/shared'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useApi } from '@/lib/hooks'

type ReadOptions = Parameters<typeof useApi>[1]
type HookState = { slots: unknown[]; next: number; effect?: React.EffectCallback }

const supervisorApi = vi.hoisted(() => {
  const shortlistTransaction = {
    $queryRaw: vi.fn(async () => [] as unknown[]),
    subAgentTask: { findMany: vi.fn(async () => [] as unknown[]) },
    job: { findMany: vi.fn(async () => [] as unknown[]) },
  }
  return {
    calls: [] as string[], responses: new Map<string, unknown>(), options: new Map<string, ReadOptions | undefined>(),
    graphRead: vi.fn(), taskRead: vi.fn(), tenantRead: vi.fn(), hook: null as HookState | null,
    draftSourceTurnIds: [] as Array<string | null | undefined>,
    shortlistTransaction,
    transaction: vi.fn(async (callback: (tx: typeof shortlistTransaction) => unknown) => callback(shortlistTransaction)),
  }
})
const rootWaitRoute = vi.hoisted(() => ({
  requireAuth: vi.fn(), transaction: vi.fn(), sessionFindFirst: vi.fn(), turnFindMany: vi.fn(), rawQuery: vi.fn(),
  tenant: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: {
  agentSession: { findFirst: async ({ where }: { where: { userId: string; id: string } }) =>
    where.userId === "fixture-owner" && where.id === "session-1" ? { id: where.id } : null },
  agentItem: { findFirst: supervisorApi.graphRead }, subAgentTask: { findMany: supervisorApi.taskRead },
  agentEvent: { findMany: async () => [] },
  $transaction: (callback: (tx: unknown) => unknown, options?: unknown) => options
    ? rootWaitRoute.transaction(callback, options) : supervisorApi.transaction(callback),
} }))
vi.mock("@/lib/db/tenant-store", () => ({ runWithTenantContext: (userId: string, read: () => unknown) => {
  supervisorApi.tenantRead(userId)
  return userId === "user_1" ? rootWaitRoute.tenant(userId, read) : read()
} }))
vi.mock("@/lib/api-helpers", () => ({
  requireAuth: (request: Request) => new URL(request.url).pathname.endsWith("/root-budget-wait")
    ? rootWaitRoute.requireAuth(request) : Promise.resolve({ userId: "fixture-owner" }),
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
}))
vi.mock("@/lib/hooks", () => ({ useApi: (url: string, options?: ReadOptions) => {
  supervisorApi.calls.push(url)
  supervisorApi.options.set(url, options)
  return supervisorApi.responses.get(url) ?? { data: null, loading: options?.enabled === false,
    error: options?.enabled === false ? 'disabled query error' : null, refetch: () => undefined }
} }))
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null, status: "unauthenticated" }) }))

// Exercise the real read hook without a browser dependency in the node suite.
// The component rendering below still uses real React and its usual fixture reads.
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState(initial: unknown) {
      const hook = supervisorApi.hook
      if (!hook) return react.useState(initial)
      const index = hook.next++
      if (!(index in hook.slots)) hook.slots[index] = typeof initial === 'function' ? initial() : initial
      return [hook.slots[index], (value: unknown) => { hook.slots[index] = value }]
    },
    useRef(initial: unknown) {
      const hook = supervisorApi.hook
      if (!hook) return react.useRef(initial)
      const index = hook.next++
      if (!(index in hook.slots)) hook.slots[index] = { current: initial }
      return hook.slots[index]
    },
    useCallback<T extends (...args: never[]) => unknown>(callback: T, dependencies: React.DependencyList) {
      return supervisorApi.hook ? callback : react.useCallback(callback, dependencies)
    },
    useEffect(effect: React.EffectCallback, dependencies?: React.DependencyList) {
      if (supervisorApi.hook) supervisorApi.hook.effect = effect
      else react.useEffect(effect, dependencies)
    },
  }
})
vi.mock('./SelectedJobDraftArtifact', async importOriginal => {
  const actual = await importOriginal<typeof import('./SelectedJobDraftArtifact')>()
  return { ...actual, SelectedJobDraftArtifact: (props: React.ComponentProps<typeof actual.SelectedJobDraftArtifact>) => {
    supervisorApi.draftSourceTurnIds.push(props.reviewSourceTurnId)
    return <actual.SelectedJobDraftArtifact {...props} />
  } }
})

import { translate } from '@/lib/i18n'
import { GET as getTaskLedger } from '@/app/api/agent/sessions/[id]/tasks/route'
import { itemDto, turnDto, type ItemQueryRow } from '@/app/api/agent/sessions/query-dto'
import { projectCurrentTaskGraph } from './task-graph-plan'
import { createTimelineState, selectTimelineItems, timelineReducer } from './timeline-reducer'
import { AgentSupervisorPanel, EvidenceSummary, projectSelectedEvidence, selectedWorkerForNode } from './AgentSupervisorPanel'
import { ChildWorkerAttachView, type ChildWorkerTask } from './ChildWorkerAttachView'
import { projectSelectedTaskInterrupt } from './task-tree-projection'
import { TaskInterruptControl } from './TaskTreePanel'
import type { AgentTimelineSnapshot } from './use-agent-timeline'
import type { TimelineItem } from './timeline-reducer'
import type { TaskTreeNode } from './types'
import { SELECTED_JOB_PREPARATION_MESSAGE_TEXT } from './selected-job-preparation-action'
import { buildTaskGraphTaskLookupUrl } from './task-graph-plan-query'
import { createApprovalLedgerState, reduceApprovalLedger, selectApprovalLedgerProjection } from './approval-ledger-view'

function item(overrides: Partial<TimelineItem> = {}): TimelineItem {
  return {
    schemaVersion: 'agent-harness.v2', id: 'item-1', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: null,
    type: 'tool_result', status: 'completed', phase: 'commentary', revision: 1, content: { toolName: 'jobs.search', toolCallId: 'call-1', outputAvailable: true },
    startedAt: null, completedAt: null, createdAt: '2026-09-16T00:00:00.000Z', updatedAt: '2026-09-16T00:00:00.000Z', source: 'replay', sequence: null, ...overrides,
  }
}

const t = (key: string) => translate('en', key)

function pendingApprovalTimeline(): AgentTimelineSnapshot {
  const requested = { schemaVersion: 'agent-harness.v2', id: 'request-current', sessionId: 'session-1', turnId: 'turn-current',
    itemId: null, taskId: null, type: 'approval.requested', actor: 'orchestrator', sequence: '1',
    payload: { approvalId: 'opaque-approval', action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 2 } }
  return { sessionId: 'session-1', items: [], lastEventId: null, lifecycleRevision: 0, cognitiveAgenda: null, cognitiveAgendas: [],
    approvalLedger: selectApprovalLedgerProjection(reduceApprovalLedger(createApprovalLedgerState('session-1'), requested)),
    connection: 'connected', restoring: false, error: null }
}

const objectiveScope = { sessionId: 'session-1', turnId: 'revised-objective', rootTaskId: 'root-objective', userId: 'fixture-owner' }
const prepScope = { ...objectiveScope, turnId: 'previous-preparation', rootTaskId: 'root-preparation' }
const previousStart = new Date('2026-10-01T10:00:00.000Z')
const objectiveStart = new Date('2026-10-01T11:00:00.000Z')

type FixtureNode = { key: string; templateId: string; taskId: string; goal: string; verification?: object }
type FixtureState = { revision: number; nodes: readonly FixtureNode[] }
type FixtureSnapshot = { nodes: readonly FixtureNode[] }
type WriterClient = { query(sql: string, values: readonly unknown[]): Promise<{ rowCount: number; rows: object[] }> }

// The Worker modules are loaded by Vitest without compiling their sources with Web's TypeScript target.
const [graphBuilder, snapshotBuilder, graphWriter, verifier] = await Promise.all([
  vi.importActual<{
    createInitialTaskGraphState(): FixtureState
    appendTaskGraphProposal(state: FixtureState, proposal: object, options: object): { ok: true; state: FixtureState } | { ok: false }
  }>('../../../../../worker/src/runtime/planning/task-graph.ts'),
  vi.importActual<{
    taskGraphSnapshot(state: FixtureState, taskIds: ReadonlyMap<string, string>, pin?: readonly string[]): FixtureSnapshot
    taskGraphState(snapshot: FixtureSnapshot, revision: number, statuses: ReadonlyMap<string, object>, events: readonly unknown[]): FixtureState
    taskGraphItemId(rootTaskId: string): string
    taskGraphProposalKey(rootTaskId: string, observedRevision: number): string
    taskGraphFingerprint(proposal: object): string
  }>('../../../../../worker/src/runtime/subagents/task-graph-snapshot.ts'),
  vi.importActual<{ writePlanReceiptWithIdentity(client: WriterClient, input: object): Promise<{ id: string }> }>(
    '../../../../../worker/src/runtime/subagents/task-graph-pg-events.ts'),
  vi.importActual<{ evaluateTaskGraphVerification(contract: object, evidence: object): { status: string; reasonCode: string; criteria: object[] } }>(
    '../../../../../worker/src/runtime/planning/task-graph-verification.ts'),
])

const constructNode = (key: string, templateId: string, goal: string, dependsOn: string[], verification?: object) =>
  ({ key, templateId, goal, dependsOn, successCriteria: ['Return exact evidence'], ...(verification ? { verification } : {}) })
const locationContract = (city: string) => ({ schemaVersion: 'agent-harness.v2.task-graph-verification.v2', role: 'scout',
  criteria: [{ id: 'location', check: { kind: 'candidate_location_in', locations: [city] } }] })
const analysisContract = { schemaVersion: 'agent-harness.v2.task-graph-verification.v2', role: 'analyst',
  criteria: [{ id: 'finding', check: { kind: 'finding_count_gte', minimum: 1 } }] }
const childId = (node: { key: string }) => 'fixture-' + node.key
const idMap = (state: FixtureState) => new Map(state.nodes.map(node => [node.key, childId(node)]))

function appendGraph(state: FixtureState, nodes: ReturnType<typeof constructNode>[]) {
  const proposal = { expectedRevision: state.revision, nodes }
  const created = graphBuilder.appendTaskGraphProposal(state, proposal, {
    registeredTemplateIds: new Set(['scout', 'analyst', 'cover_letter_writer']), maxNodes: 8, maxDepth: 8,
  })
  if (!created.ok) throw new Error('Expected the native TaskGraph builder to accept the fixture proposal')
  return { proposal, state: created.state }
}

async function persistedGraph(scope: typeof objectiveScope, plan: ReturnType<typeof appendGraph>, at: Date, pin?: readonly string[]) {
  const snapshot = snapshotBuilder.taskGraphSnapshot(plan.state, idMap(plan.state), pin)
  let itemRow: ItemQueryRow | undefined
  const writer: WriterClient = { query: async (sql, values) => {
    if (sql.startsWith('INSERT INTO "agent_items"')) {
      const [id, sessionId, turnId, stepId, taskId, type, revision, content] = values
      expect(values[9]).toBe(scope.userId)
      expect(values[10]).toBe(plan.proposal.expectedRevision)
      itemRow = { id: String(id), sessionId: String(sessionId), turnId: String(turnId), stepId: String(stepId), taskId: String(taskId),
        type: String(type), revision: Number(revision), content: JSON.parse(String(content)) as unknown, status: 'streaming',
        phase: null, startedAt: at, completedAt: null, createdAt: at, updatedAt: at }
      return { rowCount: 1, rows: [{ id }] }
    }
    if (sql.startsWith('UPDATE "agent_sessions"')) return { rowCount: 1, rows: [{ eventSequence: '80' }] }
    if (sql.startsWith('INSERT INTO "agent_events"') || sql.startsWith('INSERT INTO "agent_outbox"')) return { rowCount: 1, rows: [] }
    throw new Error('Unexpected query from the TaskGraph writer')
  } }
  await graphWriter.writePlanReceiptWithIdentity(writer, { scope: { ...scope, parentTaskId: scope.rootTaskId, stepId: 'plan-step' },
    state: plan.state, snapshot, expectedRevision: plan.proposal.expectedRevision, now: at,
    idempotencyKey: snapshotBuilder.taskGraphProposalKey(scope.rootTaskId, plan.proposal.expectedRevision),
    fingerprint: snapshotBuilder.taskGraphFingerprint(plan.proposal),
    receipt: { status: 'accepted', revision: plan.state.revision,
      nodes: plan.proposal.nodes.map(node => ({ key: node.key, taskId: childId(node), status: node.dependsOn.length ? 'waiting' : 'queued' })),
      readyTaskIds: plan.proposal.nodes.filter(node => !node.dependsOn.length).map(childId) } })
  if (!itemRow) throw new Error('Expected the stored Worker graph item')
  expect(itemRow.id).toBe(snapshotBuilder.taskGraphItemId(scope.rootTaskId))
  return { item: itemRow, snapshot }
}

function verifiedTaskResult(node: FixtureNode, location: string) {
  if (!node.verification) return null
  const role = node.templateId, jobId = 'fixture-job-' + location, evidenceIds = ['read:job:' + jobId]
  const candidate = { jobId, observedLocation: location, locationEvidenceStatus: 'verified', evidenceIds }
  const finding = { jobId, score: 8, evidenceIds }
  const projection = { schemaVersion: 'agent-harness.v2.task-graph-verification-evidence.v2', role, evidenceIds,
    ...(role === 'scout' ? { candidates: [candidate] } : { findings: [finding] }) }
  const evaluation = verifier.evaluateTaskGraphVerification(node.verification, projection)
  expect(evaluation.status).toBe('passed')
  const structuredResult = { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Fixture evidence verified',
    ...(role === 'scout' ? { candidates: [{ jobId, source: 'greenhouse', url: 'https://fixture.invalid/posting', evidenceIds }] } : { findings: [finding] }),
    evidence: [{ id: evidenceIds[0], kind: 'job', ref: jobId, source: 'greenhouse' }] }
  const digest = (data: object) => createHash('sha256').update(canonicalJson(data), 'utf8').digest('hex')
  return { status: 'completed', finalItemId: null, finalText: 'Completed', stepCount: 1, toolCallCount: 1, structuredResult,
    taskGraphVerificationReport: { verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', ...evaluation,
      resultDigest: digest(structuredResult), evidenceDigest: digest(projection) } }
}

function taskRows(scope: typeof objectiveScope, snapshot: FixtureSnapshot, at: Date) {
  const base = { sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, status: 'completed', failureReason: null,
    confidence: null, createdAt: at, updatedAt: at, attemptCount: 1 }
  return [
    { ...base, id: scope.rootTaskId, parentTaskId: null, path: 'fixture-root', role: 'orchestrator', taskType: 'root',
      goal: scope.turnId === prepScope.turnId ? 'Earlier cover-letter preparation' : 'Current location Objective', result: null },
    ...snapshot.nodes.map(node => {
      const role = node.templateId === 'cover_letter_writer' ? 'writer' : node.templateId
      const result = role === 'writer' ? { status: 'completed', structuredResult: {
        schemaVersion: 'agent-harness.v2.subagent.result', role: 'writer', status: 'completed',
        artifactRef: { artifactId: 'earlier-draft', version: 7, contentHash: 'sha256:' + 'a'.repeat(64), sourceDigest: 'sha256:' + 'b'.repeat(64) },
      } } : verifiedTaskResult(node, node.key.startsWith('dublin') ? 'dublin' : 'berlin')
      return { ...base, id: node.taskId, parentTaskId: scope.rootTaskId, path: 'fixture-child', role,
        taskType: role === 'scout' ? 'job_discovery' : role === 'analyst' ? 'job_analysis' : 'cover_letter_draft', goal: node.goal, result }
    }),
  ]
}

async function restoredLocationFixture(preparationRevision = 15) {
  const initial = graphBuilder.createInitialTaskGraphState()
  const preparation = appendGraph({ ...initial, revision: preparationRevision - 1 }, [constructNode('earlier-writer', 'cover_letter_writer', 'Draft the earlier cover letter', [])])
  const prior = appendGraph(initial, [constructNode('berlin-scout', 'scout', 'Preserve the previous Scout', [], locationContract('berlin'))])
  const pin = ['Current location Objective', 'Use the confirmed location']
  const priorSnapshot = snapshotBuilder.taskGraphSnapshot(prior.state, idMap(prior.state), pin)
  const continued = snapshotBuilder.taskGraphState(priorSnapshot, 5, new Map(priorSnapshot.nodes.map(node =>
    [node.taskId, { status: 'completed', failureReason: null }])), [])
  const replacement = appendGraph(continued, [
    constructNode('dublin-scout', 'scout', 'Find the newly confirmed Dublin jobs', [], locationContract('dublin')),
    constructNode('dublin-analyst', 'analyst', 'Verify only the new Dublin Scout roles', ['dublin-scout'], analysisContract),
  ])
  const previous = await persistedGraph(prepScope, preparation, previousStart)
  const current = await persistedGraph(objectiveScope, replacement, objectiveStart, pin)
  expect(current.snapshot.nodes.slice(0, 1)).toEqual(priorSnapshot.nodes)
  // A later task update on the historical Turn must not determine which Turn is current.
  const oldItem = { ...previous.item, updatedAt: new Date('2026-10-03T10:00:00.000Z') }
  const graphs = [oldItem, current.item]
  const rows = [...taskRows(prepScope, previous.snapshot, previousStart), ...taskRows(objectiveScope, current.snapshot, objectiveStart)]
  supervisorApi.graphRead.mockImplementation(async ({ where }) => graphs.find(graph => graph.id === where.id && graph.sessionId === where.sessionId) ?? null)
  supervisorApi.taskRead.mockImplementation(async ({ where }) => {
    expect(where.sessionId).toBe(objectiveScope.sessionId)
    return rows.filter(row => row.turnId === where.turnId && row.rootTaskId === where.rootTaskId && where.id.in.includes(row.id))
  })

  const message = (scope: typeof objectiveScope, content: string, createdAt: Date) => itemDto({ id: 'input-' + scope.turnId,
    sessionId: scope.sessionId, turnId: scope.turnId, stepId: null, taskId: null, type: 'user_message', phase: 'commentary',
    status: 'completed', revision: 0, content: { parts: [{ type: 'text', text: content }] },
    createdAt, updatedAt: createdAt, startedAt: createdAt, completedAt: createdAt })
  const snapshot = [message(prepScope, SELECTED_JOB_PREPARATION_MESSAGE_TEXT, previousStart),
    message(objectiveScope, 'Find qualified roles', objectiveStart), ...graphs.map(itemDto)]
  const state = timelineReducer(createTimelineState(objectiveScope.sessionId), { type: 'hydrate', items: snapshot })
  const replay = timelineReducer(timelineReducer(state, { type: 'disconnected' }), { type: 'hydrate', items: snapshot })
  const live = timelineReducer(replay, { type: 'connected' })
  const items = selectTimelineItems(live)
  const url = buildTaskGraphTaskLookupUrl(objectiveScope.sessionId, items, objectiveScope.turnId)!
  const oldUrl = buildTaskGraphTaskLookupUrl(objectiveScope.sessionId, items, prepScope.turnId)!
  const read = async (target: string) => {
    const response = await getTaskLedger(new Request('http://fixture.invalid' + target) as never,
      { params: Promise.resolve({ id: objectiveScope.sessionId }) })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(supervisorApi.transaction).toHaveBeenCalled()
    expect(supervisorApi.shortlistTransaction.$queryRaw).toHaveBeenCalled()
    expect(body).not.toHaveProperty('discoveryShortlist')
    return body
  }
  const turns = graphs.map(graph => turnDto({ id: graph.turnId, sessionId: graph.sessionId, source: 'user', executionMode: 'canonical_task_graph',
    status: 'completed', revision: 4, input: { goal: graph.turnId, ...(graph.turnId === prepScope.turnId
      ? { selectedJobPreparation: { jobId: 'earlier-saved-job' } } : {}) },
    steps: [], items: [], createdAt: new Date(graph.createdAt), updatedAt: new Date(graph.updatedAt), completedAt: new Date(graph.createdAt) }))
  return { current: await read(url), old: await read(oldUrl), turns, items, url, oldUrl }
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(accept => { resolve = accept })
  return { promise, resolve }
}

function renderSupervisor(sessionId: string, lifecycleRevision = 0) {
  return renderToStaticMarkup(<AgentSupervisorPanel sessionId={sessionId} timeline={{
    ...pendingApprovalTimeline(), sessionId, lifecycleRevision,
    approvalLedger: selectApprovalLedgerProjection(createApprovalLedgerState(sessionId)),
  }} />)
}

const rootWaitRouteTx = {
  $queryRaw: rootWaitRoute.rawQuery,
  agentSession: { findFirst: rootWaitRoute.sessionFindFirst },
  agentTurn: { findMany: rootWaitRoute.turnFindMany },
}

function rootWaitRow(status: 'waiting' | 'ready' | 'timed_out', sessionStatus: 'running' | 'paused') {
  const resolvedAt = status === 'waiting' ? null : new Date('2026-12-07T10:30:00.000Z')
  return {
    waitId: 'wait_private', userId: 'user_1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root_private', stepId: 'step_private',
    idempotencyKey: 'wait_private', protocolVersion: 1, anchorKind: 'task_graph', anchorReceiptEventId: 'event_private',
    anchorStepId: 'anchor_private', anchorStepOrdinal: 1, anchorRevision: 2, status, errorCode: null,
    deadlineAt: new Date('2026-12-07T11:00:00.000Z'), createdAt: new Date('2026-12-07T10:00:00.000Z'), resolvedAt,
    suspendedAt: new Date('2026-12-07T10:05:00.000Z'), consumedAt: null, targetCount: 2,
    endedTargetCount: status === 'ready' ? 2 : 1, targetIdsValid: true, matchedIdsValid: true, matchedSubset: true,
    sessionIdJoined: 'session-1', sessionUserId: 'user_1', sessionStatus, turnIdJoined: 'turn-1', turnSessionId: 'session-1',
    turnUserId: 'user_1', turnRootTaskId: 'root_private', turnStatus: 'waiting_for_dependency', turnLeaseOwnerId: null,
    turnLeaseStartedAt: null, turnLeaseExpiresAt: null, rootId: 'root_private', rootSessionId: 'session-1', rootTurnId: 'turn-1',
    rootRootTaskId: 'root_private', rootParentTaskId: null, rootRole: 'orchestrator', rootTaskType: 'root', rootStatus: 'waiting',
    rootLeaseOwner: null, rootLeaseExpiresAt: null, rootInterruptRequestedAt: null, rootClosedAt: null,
    stepIdJoined: 'step_private', stepSessionId: 'session-1', stepTurnId: 'turn-1', stepTaskId: 'root_private',
    stepAttempt: 1, stepStatus: 'waiting_for_dependency', readAt: new Date('2026-12-07T10:31:00.000Z'),
  }
}

async function loadRootWaitThroughRoute(input: { readonly sessionStatus: 'running' | 'paused'; readonly status: 'waiting' | 'ready' | 'timed_out'; readonly parked?: boolean }) {
  vi.stubEnv('AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED', 'true')
  rootWaitRoute.requireAuth.mockReset().mockResolvedValue({ userId: 'user_1' })
  rootWaitRoute.sessionFindFirst.mockReset().mockResolvedValue({ id: 'session-1', status: input.sessionStatus })
  rootWaitRoute.turnFindMany.mockReset().mockResolvedValue(input.parked === false ? [] : [{ id: 'turn-1', rootTaskId: 'root_private' }])
  rootWaitRoute.rawQuery.mockReset().mockResolvedValue(input.parked === false ? [] : [rootWaitRow(input.status, input.sessionStatus)])
  rootWaitRoute.tenant.mockReset().mockImplementation(async (_userId: string, callback: () => Promise<unknown>) => callback())
  rootWaitRoute.transaction.mockReset().mockImplementation(async (callback: (client: typeof rootWaitRouteTx) => Promise<unknown>) => callback(rootWaitRouteTx))
  const { GET } = await import('@/app/api/agent/sessions/[id]/root-budget-wait/route')
  const response = await GET(new Request('http://localhost/api/agent/sessions/session-1/root-budget-wait') as never,
    { params: Promise.resolve({ id: 'session-1' }) })
  const body = await response.json() as { rootBudgetWaitStatus?: unknown }
  const url = '/api/agent/sessions/session-1/root-budget-wait'
  supervisorApi.responses.set(url, { data: body, loading: false, error: null, refetch: vi.fn() })
  return { body, url }
}

async function mountTaskList(sessionId: string) {
  const url = `/api/agent/sessions/${sessionId}/tasks?limit=100`
  renderSupervisor(sessionId)
  expect(supervisorApi.calls).toContain(url)
  const options = supervisorApi.options.get(url)
  const hooks = await vi.importActual<typeof import('@/lib/hooks')>('@/lib/hooks')
  const state: HookState = { slots: [], next: 0 }
  const read = () => {
    state.next = 0
    supervisorApi.hook = state
    try { return hooks.useApi<{ tasks: ChildWorkerTask[] }>(url, options) }
    finally { supervisorApi.hook = null }
  }
  const api = read()
  const cleanup = state.effect?.()
  return { url, api, read, cleanup: () => { if (cleanup) cleanup() } }
}

function scoutTask(status: 'running' | 'failed', sessionId = 'session-1'): ChildWorkerTask {
  return { id: 'scout-1', sessionId, turnId: 'objective', rootTaskId: 'root-objective', parentTaskId: 'root-objective',
    role: 'scout', taskType: 'job_discovery', status, goal: 'Find candidate roles', attemptCount: 1, hasResult: false,
    failureReason: status === 'failed' ? 'task_graph_child_deadline_exceeded' : null }
}

describe('AgentSupervisorPanel task-list requests', () => {
  const cleanups: (() => void)[] = []
  beforeEach(() => {
    supervisorApi.calls = []
    supervisorApi.responses.clear()
    supervisorApi.options.clear()
  })
  afterEach(() => {
    cleanups.splice(0).forEach(cleanup => cleanup())
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('keeps the confirmed deadline and disabled follow-up after the older running read returns', async () => {
    const older = deferredResponse(), terminal = deferredResponse()
    const running = scoutTask('running'), failed = scoutTask('failed')
    const fetchTasks = vi.fn()
      .mockResolvedValueOnce(Response.json({ tasks: [running] }))
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(terminal.promise)
    vi.stubGlobal('fetch', fetchTasks)
    const taskList = await mountTaskList('session-1')
    cleanups.push(taskList.cleanup)
    await vi.waitFor(() => expect(taskList.read().data?.tasks).toEqual([running]))
    const outstanding = taskList.api.refetch()
    const reconnected = taskList.api.refetch()
    terminal.resolve(Response.json({ tasks: [failed] }))
    await reconnected

    const assertFailure = () => {
      const readback = taskList.read()
      expect(readback).toMatchObject({ data: { tasks: [failed] }, loading: false, error: null })
      supervisorApi.responses.set(taskList.url, readback)
      expect(renderSupervisor('session-1', 2)).toContain('The task reached its time limit.')
      const task = readback.data!.tasks[0]
      const worker = renderToStaticMarkup(<ChildWorkerAttachView sessionId="session-1" task={task} items={[]} onClose={vi.fn()} onConflict={vi.fn()} />)
      expect(worker).toContain('The task reached its time limit.')
      expect(worker).toMatch(/<textarea[^>]+disabled=""/)
    }
    assertFailure()
    older.resolve(Response.json({ tasks: [running] }))
    await outstanding
    assertFailure()
    expect(fetchTasks.mock.calls.map(([url, options]) => [url, options.cache])).toEqual(Array(3).fill([taskList.url, 'no-store']))
  })

  it('renders only the real owner-scoped paused ready projection without presenting goal completion', async () => {
    const { body, url } = await loadRootWaitThroughRoute({ sessionStatus: 'paused', status: 'ready' })
    expect(body).toEqual({ rootBudgetWaitStatus: {
      status: 'ready', paused: true, deadlineAt: '2026-12-07T11:00:00.000Z', targetCount: 2, endedTargetCount: 2,
    } })
    expect(rootWaitRoute.sessionFindFirst).toHaveBeenCalledWith({
      where: { id: 'session-1', userId: 'user_1' }, select: { id: true, status: true },
    })
    expect(rootWaitRoute.turnFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: 'session-1', userId: 'user_1', status: 'waiting_for_dependency' }, take: 2,
    }))
    expect(rootWaitRoute.transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: 'RepeatableRead' })
    const query = rootWaitRoute.rawQuery.mock.calls[0]?.[0] as unknown as { sql?: string }
    expect(query.sql).toContain('wait."userId" = ?')
    expect(query.sql).toContain('wait."sessionId" = ?')
    expect(query.sql).toContain('wait."turnId" = ?')
    expect(query.sql).toContain('wait."rootTaskId" = ?')
    const html = renderSupervisor('session-1')
    expect(supervisorApi.calls).toContain(url)
    expect(supervisorApi.options.get(url)).toMatchObject({ enabled: true, cache: false, latestOnly: true })
    expect(html).toContain('Child work ended')
    expect(html).toContain('this does not mean your overall goal is complete')
    expect(html).not.toContain('wait_private')
    expect(html).not.toContain('root_private')
    expect(html).not.toContain('step_private')
  })

  it('hides resolved work while running and when a wake has requeued the Root Turn', async () => {
    const retained = await loadRootWaitThroughRoute({ sessionStatus: 'running', status: 'ready' })
    expect(retained.body).toEqual({ rootBudgetWaitStatus: null })
    expect(rootWaitRoute.rawQuery).toHaveBeenCalledTimes(1)
    const runningHtml = renderSupervisor('session-1')
    expect(runningHtml).not.toContain('data-root-budget-wait-status')

    const requeued = await loadRootWaitThroughRoute({ sessionStatus: 'running', status: 'ready', parked: false })
    expect(requeued.body).toEqual({ rootBudgetWaitStatus: null })
    expect(rootWaitRoute.turnFindMany).toHaveBeenCalledTimes(1)
    expect(rootWaitRoute.rawQuery).not.toHaveBeenCalled()
    const html = renderSupervisor('session-1')
    expect(html).not.toContain('data-root-budget-wait-status')
  })

  it('drops a pending read when its panel unmounts and preserves current loading, error and empty states', async () => {
    const outdated = deferredResponse(), current = deferredResponse(), empty = deferredResponse()
    const previous = scoutTask('failed')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ tasks: [previous] }))
      .mockReturnValueOnce(outdated.promise)
      .mockReturnValueOnce(current.promise)
      .mockReturnValueOnce(empty.promise))
    const old = await mountTaskList('session-1')
    await vi.waitFor(() => expect(old.read().data?.tasks).toEqual([previous]))
    const ongoing = old.api.refetch()
    old.cleanup()
    const taskList = await mountTaskList('session-2')
    cleanups.push(taskList.cleanup)

    const display = () => {
      supervisorApi.responses.set(taskList.url, taskList.read())
      return renderSupervisor('session-2')
    }
    expect(display()).toContain(t('agent.loadingTasks'))
    outdated.resolve(Response.json({ tasks: [scoutTask('running')] }))
    await ongoing
    expect(old.read().data?.tasks).toEqual([previous])
    expect(taskList.read()).toMatchObject({ data: null, loading: true, error: null })
    current.resolve(Response.json({ error: 'Could not load tasks' }, { status: 503 }))
    await vi.waitFor(() => expect(taskList.read()).toMatchObject({ loading: false, error: 'Could not load tasks' }))
    expect(display()).toContain(t('agent.supervisorUnavailable'))
    const reload = taskList.api.refetch()
    empty.resolve(Response.json({ tasks: [] }))
    await reload
    expect(taskList.read()).toMatchObject({ data: { tasks: [] }, loading: false, error: null })
    expect(display()).toContain(t('agent.noTaskRecords'))
  })
})

describe('AgentSupervisorPanel selected evidence', () => {
  beforeEach(() => {
    supervisorApi.calls = []
    supervisorApi.responses.clear()
    supervisorApi.options.clear()
    supervisorApi.draftSourceTurnIds = []
    supervisorApi.graphRead.mockReset()
    supervisorApi.taskRead.mockReset()
    supervisorApi.tenantRead.mockClear()
    supervisorApi.transaction.mockReset().mockImplementation(async callback => callback(supervisorApi.shortlistTransaction))
    supervisorApi.shortlistTransaction.$queryRaw.mockReset().mockResolvedValue([])
    supervisorApi.shortlistTransaction.subAgentTask.findMany.mockReset().mockResolvedValue([])
    supervisorApi.shortlistTransaction.job.findMany.mockReset().mockResolvedValue([])
  })

  it('resolves the selected child node to exactly that worker task', () => {
    const tasks = [
      { id: 'root-1', sessionId: 'session-1', role: 'orchestrator', taskType: 'root', status: 'running', goal: 'Root', hasResult: false },
      { id: 'child-a', sessionId: 'session-1', rootTaskId: 'root-1', parentTaskId: 'root-1', role: 'scout', taskType: 'scout', status: 'running', goal: 'A', hasResult: false, attemptCount: 1 },
      { id: 'child-b', sessionId: 'session-1', rootTaskId: 'root-1', parentTaskId: 'root-1', role: 'analyst', taskType: 'analyst', status: 'running', goal: 'B', hasResult: false, attemptCount: 2 },
    ]
    expect(selectedWorkerForNode({ id: 'task:child-b', kind: 'task', label: 'B', status: 'running' }, tasks)?.id).toBe('child-b')
    expect(selectedWorkerForNode({ id: 'turn:turn-1', kind: 'turn', label: 'Turn', status: 'running' }, tasks)).toBeNull()
  })

  it('projects an eligible selected child into the accessible interrupt action', () => {
    const task = {
      id: 'child-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: 'root-1',
      role: 'researcher', taskType: 'research', status: 'running', goal: 'Research roles', hasResult: false,
    }
    const turn = {
      id: 'turn-1', sessionId: 'session-1', source: 'message', goal: 'Find roles', status: 'in_progress', revision: 1,
      activeStepId: null, finalItemId: null, createdAt: '2026-09-16T00:00:00.000Z', updatedAt: '2026-09-16T00:00:00.000Z', completedAt: null,
    }
    const node: TaskTreeNode = { id: 'task:child-1', kind: 'task', label: 'Research roles', status: 'running' }
    const projected = projectSelectedTaskInterrupt([task], [turn], node, [])
    expect(projected).toMatchObject({ task: { id: 'child-1' }, status: null, eligible: true })

    const html = renderToStaticMarkup(<TaskInterruptControl sessionId="session-1" taskId={projected!.task.id} taskLabel={node.label} eligible={projected!.eligible} status={projected!.status} onAccepted={vi.fn()} />)
    expect(html).toContain('Interrupt task and descendants')
    expect(html).toContain('Research roles and all descendants?')
    expect(html).toContain('role="alertdialog"')
  })

  it('keeps the supervisor hidden when no session is selected', () => {
    const timeline = {
      sessionId: null,
      items: [],
      lastEventId: null,
      lifecycleRevision: 0,
      cognitiveAgenda: null,
      cognitiveAgendas: [],
      approvalLedger: { sessionId: 'draft', approvals: [], pending: [], pendingActions: [], currentPending: null, pendingCount: 0 },
      connection: 'idle',
      restoring: false,
      error: null,
    } satisfies AgentTimelineSnapshot

    expect(renderToStaticMarkup(<AgentSupervisorPanel sessionId={null} timeline={timeline} />)).toBe('')
  })

  it('uses the exact paused Turn for the current plan and selects its verified listed Root', () => {
    const sessionId = 'session-1', turnId = 'turn-paused', rootTaskId = 'root-paused'
    const createdAt = '2026-10-27T11:58:00.000Z', updatedAt = '2026-10-27T12:06:00.000Z'
    const graph = item({ id: 'graph-paused', taskId: rootTaskId, turnId, type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [{ key: 'scout', templateId: 'scout',
        goal: 'Read original plan', successCriteria: ['Read one result'], dependsOn: [], depth: 1, taskId: 'paused-scout' }] } })
    const wrongGraph = { ...graph, id: 'wrong-graph', taskId: 'other-root', revision: 5 }
    const root = { id: rootTaskId, rootTaskId, sessionId, turnId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
      status: 'queued', goal: 'Original objective', hasResult: true, createdAt, updatedAt }
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', { data: { turns: [], projection: {
      activeTurnId: turnId, activeTurn: { id: turnId, status: 'queued', revision: 7, goal: root.goal },
      currentPausedRootTarget: { sessionId, turnId, rootTaskId, turnRevision: 7, createdAt, updatedAt, rootUpdatedAt: updatedAt },
    } } })
    supervisorApi.responses.set('/api/agent/sessions/session-1/tasks?limit=100', { data: { tasks: [root] } })
    const timeline = { ...pendingApprovalTimeline(), items: [graph, wrongGraph] }

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId={sessionId} timeline={timeline} controlStatus="paused" />)
    const exactPlanUrl = buildTaskGraphTaskLookupUrl(sessionId, [graph], turnId)
    expect(exactPlanUrl).not.toBeNull()
    expect(supervisorApi.calls).toContain(exactPlanUrl)
    expect(supervisorApi.calls.some(url => url.includes('wrong-graph'))).toBe(false)
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('Original objective')

    const running = renderToStaticMarkup(<AgentSupervisorPanel sessionId={sessionId} timeline={timeline} controlStatus="resuming" />)
    expect(running).not.toContain('aria-current="true"')
  })

  it('restores the exact waiting Root details from the authenticated current Turn and task rows', () => {
    const activeTurn = { id: 'turn-waiting', sessionId: 'session-1', source: 'user', goal: 'Find current roles',
      status: 'waiting_for_dependency', revision: 6, activeStepId: null, finalItemId: null, createdAt: '2026-10-27T11:58:00.000Z', updatedAt: '2026-10-27T11:58:00.000Z', completedAt: null }
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', { data: {
      turns: [activeTurn], projection: { activeTurnId: activeTurn.id, activeTurn: { id: activeTurn.id, status: activeTurn.status, revision: activeTurn.revision } },
    }, loading: false, error: null, refetch: vi.fn() })
    supervisorApi.responses.set('/api/agent/sessions/session-1/tasks?limit=100', { data: { tasks: [
      { id: 'root-waiting', sessionId: 'session-1', turnId: activeTurn.id, rootTaskId: 'root-waiting', parentTaskId: null,
        role: 'orchestrator', taskType: 'root', status: 'waiting', goal: 'Find current roles', hasResult: false, updatedAt: '2026-10-27T11:59:00.000Z' },
      { id: 'child-waiting', sessionId: 'session-1', turnId: activeTurn.id, rootTaskId: 'root-waiting', parentTaskId: 'root-waiting',
        role: 'scout', taskType: 'job_discovery', status: 'waiting', goal: 'Find roles', hasResult: false },
    ] }, loading: false, error: null, refetch: vi.fn() })

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={pendingApprovalTimeline()} />)
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('Find current roles')
    expect(html).toContain('data-agent-task-wait-details="true"')
  })

  it('passes the scoped current Turn projection to question lookup without adding it to the tree', () => {
    const pageTurns = Array.from({ length: 100 }, (_, index) => ({
      id: `turn-${index}`, sessionId: 'session-1', source: 'user', goal: `Goal ${index}`, status: 'completed', revision: 1,
      activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: null,
    }))
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
      data: { turns: pageTurns, projection: { activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'waiting_for_user', revision: 14, goal: 'PROJECTION_PRIVATE_GOAL' } } },
      loading: false, error: null, refetch: () => undefined,
    })
    const question = item({ id: 'question-current', turnId: 'turn-current', type: 'question', status: 'started', content: {
      waitKind: 'question', questionId: 'question-current', stage: 'profile', question: 'Choose an option?',
      options: [{ value: 'yes', label: 'Yes' }], pending: true, answerAvailable: false,
    } })
    const timeline = {
      sessionId: 'session-1', items: [question], lastEventId: null, lifecycleRevision: 0, cognitiveAgenda: null, cognitiveAgendas: [],
      approvalLedger: { sessionId: 'session-1', approvals: [], pending: [], pendingActions: [], currentPending: null, pendingCount: 0 },
      connection: 'connected', restoring: false, error: null,
    } satisfies AgentTimelineSnapshot

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)
    const optionButton = html.match(/<button[^>]*>Yes<\/button>/)?.[0]
    expect(supervisorApi.calls).toContain('/api/agent/sessions/session-1/turns?limit=100')
    expect(optionButton).toBeDefined()
    expect(optionButton).not.toContain('disabled=""')
    expect(html).not.toContain(t('agent.question.turnUnavailable'))
    expect(html).not.toContain('PROJECTION_PRIVATE_GOAL')
  })

  it('keeps current approval controls available beyond the first page of historical Turns', () => {
    const pageTurns = Array.from({ length: 100 }, (_, index) => ({
      id: `turn-${index}`, sessionId: 'session-1', source: 'user', goal: `Goal ${index}`, status: 'completed', revision: 1,
      activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: null,
    }))
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
      data: { turns: pageTurns, projection: { activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'waiting_for_approval', revision: 14, goal: 'PROJECTION_PRIVATE_GOAL' } } },
      loading: false, error: null, refetch: () => undefined,
    })
    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={pendingApprovalTimeline()} />)
    for (const label of [t('agent.approvalLedger.approve'), t('agent.approvalLedger.reject')]) {
      const button = html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0]
      expect(button).toBeDefined()
      expect(button).not.toContain('disabled=""')
    }
    expect(html).not.toContain(t('agent.approvalLedger.turnUnavailable'))
    expect(html).not.toContain('PROJECTION_PRIVATE_GOAL')
  })

  it('discovers an active batch beyond the first page after reload through its literal projection marker', () => {
    const pageTurns = Array.from({ length: 100 }, (_, index) => ({
      id: `turn-${index}`, sessionId: 'session-1', source: 'user', goal: `Goal ${index}`, status: 'completed', revision: 1,
      activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: null,
    }))
    const batchUrl = '/api/agent/sessions/session-1/selected-job-batches/turn-batch-hidden'
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
      data: { turns: pageTurns, projection: { activeTurnId: 'turn-batch-hidden', activeTurn: {
        id: 'turn-batch-hidden', status: 'in_progress', revision: 0, selectedJobBatchPreparation: true,
      } } }, loading: false, error: null, refetch: () => undefined,
    })
    supervisorApi.responses.set(batchUrl, { data: {
      sessionId: 'session-1', turnId: 'turn-batch-hidden',
      source: { sessionId: 'session-1', sourceTurnId: 'source-hidden', rootTaskId: 'source-root', graphItemId: 'source-graph', graphRevision: 2 },
      graph: null, status: 'pending', jobs: [
        { slotId: 'slot-1', jobId: 'job-1', company: 'Reloaded One', role: 'Engineer', status: 'pending', writer: { status: 'pending' }, reviewer: { status: 'pending' } },
        { slotId: 'slot-2', jobId: 'job-2', company: 'Reloaded Two', role: 'Analyst', status: 'pending', writer: { status: 'pending' }, reviewer: { status: 'pending' } },
      ],
    }, loading: false, error: null, refetch: () => undefined })

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={pendingApprovalTimeline()} />)
    expect(html).toContain('Reloaded One · Engineer')
    expect(supervisorApi.calls).toContain(batchUrl)
  })

  it('keeps the active batch TaskGraph read enabled for its exact projected Turn', () => {
    const turnId = 'turn-batch-current'
    const graph = item({ id: 'graph-batch-current', taskId: 'root-batch-current', turnId, type: 'task_graph', revision: 3,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [{ key: 'scout', templateId: 'scout',
        goal: 'Find selected jobs', successCriteria: ['Verify job evidence'], dependsOn: [], depth: 1, taskId: 'scout-batch-current' }] } })
    const timeline = { ...pendingApprovalTimeline(), items: [graph] }
    const turnsUrl = '/api/agent/sessions/session-1/turns?limit=100'
    const projection = { activeTurnId: turnId, activeTurn: { id: turnId, sessionId: 'session-1', status: 'in_progress', revision: 3,
      selectedJobBatchPreparation: true } }
    const graphUrl = buildTaskGraphTaskLookupUrl('session-1', [graph], turnId)!
    supervisorApi.responses.set(turnsUrl, { data: { turns: [], projection }, loading: false, error: null, refetch: vi.fn() })
    supervisorApi.responses.set(graphUrl, { data: { tasks: [], planLedger: { identity: {
      sessionId: 'session-1', graphItemId: graph.id, turnId, rootTaskId: graph.taskId, revision: graph.revision,
    } } }, loading: false, error: null, refetch: vi.fn() })
    const batchUrl = `/api/agent/sessions/session-1/selected-job-batches/${turnId}`
    supervisorApi.responses.set(batchUrl, { data: { sessionId: 'session-1', turnId,
      source: { sessionId: 'session-1', sourceTurnId: 'source-turn', rootTaskId: 'source-root', graphItemId: 'source-graph', graphRevision: 2 },
      graph: null, status: 'pending', jobs: [] }, loading: false, error: null, refetch: vi.fn() })

    renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)

    expect(supervisorApi.calls.filter(url => url === graphUrl)).toHaveLength(2)
    expect(supervisorApi.calls).toContain(batchUrl)
  })

  it('connects the current verified shortlist to the selected-job batch command capability', () => {
    const graph = item({ id: 'graph-current', taskId: 'root-current', turnId: 'turn-current', type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [{ key: 'scout', templateId: 'scout', goal: 'Find roles',
        successCriteria: ['Verify evidence'], dependsOn: [], depth: 1, taskId: 'scout-current' }] } })
    const preparation = item({ id: 'preparation-current', turnId: 'turn-current', type: 'user_message', sequence: '41', content: {
      parts: [{ type: 'text', text: SELECTED_JOB_PREPARATION_MESSAGE_TEXT }],
    } })
    const identity = { sessionId: 'session-1', sourceTurnId: 'turn-current', rootTaskId: 'root-current', graphItemId: 'graph-current', graphRevision: 4 }
    const discoveryShortlist = { identity: { sessionId: 'session-1', turnId: 'turn-current', rootTaskId: 'root-current', graphItemId: 'graph-current', revision: 4 }, result: {
      schemaVersion: 1, status: 'completed', items: [
        { jobId: 'job-one', score: 9, evidenceIds: ['read:job:job-one'] },
        { jobId: 'job-two', score: 8, evidenceIds: ['read:job:job-two'] },
      ], failures: [],
    } }
    const timeline = { ...pendingApprovalTimeline(), items: [graph, preparation] } satisfies AgentTimelineSnapshot
    const turnsUrl = '/api/agent/sessions/session-1/turns?limit=100'
    const tasksUrl = '/api/agent/sessions/session-1/tasks?limit=100'
    const currentTurn = { id: 'turn-current', sessionId: 'session-1', source: 'user', goal: 'Find roles', status: 'completed',
      revision: 4, activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: null }
    const currentTasks = [
      { id: 'root-current', sessionId: 'session-1', turnId: 'turn-current', rootTaskId: 'root-current', role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Find roles', hasResult: true },
      { id: 'scout-current', sessionId: 'session-1', turnId: 'turn-current', rootTaskId: 'root-current', role: 'scout', taskType: 'scout', status: 'completed', goal: 'Find roles', hasResult: true },
    ]
    const graphUrl = buildTaskGraphTaskLookupUrl('session-1', [graph, preparation], 'turn-current')!
    supervisorApi.responses.set(turnsUrl, { data: { turns: [currentTurn] }, loading: false, error: null, refetch: vi.fn() })
    supervisorApi.responses.set(tasksUrl, { data: { tasks: currentTasks }, loading: false, error: null, refetch: vi.fn() })
    const planLedger = { identity: discoveryShortlist.identity, projection: projectCurrentTaskGraph([graph], currentTasks, 'session-1') }
    supervisorApi.responses.set(graphUrl, { data: { tasks: currentTasks, planLedger, discoveryShortlist }, loading: false, error: null, refetch: vi.fn() })

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)
    expect(html).toContain('data-verified-shortlist-controls="true"')
    expect(html).toContain('Prepare selected jobs')
    expect(html).toContain(identity.sourceTurnId)
  })

  it.each(['waiting_for_user', 'in_progress'])('preserves pending approval controls for %s paged and projected Turns', status => {
    const current = { id: 'turn-current', sessionId: 'session-1', source: 'user', goal: 'Current goal', status, revision: 7,
      activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: null }
    for (const data of [
      { turns: [current] },
      { turns: [], projection: { activeTurnId: current.id, activeTurn: { id: current.id, status, revision: 14 } } },
      { turns: [current], projection: { activeTurnId: current.id, activeTurn: { id: current.id, status, revision: 14 } } },
    ]) {
      supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
        data, loading: false, error: null, refetch: () => undefined,
      })
      const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={pendingApprovalTimeline()} />)
      expect(html).not.toContain(t('agent.approvalLedger.turnUnavailable'))
      for (const label of [t('agent.approvalLedger.approve'), t('agent.approvalLedger.reject')]) {
        const button = html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0]
        expect(button).toBeDefined()
        expect(button).not.toContain('disabled=""')
      }
    }
  })

  it.each([
    { activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', sessionId: 'foreign-session', status: 'waiting_for_approval', revision: 14 } },
    { activeTurnId: 'different-turn', activeTurn: { id: 'turn-current', status: 'waiting_for_approval', revision: 14 } },
    { activeTurnId: 'turn-current', activeTurn: { id: 'turn-current', status: 'waiting_for_approval', revision: 'invalid' } },
  ])('keeps approval disabled for a projection outside its identity or revision contract: %j', projection => {
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
      data: { turns: [], projection }, loading: false, error: null, refetch: () => undefined,
    })
    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={pendingApprovalTimeline()} />)
    expect(html).toContain(t('agent.approvalLedger.turnUnavailable'))
    for (const label of [t('agent.approvalLedger.approve'), t('agent.approvalLedger.reject')]) {
      expect(html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0]).toContain('disabled=""')
    }
  })

  it('keeps the current preparation query, draft and review source bound to the same pinned Turn', () => {
    const now = '2026-10-01T12:00:00.000Z'
    const graph = item({ id: 'graph-current', turnId: 'turn-current', taskId: 'root-current', type: 'task_graph', revision: 2,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [{ key: 'writer', templateId: 'writer', goal: 'Prepare a cover letter', successCriteria: ['Save the draft'], dependsOn: [], depth: 1, taskId: 'writer-current' }] } })
    const request = item({ id: 'request-current', turnId: 'turn-current', taskId: null, type: 'user_message', revision: 1,
      content: { parts: [{ type: 'text', text: SELECTED_JOB_PREPARATION_MESSAGE_TEXT }] }, sequence: '42', createdAt: now, updatedAt: now })
    const timeline = {
      sessionId: 'session-1', items: [graph, request], lastEventId: null, lifecycleRevision: 0, cognitiveAgenda: null, cognitiveAgendas: [],
      approvalLedger: { sessionId: 'session-1', approvals: [], pending: [], pendingActions: [], currentPending: null, pendingCount: 0 },
      connection: 'connected', restoring: false, error: null,
    } satisfies AgentTimelineSnapshot
    const currentUrl = buildTaskGraphTaskLookupUrl('session-1', [graph, request], 'turn-current')!
    const artifactRef = { artifactId: 'draft-current', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
    const turnsUrl = '/api/agent/sessions/session-1/turns?limit=100'
    const turn = { id: 'turn-current', sessionId: 'session-1', source: 'user', status: 'completed', selectedJobId: 'job-1',
      reviewedApplicationSource: true, goal: 'Prepare selected Job', revision: 3, activeStepId: null, finalItemId: null,
      createdAt: now, updatedAt: now, completedAt: now }
    const useTurns = (turns: unknown[], projection: unknown = { activeTurnId: null, activeTurn: null }) =>
      supervisorApi.responses.set(turnsUrl, { data: { turns, projection }, loading: false, error: null, refetch: vi.fn() })
    useTurns([turn])
    supervisorApi.responses.set(currentUrl, { data: { planLedger: { identity: {
      sessionId: 'session-1', graphItemId: 'graph-current', turnId: 'turn-current', rootTaskId: 'root-current', revision: 2,
    } }, tasks: [
      { id: 'root-current', sessionId: 'session-1', turnId: 'turn-current', rootTaskId: 'root-current', parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'passed', goal: 'Current root', hasResult: false },
      { id: 'writer-current', sessionId: 'session-1', turnId: 'turn-current', rootTaskId: 'root-current', role: 'writer', taskType: 'cover_letter_draft', status: 'completed', goal: 'Current draft', hasResult: true, artifactRef },
      { id: 'writer-old', sessionId: 'session-1', turnId: 'turn-old', rootTaskId: 'root-old', role: 'writer', taskType: 'cover_letter_draft', status: 'completed', goal: 'Older draft', hasResult: true,
        artifactRef: { ...artifactRef, artifactId: 'draft-old', version: 99 } },
    ] }, loading: false, error: null, refetch: () => undefined })

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)
    expect(supervisorApi.calls).toContain(currentUrl)
    expect(currentUrl).toContain('graphTurnId=turn-current')
    expect(html).toContain('data-selected-job-draft="true"')
    expect(html).toContain('data-draft-version="2"')
    expect(html).not.toContain('data-draft-version="99"')
    expect(html).not.toContain('Plan for selected turn')
    expect(supervisorApi.draftSourceTurnIds.at(-1)).toBe('turn-current')

    useTurns([{ ...turn, reviewedApplicationSource: undefined }])
    const historical = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)
    expect(historical).toContain('data-draft-version="2"')
    expect(supervisorApi.draftSourceTurnIds.at(-1)).toBeNull()

    useTurns([turn], { activeTurnId: 'current-batch', activeTurn: { id: 'current-batch', status: 'in_progress', revision: 2,
      selectedJobBatchPreparation: true } })
    renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={timeline} />)
    expect(supervisorApi.draftSourceTurnIds.at(-1)).toBeNull()

    useTurns([turn])
    renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={{ ...timeline, sessionId: 'other-session' }} />)
    expect(supervisorApi.draftSourceTurnIds.at(-1)).toBeNull()
  })



  it.each(['in_progress', 'completed'])('restores the verified newer Objective plan after reconnect while %s', async status => {
    const { current, old, turns, items, url, oldUrl } = await restoredLocationFixture()
    expect(current.planLedger.identity).toMatchObject({ turnId: objectiveScope.turnId, revision: 6 })
    expect(current.planLedger.verificationSummary.nodes.slice(1).map((node: { status: string }) => node.status)).toEqual(['passed', 'passed'])
    const currentRow = { ...turns[1]!, status }
    const projection = status === 'completed' ? { activeTurnId: null, activeTurn: null }
      : { activeTurnId: currentRow.id, activeTurn: { id: currentRow.id, status, revision: currentRow.revision, canSteerLocation: true } }
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', { data: { turns: [turns[0], currentRow], projection }, loading: false })
    supervisorApi.responses.set(url, { data: current, loading: false })
    supervisorApi.responses.set(oldUrl, { data: old, loading: false })

    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={{ ...pendingApprovalTimeline(), items }} />)
    expect(supervisorApi.calls).toContain(url)
    expect(supervisorApi.calls.filter(call => call === url)).toHaveLength(1)
    expect(supervisorApi.calls).not.toContain(oldUrl)
    expect(html).not.toContain(t('agent.loadingTasks'))
    expect(html).not.toContain(t('agent.supervisorUnavailable'))
    expect(html).toContain('data-agent-task-graph-revision="6"')
    expect(html).toContain('Find the newly confirmed Dublin jobs')
    expect(html).toContain('Verify only the new Dublin Scout roles')
    expect(html).toContain('Candidates match the requested locations')
    expect(html).not.toContain('Draft the earlier cover letter')
    expect(supervisorApi.tenantRead).toHaveBeenLastCalledWith('fixture-owner')
  })

  it('keeps stale graph results and draft references out of the selected current read', async () => {
    const { current, old, turns, items, url } = await restoredLocationFixture()
    const oldDraft = { artifactId: 'private-old-draft', version: 9, contentHash: 'sha256:' + 'a'.repeat(64), sourceDigest: 'sha256:' + 'b'.repeat(64) }
    const stale = { ...old, tasks: [
      ...old.tasks,
      { ...current.tasks[1], role: 'writer', taskType: 'cover_letter_draft', artifactRef: oldDraft },
    ] }
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', { data: { turns }, loading: false })
    supervisorApi.responses.set(url, { data: stale, loading: false })
    const html = renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={{ ...pendingApprovalTimeline(), items }} />)
    expect(supervisorApi.calls).toContain(url)
    expect(html).toContain('data-agent-task-graph-revision="6"')
    expect(html).not.toContain('data-task-graph-verification="passed"')
    expect(html).not.toContain('Draft the earlier cover letter')
    expect(html).not.toContain('data-selected-job-draft')
  })

  it('keeps the replayed owner plan when both Turns share a revision and a previous draft read arrives late', async () => {
    const { current, old, turns, items, url, oldUrl } = await restoredLocationFixture(6)
    expect(old.planLedger.identity).toMatchObject({ turnId: prepScope.turnId, revision: current.planLedger.identity.revision })
    expect(old.tasks).toContainEqual(expect.objectContaining({ turnId: prepScope.turnId, artifactRef: expect.objectContaining({ version: 7 }) }))
    supervisorApi.responses.set('/api/agent/sessions/session-1/turns?limit=100', {
      data: { turns: [...turns, ...turns.map(turn => ({ ...turn }))] }, loading: false,
    })
    supervisorApi.responses.set(url, { data: old, loading: false })
    const render = () => renderToStaticMarkup(<AgentSupervisorPanel sessionId="session-1" timeline={{ ...pendingApprovalTimeline(), items }} />)
    const waiting = render()
    expect(supervisorApi.calls).toContain(url)
    expect(supervisorApi.calls).not.toContain(oldUrl)
    expect(waiting).toContain('Find the newly confirmed Dublin jobs')
    expect(waiting).not.toContain('Earlier cover-letter preparation')
    expect(waiting).not.toContain('data-selected-job-draft')

    supervisorApi.responses.set(url, { data: current, loading: false })
    const verified = render()
    expect(verified).toContain('Verify only the new Dublin Scout roles')
    expect(verified).toContain('Candidates match the requested locations')
    expect(verified).not.toContain('Draft the earlier cover letter')
    expect(verified).not.toContain('data-selected-job-draft')
  })

  it('projects bounded audit metadata and renders only safe references', () => {
    const selected = item({ content: {
      toolName: 'jobs.search', toolCallId: 'call-safe', input: { query: 'private input' }, status: 'completed', output: { evidenceRefs: ['read:job:job-2'], raw: 'RAW_OUTPUT_SHOULD_NOT_RENDER' }, errorCode: null, outputAvailable: true,
      parts: [
        { type: 'citation', evidenceId: 'read:job:job-1', label: 'private citation label' },
        { type: 'artifact_card', artifactId: 'artifact-1', label: 'private artifact label' },
      ],
    } })
    const projection = projectSelectedEvidence(selected)
    expect(projection).toEqual({ itemId: 'item-1', type: 'tool_result', status: 'completed', toolName: 'jobs.search', toolCallId: 'call-safe', resultAvailable: true, referenceIds: ['read:job:job-1', 'artifact-1', 'read:job:job-2'] })
    const html = renderToStaticMarkup(<EvidenceSummary item={selected} t={t} />)
    expect(html).toContain('jobs.search')
    expect(html).toContain('call-safe')
    expect(html).toContain('read:job:job-1')
    expect(html).toContain('read:job:job-2')
    expect(html).toContain('artifact-1')
    expect(html).not.toContain('RAW_OUTPUT_SHOULD_NOT_RENDER')
    expect(html).not.toContain('private citation label')
    expect(html).not.toContain('private artifact label')
    expect(html).not.toContain('session-1')
  })

  it('ignores raw output and nested identity-bearing values', () => {
    const selected = item({ content: {
      toolName: 'jobs.search', toolCallId: 'call-safe',
      output: { rawSecret: 'RAW_OUTPUT_SECRET', token: 'TOKEN_SECRET', apiKey: 'API_KEY_SECRET', userId: 'USER_SECRET', sessionId: 'SESSION_SECRET', leaseId: 'LEASE_SECRET', budget: 'BUDGET_SECRET', credential: 'CREDENTIAL_SECRET' },
    } })
    const projection = projectSelectedEvidence(selected)
    expect(projection).toMatchObject({ toolName: 'jobs.search', toolCallId: 'call-safe', referenceIds: [], resultAvailable: true })
    const html = renderToStaticMarkup(<EvidenceSummary item={selected} t={t} />)
    for (const secret of ['RAW_OUTPUT_SECRET', 'TOKEN_SECRET', 'API_KEY_SECRET', 'USER_SECRET', 'SESSION_SECRET', 'LEASE_SECRET', 'BUDGET_SECRET', 'CREDENTIAL_SECRET']) expect(html).not.toContain(secret)
  })

  it('rejects identity-bearing fields at the projection boundary', () => {
    const selected = item({ content: { toolName: 'jobs.search', toolCallId: 'call-safe', apiKey: 'API_KEY_SECRET', sessionId: 'SESSION_SECRET' } })
    expect(projectSelectedEvidence(selected)).toMatchObject({ toolName: null, toolCallId: null, referenceIds: [] })
  })

  it('fails closed for cyclic, oversized, malformed, and throwing content', () => {
    const cyclic: Record<string, unknown> = { toolName: 'jobs.search', parts: [] }
    ;(cyclic.parts as unknown[]).push(cyclic.parts)
    const oversized = { toolName: 'jobs.search', text: 'OVERSIZED_SECRET'.repeat(400) }
    const malformed = { toolName: 'jobs.search', parts: [{ type: 'future_part', text: 'MALFORMED_SECRET' }] }
    const throwing: Record<string, unknown> = { toolName: 'jobs.search' }
    Object.defineProperty(throwing, 'toolCallId', { enumerable: true, get: () => { throw new Error('getter') } })
    for (const content of [cyclic, oversized, malformed, throwing]) {
      const projection = projectSelectedEvidence(item({ type: 'tool_call', content }))
      expect(projection).toMatchObject({ toolName: null, toolCallId: null, resultAvailable: false, referenceIds: [] })
    }
  })
})
