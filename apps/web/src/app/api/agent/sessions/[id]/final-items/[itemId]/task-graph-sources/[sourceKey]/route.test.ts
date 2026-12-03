import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { finalTaskGraphArtifactProofInput } from '@jobcopilot/agent-protocol'

import { canonicalTaskGraphItemId, canonicalTaskGraphSourceKey } from '@/lib/agent/session/final-task-graph-source-detail'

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
