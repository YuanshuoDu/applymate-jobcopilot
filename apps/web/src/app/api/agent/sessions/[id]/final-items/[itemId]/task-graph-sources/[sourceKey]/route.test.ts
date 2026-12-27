import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { finalTaskGraphArtifactProofInput } from '@jobcopilot/agent-protocol'
import { canonicalJson, hashContent } from '@jobcopilot/shared'
import { parseFinalTaskGraphSourceDetailResponse } from '@/components/agent-workspace/v2/FinalTaskGraphSources'

import { finalTaskGraphSourceArtifactCandidate, verifiedFinalTaskGraphSourceArtifactRef } from '@/lib/agent/session/final-task-graph-source-artifact'
import { canonicalTaskGraphItemId, canonicalTaskGraphSourceKey, projectFinalTaskGraphSourceDetail } from '@/lib/agent/session/final-task-graph-source-detail'
import { TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, type FinalTaskGraphSource } from '@/lib/agent/session/final-task-graph-source-manifest'

const mocks = vi.hoisted(() => {
  const tenant = { userId: null as string | null }
  return {
    tenant,
    requireAuth: vi.fn(), sessionFindFirst: vi.fn(), finalItemFindFirst: vi.fn(), turnFindFirst: vi.fn(), graphFindMany: vi.fn(), taskFindMany: vi.fn(), artifactVersionFindMany: vi.fn(),
    runWithTenantContext: vi.fn(async (userId: string, callback: () => Promise<unknown>) => {
      tenant.userId = userId
      try { return await callback() } finally { tenant.userId = null }
    }),
  }
})

vi.mock('@/lib/api-helpers', () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (value: unknown) => Response.json(value),
}))
vi.mock('@/lib/db', () => ({ db: {
  agentSession: { findFirst: mocks.sessionFindFirst }, agentItem: { findFirst: mocks.finalItemFindFirst, findMany: mocks.graphFindMany },
  agentTurn: { findFirst: mocks.turnFindFirst }, subAgentTask: { findMany: mocks.taskFindMany },
  agentArtifactVersion: { findMany: mocks.artifactVersionFindMany },
} }))
vi.mock('@/lib/db/tenant-store', () => ({ runWithTenantContext: mocks.runWithTenantContext }))

const sessionId = 'session_1', itemId = 'final_1', turnId = 'turn_1', rootTaskId = 'root_1'
const sourceKey = canonicalTaskGraphSourceKey(itemId, 4, 0)
const params = { params: Promise.resolve({ id: sessionId, itemId, sourceKey }) }

function request(key = sourceKey) { return new Request(`http://localhost/api/agent/sessions/${sessionId}/final-items/${itemId}/task-graph-sources/${key}`) }


