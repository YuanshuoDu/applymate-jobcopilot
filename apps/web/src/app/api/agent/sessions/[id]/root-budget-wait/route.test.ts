import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(), transaction: vi.fn(), sessionFindFirst: vi.fn(), turnFindMany: vi.fn(), rawQuery: vi.fn(), tenant: vi.fn(),
}))

vi.mock('@/lib/api-helpers', () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
}))
vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }))
vi.mock('@/lib/db/tenant-store', () => ({ runWithTenantContext: mocks.tenant }))

const tx = {
  $queryRaw: mocks.rawQuery,
  agentSession: { findFirst: mocks.sessionFindFirst },
  agentTurn: { findMany: mocks.turnFindMany },
}
const context = { params: Promise.resolve({ id: 'session_1' }) }
const request = new Request('http://localhost/api/agent/sessions/session_1/root-budget-wait') as never
const deadlineAt = new Date('2026-12-07T11:00:00.000Z')
const now = new Date('2026-12-07T10:20:00.000Z')

function validRow(overrides: Record<string, unknown> = {}) {
  return {
    waitId: 'wait_1', userId: 'user_1', sessionId: 'session_1', turnId: 'turn_1', rootTaskId: 'root_1', stepId: 'step_1',
    idempotencyKey: 'wait_1', protocolVersion: 1, anchorKind: 'task_graph', anchorReceiptEventId: 'event_1', anchorStepId: 'anchor_1',
    anchorStepOrdinal: 1, anchorRevision: 2, status: 'waiting', errorCode: null, deadlineAt, createdAt: new Date('2026-12-07T10:00:00.000Z'),
    resolvedAt: null, suspendedAt: new Date('2026-12-07T10:05:00.000Z'), consumedAt: null, targetCount: 2, endedTargetCount: 1,
    targetIdsValid: true, matchedIdsValid: true, matchedSubset: true,
    sessionIdJoined: 'session_1', sessionUserId: 'user_1', sessionStatus: 'running', turnIdJoined: 'turn_1', turnSessionId: 'session_1',
    turnUserId: 'user_1', turnRootTaskId: 'root_1', turnStatus: 'waiting_for_dependency', turnLeaseOwnerId: null,
    turnLeaseStartedAt: null, turnLeaseExpiresAt: null, rootId: 'root_1', rootSessionId: 'session_1', rootTurnId: 'turn_1', rootRootTaskId: 'root_1',
    rootParentTaskId: null, rootRole: 'orchestrator', rootTaskType: 'root', rootStatus: 'waiting', rootLeaseOwner: null,
    rootLeaseExpiresAt: null, rootInterruptRequestedAt: null, rootClosedAt: null, stepIdJoined: 'step_1',
    stepSessionId: 'session_1', stepTurnId: 'turn_1', stepTaskId: 'root_1', stepAttempt: 1, stepStatus: 'waiting_for_dependency', readAt: now,
    ...overrides,
  }
}

