import { describe, expect, it } from 'vitest'

import { projectTaskAttemptMetadata } from './task-tree-attempt-metadata'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'

const turn = (overrides: Partial<SupervisorTurnSummary> = {}): SupervisorTurnSummary => ({
  id: 'turn-1', sessionId: 'session-1', source: 'message', goal: 'Find roles', status: 'in_progress', revision: 1,
  activeStepId: null, finalItemId: null, createdAt: '2026-09-07T10:00:00.000Z', updatedAt: '2026-09-07T10:01:00.000Z', completedAt: null, ...overrides,
})

const root = (overrides: Partial<SupervisorTaskSummary> = {}): SupervisorTaskSummary => ({
  id: 'root-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: null,
  role: 'orchestrator', taskType: 'root', status: 'running', goal: 'Find roles', hasResult: false, ...overrides,
})

const child = (overrides: Partial<SupervisorTaskSummary> = {}): SupervisorTaskSummary => ({
  id: 'child-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: 'root-1',
  role: 'scout', taskType: 'job_discovery', status: 'running', goal: 'Find roles', hasResult: false, attemptCount: 2, ...overrides,
})

const project = (
  candidate: SupervisorTaskSummary = child(),
  tasks: readonly SupervisorTaskSummary[] = [root(), candidate],
  turns: readonly SupervisorTurnSummary[] = [turn()],
  sessionId: string | undefined = 'session-1',
) => projectTaskAttemptMetadata(candidate, tasks, turns, sessionId)

describe('projectTaskAttemptMetadata', () => {
  it('projects the durable role and count for a child in the exact active Root tree', () => {
    expect(project()).toEqual({ role: 'scout', attemptCount: 2 })
  })

  it('accepts a registered Worker role outside the discovery pair', () => {
    const filler = child({ role: 'application_filler', taskType: 'application_fill_for_review' })
    expect(project(filler, [root(), filler])).toEqual({ role: 'application_filler', attemptCount: 2 })
  })

  it.each([
    ['orchestrator role', child({ id: 'child-root-role', role: 'orchestrator' })],
    ['root task type', child({ id: 'child-root-type', taskType: 'root' })],
  ])('rejects a root-like candidate in an active Turn: %s', (_name, candidate) => {
    expect(project(candidate, [root(), candidate])).toBeNull()
  })

  it('accepts a nested child only when every parent link reaches the exact Root', () => {
    const parent = child({ id: 'parent-1', parentTaskId: 'root-1', role: 'analyst', attemptCount: 1 })
    const nested = child({ parentTaskId: parent.id, role: 'reviewer', attemptCount: 3 })
    expect(project(nested, [root(), parent, nested])).toEqual({ role: 'reviewer', attemptCount: 3 })
    expect(project(nested, [root(), { ...parent, parentTaskId: 'foreign-parent' }, nested])).toBeNull()
  })

  it.each([
    ['Root row', root(), [root()]],
    ['missing role', child({ role: '' }), [root(), child({ role: '' })]],
    ['malformed role', child({ role: 'Scout worker' }), [root(), child({ role: 'Scout worker' })]],
    ['unknown role slug', child({ role: 'custom_role' }), [root(), child({ role: 'custom_role' })]],
    ['missing attempt', child({ attemptCount: null }), [root(), child({ attemptCount: null })]],
    ['zero attempt', child({ attemptCount: 0 }), [root(), child({ attemptCount: 0 })]],
    ['negative attempt', child({ attemptCount: -1 }), [root(), child({ attemptCount: -1 })]],
    ['non-finite attempt', child({ attemptCount: Number.NaN }), [root(), child({ attemptCount: Number.NaN })]],
    ['unsafe attempt', child({ attemptCount: Number.MAX_SAFE_INTEGER + 1 }), [root(), child({ attemptCount: Number.MAX_SAFE_INTEGER + 1 })]],
    ['wrong session', child({ sessionId: 'session-2' }), [root(), child({ sessionId: 'session-2' })]],
    ['wrong Turn', child({ turnId: 'turn-2' }), [root(), child({ turnId: 'turn-2' })]],
    ['self parent', child({ parentTaskId: 'child-1' }), [root(), child({ parentTaskId: 'child-1' })]],
    ['missing Root', child(), [child()]],
    ['duplicate Root', child(), [root(), root(), child()]],
    ['foreign Root', child(), [root({ sessionId: 'session-2' }), child()]],
    ['malformed Root', child(), [root({ parentTaskId: 'root-1' }), child()]],
    ['missing parent', child({ parentTaskId: 'missing-parent' }), [root(), child({ parentTaskId: 'missing-parent' })]],
    ['parent from another Turn', child({ parentTaskId: 'parent-1' }), [root(), child({ parentTaskId: 'parent-1' }), child({ id: 'parent-1', turnId: 'turn-2', role: 'analyst' })]],
    ['parent bound to another Root', child({ parentTaskId: 'parent-1' }), [root(), child({ parentTaskId: 'parent-1' }), child({ id: 'parent-1', rootTaskId: 'other-root', role: 'analyst' })]],
    ['cyclic parent chain', child({ parentTaskId: 'parent-1' }), [root(), child({ parentTaskId: 'parent-1' }), child({ id: 'parent-1', parentTaskId: 'parent-1', role: 'analyst' })]],
    ['foreign parent', child({ parentTaskId: 'foreign-parent' }), [root(), child({ parentTaskId: 'foreign-parent' }), child({ id: 'foreign-parent', sessionId: 'session-2', parentTaskId: 'root-1', role: 'analyst' })]],
    ['duplicate child', child(), [root(), child(), child()]],
  ])('omits metadata for %s', (_name, candidate, tasks) => {
    expect(project(candidate, tasks)).toBeNull()
  })

  it('omits historical, ambiguous, inactive, or unscoped Turn evidence', () => {
    const candidate = child()
    const rows = [root(), candidate]
    expect(project(candidate, rows, [turn({ status: 'completed', completedAt: '2026-09-07T10:02:00.000Z' })])).toBeNull()
    expect(project(candidate, rows, [turn({ completedAt: '2026-09-07T10:02:00.000Z' })])).toBeNull()
    expect(project(candidate, rows, [turn(), turn()])).toBeNull()
    expect(project(candidate, rows, [turn({ sessionId: 'session-2' })])).toBeNull()
    expect(projectTaskAttemptMetadata(candidate, rows, [turn()], undefined)).toBeNull()
  })

  it('omits an inactive Root even when the Turn remains active', () => {
    expect(project(child(), [root({ status: 'completed' }), child()])).toBeNull()
  })
})