function locationSourceFixture() {
  const verificationSchema = 'agent-harness.v2.task-graph-verification.v2'
  const scout = {
    key: 'scout', templateId: 'scout', goal: 'Find roles', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1,
    taskId: 'child_scout', verificationDisposition: 'typed', verification: { schemaVersion: verificationSchema, role: 'scout',
      criteria: [{ id: 'candidate-location', check: { kind: 'candidate_location_in', locations: ['dublin'] } }] },
  }
  const analyst = {
    key: 'analyst', templateId: 'analyst', goal: 'Assess fit', successCriteria: ['Return a finding'], dependsOn: ['scout'], depth: 2,
    taskId: 'child_analyst', verificationDisposition: 'typed', verification: { schemaVersion: verificationSchema, role: 'analyst',
      criteria: [
        { id: 'finding-count', check: { kind: 'finding_count_gte', minimum: 1 } },
        { id: 'scout-source', check: { kind: 'findings_from_scout_dependency', dependencyNodeKey: 'scout' } },
      ] },
  }
  // Exact ordinary Worker wire shape. Manifest positions are tied to the persisted graph revision.
  const nodes = [scout, analyst] as const
  const sources = nodes.map((node, nodeIndex) => ({
    sourceKey: canonicalTaskGraphSourceKey(itemId, 4, nodeIndex), nodeIndex, role: node.templateId,
    taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed',
  }))
  const graph = { id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph',
    revision: 4, content: { schemaVersion: 'agent-harness.v2.task-graph', nodes, rootSuccessCriteria: ['Research roles'] } }
  const finalItem = { id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer',
    content: { taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v1', graphRevision: 4, sources } } }

  const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
  const evidence = [{ id: 'private-evidence', kind: 'job', ref: 'private-job', source: 'greenhouse' }]
  function terminalResult(role: 'scout' | 'analyst', criterionIds: readonly string[]) {
    const structuredResult = { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Private result',
      ...(role === 'scout'
        ? { candidates: [{ jobId: 'private-job', source: 'greenhouse', url: 'https://jobs.example.invalid/role', evidenceIds: ['private-evidence'] }] }
        : { findings: [{ jobId: 'private-job', score: 8, evidenceIds: ['private-evidence'] }] }), evidence }
    return { status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: 'private-child-final', finalText: 'Private result',
      structuredResult, taskGraphVerificationReport: {
        verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', status: 'passed', reasonCode: 'criteria_met',
        criteria: criterionIds.map(criterionId => ({ criterionId, status: 'passed', reasonCode: 'criteria_met' })),
        evidenceDigest: digest(evidence), resultDigest: digest(structuredResult),
      } }
  }
  const scoutResult = terminalResult('scout', ['candidate-location'])
  const analystResult = terminalResult('analyst', ['finding-count', 'scout-source'])
  const scoutReport = scoutResult.taskGraphVerificationReport
  const dependencyBinding = { nodeKey: scout.key, taskId: scout.taskId, attemptCount: 1, nodeDigest: digest(scout),
    resultDigest: scoutReport.resultDigest, evidenceDigest: scoutReport.evidenceDigest, reportDigest: digest(scoutReport) }
  const taskScope = { sessionId, turnId, rootTaskId, status: 'completed', attemptCount: 1, failureReason: null, updatedAt: new Date(0) }
  const taskRows = [
    { ...taskScope, id: rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', goal: 'Research roles', result: null },
    { ...taskScope, id: scout.taskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'job_discovery', goal: scout.goal, result: scoutResult },
    { ...taskScope, id: analyst.taskId, parentTaskId: rootTaskId, role: 'analyst', taskType: 'job_analysis', goal: analyst.goal,
      result: { ...analystResult, taskGraphVerificationReport: { ...analystResult.taskGraphVerificationReport,
        dependencyBindings: [dependencyBinding] } } },
  ] as const
  return { finalItem, graph, taskRows, sources, terminalResult }
}

function useLocationSources(fixture: ReturnType<typeof locationSourceFixture>) {
  mocks.finalItemFindFirst.mockResolvedValue(fixture.finalItem)
  mocks.graphFindMany.mockResolvedValue([fixture.graph])
  mocks.taskFindMany.mockResolvedValue(fixture.taskRows)
}

function objectiveFixture() {
  const sourceNodes = [
    { key: 'wave-scout', templateId: 'scout', goal: 'Find roles', successCriteria: ['Return evidence'], dependsOn: [], depth: 1,
      taskId: 'wave-scout-task', verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
        criteria: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } }] }, verificationDisposition: 'typed' },
    { key: 'wave-analyst', templateId: 'analyst', goal: 'Assess roles', successCriteria: ['Return evidence'], dependsOn: ['wave-scout'], depth: 2,
      taskId: 'wave-analyst-task', verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'analyst',
        criteria: [{ id: 'finding-count', check: { kind: 'finding_count_gte', minimum: 1 } }] }, verificationDisposition: 'typed' },
  ]
  const slots = Array.from({ length: 8 }, (_, index) => ({ slotId: `tailor-${index + 1}`,
    sourceAnalystNodeKey: 'wave-analyst', writerNodeKey: `wave-writer-${index + 1}`, reviewerNodeKey: `wave-reviewer-${index + 1}` }))
  const suffix = slots.flatMap(slot => [
    { key: slot.writerNodeKey, templateId: 'cover_letter_writer', goal: 'Draft material', successCriteria: ['Use evidence'],
      dependsOn: [slot.sourceAnalystNodeKey], depth: 3, taskId: `task-${slot.writerNodeKey}`, verificationDisposition: 'specialized' },
    { key: slot.reviewerNodeKey, templateId: 'cover_letter_reviewer', goal: 'Review material', successCriteria: ['Check material'],
      dependsOn: [slot.writerNodeKey], depth: 4, taskId: `task-${slot.reviewerNodeKey}`, verificationDisposition: 'specialized' },
  ])
  const graph = { schemaVersion: 'agent-harness.v2.task-graph', rootSuccessCriteria: ['Complete the Objective'],
    nodes: [...sourceNodes, ...suffix], objectiveTailor: {
      schemaVersion: 'agent-harness.v2.objective-tailor-graph.v1', sourceNodeCount: sourceNodes.length, slots,
    } }
  const sources = sourceNodes.map((node, nodeIndex) => ({ sourceKey: canonicalTaskGraphSourceKey(itemId, 4, nodeIndex), nodeIndex,
    role: node.templateId, taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' }))
  const finalContent = { text: 'Verified source answer', final: { schemaVersion: 'agent-harness.v2.final', response: 'Verified source answer' },
    taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v1', graphRevision: 4, sources },
    objectiveTailorFinalOutcomes: { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1',
      slots: slots.map((_, index) => ({ ordinal: index + 1, status: 'ready' })) } }
  const jobId = 'source-job-1'
  const childResult = (role: 'scout' | 'analyst') => {
    const evidenceId = `${role}-job-evidence`
    const structuredResult = role === 'scout'
      ? { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Found roles',
        candidates: [{ jobId, source: 'greenhouse', url: 'https://jobs.example/1', evidenceIds: [evidenceId] }],
        evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }] }
      : { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Assessed roles',
        findings: [{ jobId, score: 8, evidenceIds: [evidenceId] }], evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }] }
    return { status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: `private-${role}-final`, finalText: 'Private model text', structuredResult }
  }
  const updatedAt = new Date('2026-10-01T00:00:00Z')
  const tasks = [
    { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
      status: 'completed', goal: 'Research roles', result: null, updatedAt },
    { id: 'wave-scout-task', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'job_discovery',
      status: 'completed', goal: 'Find roles', result: childResult('scout'), updatedAt },
    { id: 'wave-analyst-task', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'analyst', taskType: 'job_analysis',
      status: 'completed', goal: 'Assess roles', result: childResult('analyst'), updatedAt },
  ]
  return { graph, finalContent, tasks, analystKey: canonicalTaskGraphSourceKey(itemId, 4, 1) }

}
function pinnedLocationSourceFixture() {
  const base = locationSourceFixture()
  const [scout, analyst] = base.graph.content.nodes
  const [rootTask, scoutTask, analystTask] = base.taskRows
  const previousVerificationSchema = 'agent-harness.v2.task-graph-verification.v1'
  const oldScout = { ...scout, key: 'old-scout', taskId: 'old_scout_task', goal: 'Find roles for the earlier request',
    verification: { schemaVersion: previousVerificationSchema, role: 'scout',
      criteria: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } }] } }
  const oldAnalyst = { ...analyst, key: 'old-analyst', taskId: 'old_analyst_task', goal: 'Assess earlier roles', dependsOn: [oldScout.key],
    verification: { schemaVersion: previousVerificationSchema, role: 'analyst',
      criteria: [{ id: 'finding-count', check: { kind: 'finding_count_gte', minimum: 1 } }] } }
  const writer = { key: 'draft', templateId: 'cover_letter_writer', goal: 'Draft a cover letter', successCriteria: ['Write a draft'],
    dependsOn: [analyst.key], depth: 3, taskId: 'writer_task', verificationDisposition: 'specialized' }
  const reviewer = { key: 'review', templateId: 'cover_letter_reviewer', goal: 'Review the cover letter', successCriteria: ['Review the draft'],
    dependsOn: [writer.key], depth: 4, taskId: 'reviewer_task', verificationDisposition: 'specialized' }
  const rootSuccessCriteria = ['Private pinned Root goal', 'Private additional criterion']
  const graph = { ...base.graph, content: { ...base.graph.content, nodes: [oldScout, oldAnalyst, scout, analyst, writer, reviewer], rootSuccessCriteria } }
  const jobId = 'job_1'
  const artifactRef = { artifactId: 'artifact_1', version: 3, contentHash: 'sha256:' + 'a'.repeat(64), sourceDigest: 'sha256:' + 'b'.repeat(64) }
  const sources = (['scout', 'analyst', 'writer', 'reviewer'] as const).map((role, index): FinalTaskGraphSource => {
    const nodeIndex = index + 2
    const sourceKey = canonicalTaskGraphSourceKey(itemId, graph.revision, nodeIndex)
    const preimage = role === 'writer' || role === 'reviewer' ? finalTaskGraphArtifactProofInput(sourceKey, artifactRef) : null
    return { role, nodeIndex, sourceKey, taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed',
      ...(preimage ? { artifactVersionProof: 'avp_' + createHash('sha256').update(preimage, 'utf8').digest('hex') } : {}) }
  })
  const finalItem = { ...base.finalItem, content: { taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
    graphRevision: graph.revision, historicalNodeIndices: [0, 1], retiredNodeIndices: [], sources } } }
  const materialTask = (node: typeof writer | typeof reviewer, role: 'writer' | 'reviewer') => ({
    ...rootTask, id: node.taskId, parentTaskId: rootTaskId, role, goal: node.goal,
    taskType: role === 'writer' ? 'cover_letter_draft' : 'cover_letter_review',
    context: { selectedJobPreparation: { jobId } },
    result: { status: 'completed', structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', artifactRef,
      ...(role === 'reviewer' ? { reviewStatus: 'passed', reviewHash: 'sha256:' + 'c'.repeat(64) } : {}) } },
  })
  const taskRows = [rootTask,
    { ...scoutTask, id: oldScout.taskId, goal: oldScout.goal, result: base.terminalResult('scout', ['candidate-count']) },
    { ...analystTask, id: oldAnalyst.taskId, goal: oldAnalyst.goal, result: base.terminalResult('analyst', ['finding-count']) },
    scoutTask, analystTask, materialTask(writer, 'writer'), materialTask(reviewer, 'reviewer'),
  ]
  const owner = { userId: 'user_1', sessionId }
  const detailInput = { ...owner, finalItemId: itemId, session: { ...owner, id: sessionId },
    turn: { ...owner, id: turnId, status: 'completed', rootTaskId }, finalItem, graphRows: [graph], taskRows }
  const versionRow = { ...artifactRef, ...owner, jobId, taskId: writer.taskId, artifactType: 'cover_letter' }
  return { graph, finalItem, taskRows, scoutSource: sources[0]!, analystSource: sources[1]!, reviewerSource: sources[3]!, owner, detailInput, artifactRef, versionRow }
}