describe('GET /api/agent/sessions/[id]/root-budget-wait', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED', 'true')
    mocks.requireAuth.mockReset().mockResolvedValue({ userId: 'user_1' })
    mocks.sessionFindFirst.mockReset().mockResolvedValue({ id: 'session_1', status: 'running' })
    mocks.turnFindMany.mockReset().mockResolvedValue([{ id: 'turn_1', rootTaskId: 'root_1' }])
    mocks.rawQuery.mockReset().mockResolvedValue([validRow()])
    mocks.tenant.mockReset().mockImplementation(async (_userId: string, callback: () => Promise<unknown>) => await callback())
    mocks.transaction.mockReset().mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx))
  })

  it('returns only the safe projection from one owner-scoped RepeatableRead snapshot', async () => {
    const { GET } = await import('./route')
    const response = await GET(request, context)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await response.json()
    expect(body).toEqual({ rootBudgetWaitStatus: {
      status: 'waiting', paused: false, deadlineAt: deadlineAt.toISOString(), targetCount: 2, endedTargetCount: 1,
    } })
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: 'session_1', userId: 'user_1' }, select: { id: true, status: true } })
    expect(mocks.turnFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { sessionId: 'session_1', userId: 'user_1', status: 'waiting_for_dependency' }, take: 2 }))
    expect(mocks.transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: 'RepeatableRead' })
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain('wait_1')
    expect(serialized).not.toContain('root_1')
    expect(serialized).not.toContain('step_1')
  })

  it('does not query the new wait table while the rollout flag is off', async () => {
    vi.stubEnv('AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED', 'false')
    const { GET } = await import('./route')
    const response = await GET(request, context)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ rootBudgetWaitStatus: null })
    expect(mocks.turnFindMany).not.toHaveBeenCalled()
    expect(mocks.rawQuery).not.toHaveBeenCalled()
  })

  it('hides ambiguous active Root turns and does not consult the wait table', async () => {
    mocks.turnFindMany.mockResolvedValueOnce([{ id: 'turn_1', rootTaskId: 'root_1' }, { id: 'turn_2', rootTaskId: 'root_2' }])
    const { GET } = await import('./route')
    const response = await GET(request, context)
    expect(await response.json()).toEqual({ rootBudgetWaitStatus: null })
    expect(mocks.rawQuery).not.toHaveBeenCalled()
  })

  it('fails closed with a generic response when the optional wait schema is unavailable', async () => {
    mocks.rawQuery.mockRejectedValueOnce(new Error('private database detail'))
    const { GET } = await import('./route')
    const response = await GET(request, context)
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = JSON.stringify(await response.json())
    expect(body).toContain('root_budget_wait_unavailable')
    expect(body).not.toContain('private database detail')
    expect(body).not.toContain('root_1')
  })

  it('uses the owner session status for the pause projection and hides foreign sessions', async () => {
    mocks.sessionFindFirst.mockResolvedValueOnce({ id: 'session_1', status: 'paused' })
    mocks.rawQuery.mockResolvedValueOnce([validRow({ sessionStatus: 'paused' })])
    const { GET } = await import('./route')
    const paused = await GET(request, context)
    expect(await paused.json()).toMatchObject({ rootBudgetWaitStatus: { paused: true } })

    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    const foreign = await GET(request, context)
    expect(foreign.status).toBe(404)
    expect(mocks.rawQuery).toHaveBeenCalledTimes(1)
  })

  it('projects a resolved outcome only while the same owner session remains paused and parked', async () => {
    mocks.sessionFindFirst.mockResolvedValueOnce({ id: 'session_1', status: 'paused' })
    mocks.rawQuery.mockResolvedValueOnce([validRow({
      sessionStatus: 'paused', status: 'ready', endedTargetCount: 2,
      resolvedAt: new Date('2026-12-07T10:30:00.000Z'), readAt: new Date('2026-12-07T10:31:00.000Z'),
    })])
    const { GET } = await import('./route')
    const paused = await GET(request, context)
    expect(await paused.json()).toMatchObject({ rootBudgetWaitStatus: { status: 'ready', paused: true, endedTargetCount: 2 } })

    mocks.sessionFindFirst.mockResolvedValueOnce({ id: 'session_1', status: 'running' })
    mocks.rawQuery.mockResolvedValueOnce([validRow({
      sessionStatus: 'running', status: 'ready', endedTargetCount: 2,
      resolvedAt: new Date('2026-12-07T10:30:00.000Z'), readAt: new Date('2026-12-07T10:31:00.000Z'),
    })])
    const running = await GET(request, context)
    expect(await running.json()).toEqual({ rootBudgetWaitStatus: null })
  })

  it('does not read retained or historical wait rows after the Root Turn is requeued', async () => {
    mocks.turnFindMany.mockResolvedValueOnce([])
    const { GET } = await import('./route')
    const response = await GET(request, context)
    expect(await response.json()).toEqual({ rootBudgetWaitStatus: null })
    expect(mocks.turnFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: 'session_1', userId: 'user_1', status: 'waiting_for_dependency' }, take: 2,
    }))
    expect(mocks.rawQuery).not.toHaveBeenCalled()
  })
})
