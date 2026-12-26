import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readRootBudgetWaitStatus, ROOT_BUDGET_WAIT_STATUS_FLAG, type RootBudgetWaitStatusReader } from './root-budget-wait-status-read'

const owner = { userId: 'user_1', sessionId: 'session_1', turnId: 'turn_1', rootTaskId: 'root_1' }
const rawQuery = vi.fn()
const reader = { $queryRaw: rawQuery } as unknown as RootBudgetWaitStatusReader
const createdAt = new Date('2026-12-07T10:00:00.000Z')
const deadlineAt = new Date('2026-12-07T11:00:00.000Z')
const suspendedAt = new Date('2026-12-07T10:05:00.000Z')
const readAt = new Date('2026-12-07T10:20:00.000Z')

function validRow(overrides: Record<string, unknown> = {}) {
  return {
    waitId: 'wait_1', userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    stepId: 'step_1', idempotencyKey: 'wait_1', protocolVersion: 1, anchorKind: 'task_graph', anchorReceiptEventId: 'event_1',
    anchorStepId: 'anchor_step_1', anchorStepOrdinal: 1, anchorRevision: 2, status: 'waiting', errorCode: null,
    deadlineAt, createdAt, resolvedAt: null, suspendedAt, consumedAt: null, targetCount: 2, endedTargetCount: 1,
    targetIdsValid: true, matchedIdsValid: true, matchedSubset: true,
    sessionIdJoined: owner.sessionId, sessionUserId: owner.userId, sessionStatus: 'running', turnIdJoined: owner.turnId,
    turnSessionId: owner.sessionId, turnUserId: owner.userId, turnRootTaskId: owner.rootTaskId, turnStatus: 'waiting_for_dependency',
    turnLeaseOwnerId: null, turnLeaseStartedAt: null, turnLeaseExpiresAt: null, rootId: owner.rootTaskId, rootSessionId: owner.sessionId,
    rootTurnId: owner.turnId, rootRootTaskId: owner.rootTaskId, rootParentTaskId: null, rootRole: 'orchestrator',
    rootTaskType: 'root', rootStatus: 'waiting', rootLeaseOwner: null, rootLeaseExpiresAt: null,
    rootInterruptRequestedAt: null, rootClosedAt: null, stepIdJoined: 'step_1', stepSessionId: owner.sessionId,
    stepTurnId: owner.turnId, stepTaskId: owner.rootTaskId, stepAttempt: 1, stepStatus: 'waiting_for_dependency', readAt,
    ...overrides,
  }
}