describe('final TaskGraph source detail API', () => {
  beforeEach(() => {
    vi.resetModules()
    for (const mock of [mocks.requireAuth, mocks.sessionFindFirst, mocks.finalItemFindFirst, mocks.turnFindFirst, mocks.graphFindMany, mocks.taskFindMany, mocks.artifactVersionFindMany]) mock.mockReset()
    mocks.runWithTenantContext.mockClear(); mocks.tenant.userId = null
    mocks.requireAuth.mockResolvedValue({ userId: 'user_1' })
    mocks.sessionFindFirst.mockResolvedValue({ id: sessionId, userId: 'user_1' })
    mocks.finalItemFindFirst.mockResolvedValue({
      id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer',
      content: { taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v1', graphRevision: 4, sources: [
        { sourceKey, nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
      ] } },
    })
    mocks.turnFindFirst.mockResolvedValue({ id: turnId, sessionId, userId: 'user_1', status: 'completed', rootTaskId })
    mocks.graphFindMany.mockResolvedValue([{
      id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'scout', templateId: 'scout', goal: 'Find roles', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'child_1' },
      ] },
    }])
    const updatedAt = new Date('2026-10-01T00:00:00Z')
    mocks.taskFindMany.mockResolvedValue([
      { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Research roles', result: null, attemptCount: 1, updatedAt },
      { id: 'child_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'scout', status: 'completed',
        goal: 'Find roles for alex@example.test', result: { status: 'completed', structuredResult: { role: 'scout', status: 'completed', secret: 'PRIVATE_RAW_RESULT' }, finalText: 'PRIVATE_FINAL_TEXT' }, attemptCount: 1, updatedAt },
    ])
  })

  it('returns only a bounded same-owner detail and keeps all database reads in tenant context', async () => {
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(body.task).toMatchObject({ role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' })
    expect(body.task.goal).toContain('[redacted]')
    expect(body.task.verification).toEqual({ status: 'unavailable' })
    expect(mocks.artifactVersionFindMany).not.toHaveBeenCalled()
    expect(mocks.runWithTenantContext).toHaveBeenCalledWith('user_1', expect.any(Function))
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: sessionId, userId: 'user_1' }, select: { id: true, userId: true } })
    expect(mocks.finalItemFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: itemId, sessionId, type: 'agent_message', status: 'completed', phase: 'final_answer' },
    }))
    expect(mocks.turnFindFirst).toHaveBeenCalledWith({ where: { id: turnId, sessionId, userId: 'user_1' }, select: { id: true, sessionId: true, userId: true, status: true, rootTaskId: true } })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, turnId, rootTaskId, id: { in: [rootTaskId, 'child_1'] } }, take: 3,
    }))
    expect(mocks.graphFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId,
        type: 'task_graph', revision: 4 },
    }))
    const serialized = JSON.stringify(body)
    for (const privateValue of ['user_1', sessionId, turnId, rootTaskId, 'child_1', canonicalTaskGraphItemId(rootTaskId), 'PRIVATE_RAW_RESULT', 'PRIVATE_FINAL_TEXT', 'alex@example.test']) {
      expect(serialized).not.toContain(privateValue)
    }
  })

  it('opens the current verified Scout on a pinned graph and keeps historical and foreign requests closed', async () => {
    const currentKey = canonicalTaskGraphSourceKey(itemId, 4, 1)
    const currentParams = { params: Promise.resolve({ id: sessionId, itemId, sourceKey: currentKey }) }
    const node = { templateId: 'scout', successCriteria: ['Collect verified evidence'], dependsOn: [], depth: 1, verificationDisposition: 'typed',
      verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
        criteria: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } }] } }
    const nodes = [{ ...node, key: 'old', taskId: 'old_scout', goal: 'PRIVATE_OLD_SCOPE' },
      { ...node, key: 'current', taskId: 'current_scout', goal: 'Find current roles' }]
    const pinnedGraph = { id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes, rootSuccessCriteria: ['Research roles', 'PRIVATE_PINNED_CRITERION'] } }
    mocks.graphFindMany.mockResolvedValue([pinnedGraph])
    mocks.finalItemFindFirst.mockResolvedValue({
      id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer',
      content: { taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v2', graphRevision: 4, historicalNodeIndices: [0],
        sources: [{ sourceKey: currentKey, nodeIndex: 1, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' }] } },
    })
    const updatedAt = new Date('2026-10-01T00:00:00Z')
    const jobId = 'private-job-id', evidenceId = 'private-evidence-id'
    const result = {
      status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: null, finalText: 'Private text',
      structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role: 'scout', status: 'completed', summary: 'Private summary',
        evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }],
        candidates: [{ jobId, source: 'greenhouse', url: null, evidenceIds: [evidenceId] }] },
      taskGraphVerificationReport: { verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', status: 'passed', reasonCode: 'criteria_met',
        criteria: [{ criterionId: 'candidate-count', status: 'passed', reasonCode: 'criteria_met' }],
        evidenceDigest: 'a'.repeat(64), resultDigest: 'b'.repeat(64) },
    }
    mocks.taskFindMany.mockResolvedValue([
      { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed',
        goal: 'Research roles', result: null, updatedAt },
      ...nodes.map(({ taskId, goal }) => ({ id: taskId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout',
        taskType: 'job_discovery', status: 'completed', attemptCount: 1, failureReason: null, goal, result, updatedAt })),
    ])
    const { GET } = await import('./route')
    const response = await GET(request(currentKey) as never, currentParams)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await response.json()
    expect(body.task).toMatchObject({ goal: 'Find current roles', role: 'scout',
      verification: { status: 'passed', checks: [{ kind: 'candidate_count_gte', minimum: 1, status: 'passed' }] } })
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_|old_scout|current_scout|private-job-id|private-evidence-id/)
    expect(mocks.taskFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { sessionId, turnId, rootTaskId, id: { in: [rootTaskId, 'old_scout', 'current_scout'] } },
    }))

    mocks.graphFindMany.mockResolvedValueOnce([{ ...pinnedGraph, content: { ...pinnedGraph.content, rootSuccessCriteria: ['Goal', 'Goal'] } }])
    const malformed = await GET(request(currentKey) as never, currentParams)
    const historical = await GET(request() as never, params)
    mocks.requireAuth.mockResolvedValueOnce({ userId: 'foreign-user' })
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    const foreign = await GET(request(currentKey) as never, currentParams)
    expect(mocks.sessionFindFirst).toHaveBeenLastCalledWith({
      where: { id: sessionId, userId: 'foreign-user' }, select: { id: true, userId: true },
    })
    expect(mocks.finalItemFindFirst).toHaveBeenCalledTimes(3)
    expect(mocks.graphFindMany).toHaveBeenCalledTimes(2)
    expect(mocks.taskFindMany).toHaveBeenCalledTimes(1)
    for (const rejected of [malformed, historical, foreign]) {
      expect(rejected.status).toBe(404)
      expect(await rejected.json()).toMatchObject({ error: { code: 'task_graph_source_unavailable' } })
    }
  })

  it('opens the completed paired v2 source through the owner GET and the real detail decoder', async () => {
    const fixture = locationSourceFixture()
    useLocationSources(fixture)
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await response.json()
    expect(body.task).toEqual({ goal: 'Find roles', role: 'scout', taskStatus: 'completed', resultState: 'valid',
      roleResultStatus: 'completed', verificationSummaryVersion: 2, verification: {
        status: 'passed', totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0,
        checks: [{ kind: 'candidate_location_in', status: 'passed' }],
      } })
    expect(parseFinalTaskGraphSourceDetailResponse(body)).toEqual(body.task)
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, turnId, rootTaskId, id: { in: [rootTaskId, 'child_scout', 'child_analyst'] } }, take: 4,
    }))
    expect(JSON.stringify(body)).not.toMatch(/dublin|locations|criterionId|taskId|[Dd]igest|private-|child_scout/)

    const analystSourceKey = fixture.sources[1]!.sourceKey
    const analystResponse = await GET(request(analystSourceKey) as never,
      { params: Promise.resolve({ id: sessionId, itemId, sourceKey: analystSourceKey }) })
    expect(analystResponse.status).toBe(200)
    const analystBody = await analystResponse.json()
    expect(analystBody.task).not.toHaveProperty('verificationSummaryVersion')
    expect(parseFinalTaskGraphSourceDetailResponse(analystBody)).toMatchObject({ role: 'analyst', verification: {
      status: 'passed', checks: [{ kind: 'finding_count_gte', minimum: 1, status: 'passed' },
        { kind: 'findings_from_scout_dependency', status: 'passed' }],
    } })
  })

  it.each(['pinned', 'unpinned'] as const)('reads the %s graph with retained history in the GET, detail and artifact fallback', async shape => {
    const fixture = pinnedLocationSourceFixture()
    const { rootSuccessCriteria, ...plainContent } = fixture.graph.content
    const graph = shape === 'pinned' ? fixture.graph : { ...fixture.graph, content: plainContent }
    const graphBytes = JSON.stringify(graph.content)
    const graphDigest = hashContent(graph.content)
    mocks.finalItemFindFirst.mockResolvedValue(fixture.finalItem)
    mocks.graphFindMany.mockResolvedValue([graph])
    mocks.taskFindMany.mockResolvedValue(fixture.taskRows)
    mocks.artifactVersionFindMany.mockResolvedValue([fixture.versionRow])
    const { GET } = await import('./route')
    const fetchSource = (sourceKey: string) => GET(request(sourceKey) as never,
      { params: Promise.resolve({ id: sessionId, itemId, sourceKey }) })

    const scout = await fetchSource(fixture.scoutSource.sourceKey)
    expect(scout.status).toBe(200)
    expect(scout.headers.get('Cache-Control')).toBe('private, no-store')
    const scoutBody = await scout.json()
    const scoutDetail = projectFinalTaskGraphSourceDetail({ ...fixture.detailInput, graphRows: [graph], sourceKey: fixture.scoutSource.sourceKey })
    expect(scoutDetail).toEqual({ goal: 'Find roles', role: 'scout', taskStatus: 'completed', resultState: 'valid',
      roleResultStatus: 'completed', verificationSummaryVersion: 2, verification: {
        status: 'passed', totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0,
        checks: [{ kind: 'candidate_location_in', status: 'passed' }],
      } })
    expect(parseFinalTaskGraphSourceDetailResponse(scoutBody)).toEqual(scoutDetail)
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, turnId, rootTaskId, id: { in: [rootTaskId, ...graph.content.nodes.map(node => node.taskId)] } }, take: 8,
    }))
    expect(mocks.artifactVersionFindMany).not.toHaveBeenCalled()

    const analyst = await fetchSource(fixture.analystSource.sourceKey)
    expect(analyst.status).toBe(200)
    expect(parseFinalTaskGraphSourceDetailResponse(await analyst.json())).toMatchObject({
      role: 'analyst', taskStatus: 'completed', resultState: 'valid',
    })

    const reviewer = await fetchSource(fixture.reviewerSource.sourceKey)
    expect(reviewer.status).toBe(200)
    expect(reviewer.headers.get('Cache-Control')).toBe('private, no-store')
    const reviewerBody = await reviewer.json()
    expect(parseFinalTaskGraphSourceDetailResponse(reviewerBody)).toEqual({ goal: 'Review the cover letter', role: 'reviewer',
      taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed', verification: { status: 'unavailable' }, artifactRef: fixture.artifactRef })
    expect(mocks.artifactVersionFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: fixture.versionRow, take: 2 }))

    const candidate = finalTaskGraphSourceArtifactCandidate({ source: fixture.reviewerSource, sourceKey: fixture.reviewerSource.sourceKey,
      graphRevision: graph.revision, graph, sessionId, turnId, rootTaskId, taskRows: fixture.taskRows })
    expect(candidate).toEqual({ artifactRef: fixture.artifactRef, jobId: fixture.versionRow.jobId, artifactTaskId: fixture.versionRow.taskId })
    expect(verifiedFinalTaskGraphSourceArtifactRef(candidate!, [fixture.versionRow], fixture.owner)).toEqual(fixture.artifactRef)
    const serialized = JSON.stringify([scoutBody, reviewerBody])
    for (const privateValue of ['rootSuccessCriteria', ...rootSuccessCriteria, ...graph.content.nodes.map(node => node.taskId),
      'dublin', 'candidate-location', 'artifactVersionProof', 'private-job', 'private-evidence', rootTaskId]) {
      expect(serialized).not.toContain(privateValue)
    }
    expect(JSON.stringify(graph.content)).toBe(graphBytes)
    expect(hashContent(graph.content)).toBe(graphDigest)
  })

  it.each(['foreign owner', 'stale revision', 'ambiguous graph', 'invalid pin', 'unpublished artifact', 'tampered commitment'] as const)(
    'rejects the pinned source with %s', async issue => {
      const fixture = pinnedLocationSourceFixture()
      const sourceKey = fixture.reviewerSource.sourceKey
      mocks.finalItemFindFirst.mockResolvedValue(fixture.finalItem)
      mocks.graphFindMany.mockResolvedValue([fixture.graph])
      mocks.taskFindMany.mockResolvedValue(fixture.taskRows)
      mocks.artifactVersionFindMany.mockResolvedValue([fixture.versionRow])
      if (issue === 'foreign owner') mocks.sessionFindFirst.mockResolvedValueOnce(null)
      if (issue === 'stale revision') mocks.graphFindMany.mockResolvedValueOnce([{ ...fixture.graph, revision: 3 }])
      if (issue === 'ambiguous graph') mocks.graphFindMany.mockResolvedValueOnce([fixture.graph, fixture.graph])
      if (issue === 'invalid pin') {
        const invalidGraph = { ...fixture.graph, content: { ...fixture.graph.content, rootSuccessCriteria: [' Untrimmed criterion'] } }
        mocks.graphFindMany.mockResolvedValueOnce([invalidGraph])
        expect(projectFinalTaskGraphSourceDetail({ ...fixture.detailInput, graphRows: [invalidGraph], sourceKey })).toBeNull()
        expect(finalTaskGraphSourceArtifactCandidate({ source: fixture.reviewerSource, sourceKey, graphRevision: invalidGraph.revision,
          graph: invalidGraph, sessionId, turnId, rootTaskId, taskRows: fixture.taskRows })).toBeNull()
      }
      if (issue === 'unpublished artifact') mocks.artifactVersionFindMany.mockResolvedValueOnce([])
      if (issue === 'tampered commitment') {
        const manifest = fixture.finalItem.content.taskGraphSources
        const sources = manifest.sources.map(source => source.sourceKey === sourceKey
          ? { ...source, artifactVersionProof: 'avp_' + 'f'.repeat(64) } : source)
        mocks.finalItemFindFirst.mockResolvedValueOnce({ ...fixture.finalItem, content: { taskGraphSources: { ...manifest, sources } } })
      }
      const { GET } = await import('./route')
      const response = await GET(request(sourceKey) as never, { params: Promise.resolve({ id: sessionId, itemId, sourceKey }) })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: { code: 'task_graph_source_unavailable' } })
      if (issue === 'foreign owner' || issue === 'ambiguous graph' || issue === 'invalid pin') expect(mocks.taskFindMany).not.toHaveBeenCalled()
      if (issue === 'unpublished artifact') expect(mocks.artifactVersionFindMany).toHaveBeenCalledOnce()
      else expect(mocks.artifactVersionFindMany).not.toHaveBeenCalled()
      if (issue === 'tampered commitment') expect(mocks.taskFindMany).toHaveBeenCalledOnce()
    },
  )

  it('passes the allowed location failure reason from the current report to the detail decoder', async () => {
    const fixture = locationSourceFixture()
    useLocationSources(fixture)
    const [root, scout, analyst] = fixture.taskRows
    const [selected, other] = fixture.sources
    const { taskGraphSources } = fixture.finalItem.content
    mocks.finalItemFindFirst.mockResolvedValueOnce({ ...fixture.finalItem, content: {
      taskGraphSources: { ...taskGraphSources, sources: [{ ...selected, taskStatus: 'failed' }, other] },
    } })
    mocks.taskFindMany.mockResolvedValueOnce([root, { ...scout, status: 'failed', failureReason: 'task_graph_verification_failed',
      result: { ...scout.result, status: 'failed', taskGraphVerificationReport: { ...scout.result.taskGraphVerificationReport,
        status: 'failed', reasonCode: 'criterion_not_met',
        criteria: [{ criterionId: 'candidate-location', status: 'failed', reasonCode: 'criterion_not_met' }],
      } },
    }, analyst])
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(parseFinalTaskGraphSourceDetailResponse(body)).toMatchObject({ verificationSummaryVersion: 2, verification: {
      status: 'failed', checks: [{ kind: 'candidate_location_in', status: 'failed', displayReason: 'criterion_unmet' }],
    } })
    expect(JSON.stringify(body)).not.toMatch(/criterion_not_met|candidate-location|dublin/)
  })

  it('keeps location verification unavailable when the exact selected report no longer matches', async () => {
    const fixture = locationSourceFixture()
    useLocationSources(fixture)
    const [root, scout, analyst] = fixture.taskRows
    mocks.taskFindMany.mockResolvedValueOnce([root, { ...scout, result: { ...scout.result,
      taskGraphVerificationReport: { ...scout.result.taskGraphVerificationReport,
        criteria: [{ criterionId: 'superseded-criterion', status: 'passed', reasonCode: 'criteria_met' }] },
    } }, analyst])
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.task.verification).toEqual({ status: 'unavailable' })
    expect(body.task).not.toHaveProperty('verificationSummaryVersion')
    expect(parseFinalTaskGraphSourceDetailResponse(body)).toEqual(body.task)
  })

  it.each(['foreign owner', 'stale revision', 'wrong role', 'noncanonical location'] as const)(
    'fails closed for a v2 source with %s', async issue => {
      const fixture = locationSourceFixture()
      useLocationSources(fixture)
      const scout = fixture.graph.content.nodes[0]
      if (issue === 'foreign owner') mocks.sessionFindFirst.mockResolvedValueOnce(null)
      if (issue === 'stale revision') mocks.graphFindMany.mockResolvedValueOnce([{ ...fixture.graph, revision: 3 }])
      if (issue === 'wrong role') scout.verification.role = 'analyst'
      if (issue === 'noncanonical location') scout.verification.criteria[0]!.check = { kind: 'candidate_location_in', locations: ['Dublin'] }
      const { GET } = await import('./route')
      const response = await GET(request() as never, params)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: { code: 'task_graph_source_unavailable' } })
      if (issue !== 'stale revision') expect(mocks.taskFindMany).not.toHaveBeenCalled()
    },
  )

  it('returns an immutable Viewer reference only for the exact V3 Writer proof and owner-scoped version row', async () => {
    const artifactRef = { artifactId: 'artifact_1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
    const preimage = finalTaskGraphArtifactProofInput(sourceKey, artifactRef)
    const artifactVersionProof = `avp_${createHash('sha256').update(preimage).digest('hex')}`
    mocks.finalItemFindFirst.mockResolvedValueOnce({
      id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer',
      content: { taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v4', graphRevision: 4, historicalNodeIndices: [], retiredNodeIndices: [], sources: [
        { sourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed', artifactVersionProof },
      ] } },
    })
    mocks.graphFindMany.mockResolvedValueOnce([{
      id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'writer', templateId: 'cover_letter_writer', goal: 'Write a selected-job draft', successCriteria: ['Write'], dependsOn: [], depth: 1, taskId: 'writer_1' },
      ] },
    }])
    const writer = { id: 'writer_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'writer', taskType: 'cover_letter_draft',
      status: 'completed', goal: 'Write a selected-job draft', context: { selectedJobPreparation: { jobId: 'job_1' } },
      result: { status: 'completed', structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role: 'writer', status: 'completed', artifactRef } } }
    mocks.taskFindMany.mockResolvedValueOnce([
      { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Research roles', result: null },
      writer,
    ])
    const version = { ...artifactRef, userId: 'user_1', sessionId, jobId: 'job_1', taskId: 'writer_1', artifactType: 'cover_letter' }
    mocks.artifactVersionFindMany.mockResolvedValueOnce([version])

    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.task.artifactRef).toEqual(artifactRef)
    expect(body.task).not.toHaveProperty('artifactVersionProof')
    expect(mocks.artifactVersionFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...artifactRef, userId: 'user_1', sessionId, jobId: 'job_1', artifactType: 'cover_letter', taskId: 'writer_1' },
      take: 2,
    }))
  })

  it('returns generic unavailable for missing, duplicate, foreign, or wrong-job immutable version rows', async () => {
    const artifactRef = { artifactId: 'artifact_1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
    const preimage = finalTaskGraphArtifactProofInput(sourceKey, artifactRef)
    const artifactVersionProof = `avp_${createHash('sha256').update(preimage).digest('hex')}`
    const { GET } = await import('./route')
    for (const rows of [[], [{ ...artifactRef, userId: 'other', sessionId, jobId: 'job_1', taskId: 'writer_1', artifactType: 'cover_letter' }],
      [{ ...artifactRef, userId: 'user_1', sessionId, jobId: 'job_other', taskId: 'writer_1', artifactType: 'cover_letter' }],
      ...Array.from({ length: 1 }, () => [
        { ...artifactRef, userId: 'user_1', sessionId, jobId: 'job_1', taskId: 'writer_1', artifactType: 'cover_letter' },
        { ...artifactRef, userId: 'user_1', sessionId, jobId: 'job_1', taskId: 'writer_1', artifactType: 'cover_letter' },
      ])]) {
      mocks.finalItemFindFirst.mockResolvedValueOnce({
        id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer',
        content: { taskGraphSources: { schemaVersion: 'agent-harness.v2.task-graph-sources.v4', graphRevision: 4, historicalNodeIndices: [], retiredNodeIndices: [], sources: [
          { sourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed', artifactVersionProof },
        ] } },
      })
      mocks.graphFindMany.mockResolvedValueOnce([{
        id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4,
        content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
          { key: 'writer', templateId: 'cover_letter_writer', goal: 'Write', successCriteria: ['Write'], dependsOn: [], depth: 1, taskId: 'writer_1' },
        ] },
      }])
      mocks.taskFindMany.mockResolvedValueOnce([
        { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Research roles', result: null },
        { id: 'writer_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'writer', taskType: 'cover_letter_draft', status: 'completed',
          context: { selectedJobPreparation: { jobId: 'job_1' } }, result: { status: 'completed', structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role: 'writer', status: 'completed', artifactRef } } },
      ])
      mocks.artifactVersionFindMany.mockResolvedValueOnce(rows)
      const response = await GET(request() as never, params)
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('task_graph_source_unavailable')
    }
  })

  it('returns one generic unavailable response for wrong owner, stale graph, or noncanonical source', async () => {
    const { GET } = await import('./route')
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    const wrongOwner = await GET(request() as never, params)
    expect(wrongOwner.status).toBe(404)
    expect(mocks.finalItemFindFirst).not.toHaveBeenCalled()

    mocks.graphFindMany.mockResolvedValueOnce([])
    const staleGraph = await GET(request() as never, params)
    expect(staleGraph.status).toBe(404)

    const invalidParams = { params: Promise.resolve({ id: sessionId, itemId, sourceKey: `src_${'B'.repeat(43)}` }) }
    const invalidSource = await GET(request() as never, invalidParams)
    expect(invalidSource.status).toBe(404)
    for (const response of [wrongOwner, staleGraph, invalidSource]) {
      const serialized = await response.text()
      expect(serialized).toContain('task_graph_source_unavailable')
      expect(serialized).not.toContain(sessionId)
      expect(serialized).not.toContain('child_1')
    }
  })

  it('rejects a graph row whose item ID is not canonical for the root task', async () => {
    mocks.graphFindMany.mockResolvedValueOnce([{
      id: `task-graph-${'0'.repeat(64)}`, sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4,
      content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'scout', templateId: 'scout', goal: 'Find roles', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'child_1' },
      ] },
    }])
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    expect(response.status).toBe(404)
  })

  it('resolves an authenticated Objective source from the bounded prefix of a larger graph', async () => {
    const fixture = objectiveFixture()
    mocks.finalItemFindFirst.mockResolvedValue({
      id: itemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer', content: fixture.finalContent,
    })
    mocks.graphFindMany.mockResolvedValue([{
      id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4, content: fixture.graph,
    }])
    mocks.taskFindMany.mockResolvedValue(fixture.tasks)
    const { GET } = await import('./route')
    const response = await GET(request() as never, { params: Promise.resolve({ id: sessionId, itemId, sourceKey: fixture.analystKey }) })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.task).toMatchObject({ role: 'analyst', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, turnId, rootTaskId, id: { in: [rootTaskId, 'wave-scout-task', 'wave-analyst-task'] } }, take: 4,
    }))
    expect(JSON.stringify(body)).not.toContain('task-wave-writer-1')
  })

  it('does not query protected data when authentication fails', async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }))
    const { GET } = await import('./route')
    const response = await GET(request() as never, params)
    expect(response.status).toBe(401)
    expect(mocks.runWithTenantContext).not.toHaveBeenCalled()
    expect(mocks.sessionFindFirst).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })
})