describe('readRootBudgetWaitStatus', () => {
  beforeEach(() => {
    vi.stubEnv(ROOT_BUDGET_WAIT_STATUS_FLAG, 'true')
    rawQuery.mockReset().mockResolvedValue([validRow()])
  })

  it('returns only the closed status/count projection from one exact owner-scoped query', async () => {
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toEqual({
      status: 'waiting', paused: false, deadlineAt: deadlineAt.toISOString(), targetCount: 2, endedTargetCount: 1,
    })
    const statement = rawQuery.mock.calls[0]?.[0] as unknown as { sql?: string }
    expect(statement.sql).toContain('wait."userId" = ?')
    expect(statement.sql).toContain('wait."sessionId" = ?')
    expect(statement.sql).toContain('wait."turnId" = ?')
    expect(statement.sql).toContain('wait."rootTaskId" = ?')
    expect(statement.sql).toContain('wait."consumedAt" IS NULL')
    expect(statement.sql).not.toContain('wait."result"')
    expect(statement.sql).not.toContain('AS "targetTaskIds"')
    expect(statement.sql).not.toContain('AS "matchedTaskIds"')
  })

  it('derives paused only from the same-session persisted status', async () => {
    rawQuery.mockResolvedValueOnce([validRow({ sessionStatus: 'paused' })])
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toMatchObject({ status: 'waiting', paused: true })
  })

  it.each([
    ['ready', { status: 'ready', sessionStatus: 'paused', endedTargetCount: 2, resolvedAt: new Date('2026-12-07T10:30:00.000Z'), readAt: new Date('2026-12-07T10:31:00.000Z') }, { status: 'ready', paused: true, endedTargetCount: 2 }],
    ['timed out', { status: 'timed_out', sessionStatus: 'paused', endedTargetCount: 1, resolvedAt: deadlineAt, readAt: new Date('2026-12-07T11:01:00.000Z') }, { status: 'timed_out', paused: true, endedTargetCount: 1 }],
    ['scope conflict', { status: 'scope_conflict', sessionStatus: 'paused', errorCode: 'root_budget_wait_scope_changed', endedTargetCount: 0, resolvedAt: readAt }, { status: 'scope_conflict', paused: true }],
    ['interrupted', { status: 'interrupted', stepStatus: 'interrupted', resolvedAt: readAt }, { status: 'interrupted' }],
    ['closed', { status: 'closed', stepStatus: 'interrupted', resolvedAt: readAt }, { status: 'closed' }],
  ])('projects the bounded %s state without result details', async (_label, overrides, expected) => {
    rawQuery.mockResolvedValueOnce([validRow(overrides)])
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toMatchObject(expected)
  })

  it.each([
    ['foreign session owner', { sessionUserId: 'user_2' }],
    ['foreign turn owner', { turnUserId: 'user_2' }],
    ['different turn root', { turnRootTaskId: 'root_2' }],
    ['different root session', { rootSessionId: 'session_2' }],
    ['different step task', { stepTaskId: 'root_2' }],
    ['missing exact step', { stepIdJoined: null }],
    ['unsettled turn lease', { turnLeaseOwnerId: 'worker_2' }],
    ['turn lease start not cleared', { turnLeaseStartedAt: readAt }],
    ['turn lease expiry not cleared', { turnLeaseExpiresAt: readAt }],
    ['non-root task', { rootRole: 'scout' }],
    ['root not handed off', { rootStatus: 'running' }],
    ['root lease not cleared', { rootLeaseOwner: 'worker_2' }],
    ['root lease expiry not cleared', { rootLeaseExpiresAt: readAt }],
    ['root stop pending', { rootInterruptRequestedAt: readAt }],
    ['root already closed', { rootClosedAt: readAt }],
    ['non-canonical anchor', { anchorRevision: null }],
    ['bad target count', { targetCount: 65 }],
    ['more ended than targets', { endedTargetCount: 3 }],
    ['malformed target ids', { targetIdsValid: false }],
    ['malformed matched ids', { matchedIdsValid: false }],
    ['matched target outside scope', { matchedSubset: false }],
    ['noncanonical deadline', { deadlineAt: '2026-12-07T11:00:00Z' }],
    ['missing suspension', { suspendedAt: null }],
    ['consumed wait', { consumedAt: readAt }],
    ['bad wait error code', { status: 'scope_conflict', errorCode: 'other', endedTargetCount: 0, resolvedAt: readAt }],
    ['not-ready target counts', { status: 'ready', endedTargetCount: 1, resolvedAt: readAt }],
    ['ready outcome not retained by a paused session', { status: 'ready', endedTargetCount: 2, resolvedAt: readAt, sessionStatus: 'running' }],
    ['timeout outcome not retained by a paused session', { status: 'timed_out', resolvedAt: deadlineAt, readAt: new Date('2026-12-07T11:01:00.000Z'), sessionStatus: 'running' }],
    ['scope-conflict outcome not retained by a paused session', { status: 'scope_conflict', errorCode: 'root_budget_wait_scope_changed', endedTargetCount: 0, resolvedAt: readAt, sessionStatus: 'running' }],
  ])('hides %s evidence', async (_label, overrides) => {
    rawQuery.mockResolvedValueOnce([validRow(overrides)])
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toBeNull()
  })

  it('hides ambiguous outstanding records and does not query while rollout is disabled', async () => {
    rawQuery.mockResolvedValueOnce([validRow(), validRow({ waitId: 'wait_2', idempotencyKey: 'wait_2' })])
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toBeNull()
    vi.stubEnv(ROOT_BUDGET_WAIT_STATUS_FLAG, 'false')
    rawQuery.mockClear()
    await expect(readRootBudgetWaitStatus(reader, owner)).resolves.toBeNull()
    expect(rawQuery).not.toHaveBeenCalled()
  })
})
