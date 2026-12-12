import { expect, test } from './fixtures'
import type { Page, Route } from '@playwright/test'
import path from 'node:path'

const SCHEMA = 'agent-harness.v2'
const SESSION_A = 'fixture-session-a'
const SESSION_B = 'fixture-session-b'
const TURN_A = 'fixture-turn-a'
const TURN_B = 'fixture-turn-b'
const STEP_A = 'fixture-step-a'
const ITEM_A = 'fixture-item-a'
const ITEM_B = 'fixture-item-b'
const CHILD_TASK_A = 'task-child-a'
const WAIT_TARGET_TASK = 'task-wait-target'
const ROOT_WAIT_TASK = 'task-root-wait'
const RUNNING_ROOT_TURN = 'fixture-turn-running-objective'
const RUNNING_ROOT_TASK = 'task-root-running-objective'
const RUNNING_ROOT_CHILD_TASK = 'task-running-objective-scout'
const RUNNING_ROOT_GRAPH_ITEM = 'fixture-running-objective-graph'
const RUNNING_ROOT_GOAL = 'Find current EU roles'
const RUNNING_ROOT_CREATED_AT = '2026-10-27T11:58:00.000Z'
const RUNNING_ROOT_UPDATED_AT = '2026-10-27T12:00:00.000Z'
const RUNNING_ROOT_TASK_UPDATED_AT = '2026-10-27T11:59:59.000Z'
const UNLISTED_WAIT_TARGET_TASK = 'task-unlisted-wait-target'
const OLDEST_HISTORY_TURN = 'fixture-oldest-history-turn'
const OLDEST_HISTORY_ROOT_TASK = 'fixture-oldest-history-root'
const APPROVAL_ID = 'fixture-approval-a'
const SUBMIT_RECEIPT_NONCE = 'fixture-submit-receipt-nonce'
const SUBMIT_QUEUE_TASK_ID = 'fixture-submit-queue-task'
const SELECTED_JOB_TURN_A = 'fixture-preparation-turn'
const SELECTED_JOB_TURN_B = 'fixture-preparation-turn-next'
const ORDINARY_CHAT_TURN = 'fixture-ordinary-chat-turn'
const SELECTED_JOB_TEXT = 'Prepare a cover letter draft for the selected job.'

const times = {
  created: '2026-09-07T10:00:00.000Z',
  updated: '2026-09-07T10:01:00.000Z',
}

function json(route: Route, data: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
}

function parseAgentTaskHistoryMemoryMutation(value: unknown): { enabled: boolean; expectedVersion: number } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (keys.length !== 2 || keys[0] !== 'enabled' || keys[1] !== 'expectedVersion') return null
  if (typeof record.enabled !== 'boolean' || typeof record.expectedVersion !== 'number' ||
      !Number.isSafeInteger(record.expectedVersion) || record.expectedVersion < 0 || record.expectedVersion > 2_147_483_647) return null
  return { enabled: record.enabled, expectedVersion: record.expectedVersion }
}

function item(sessionId: string, turnId: string, id: string, text: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: SCHEMA,
    id,
    sessionId,
    turnId,
    stepId: sessionId === SESSION_A ? STEP_A : null,
    taskId: null,
    type: 'agent_message',
    status: 'queued',
    phase: 'commentary',
    revision: 1,
    content: { text },
    startedAt: times.created,
    completedAt: null,
    createdAt: times.created,
    updatedAt: times.updated,
    sequence: null,
    ...overrides,
  }
}

function turn(sessionId: string, turnId: string, status: string, activeStepId: string | null) {
  return {
    id: turnId,
    sessionId,
    source: 'message',
    goal: sessionId === SESSION_A ? 'Inspect saved roles' : 'B session evidence',
    status,
    revision: 1,
    activeStepId,
    finalItemId: status === 'completed' ? (sessionId === SESSION_A ? ITEM_A : ITEM_B) : null,
    createdAt: times.created,
    updatedAt: times.updated,
    completedAt: status === 'completed' ? times.updated : null,
  }
}

function historyCursor(collection: 'turns' | 'tasks', row: { id: string; sessionId: string; createdAt: string }): string {
  return Buffer.from(JSON.stringify({ collection, sessionId: row.sessionId, id: row.id, createdAt: row.createdAt })).toString('base64url')
}

function rootWaitTask(sessionId: string) {
  return { id: ROOT_WAIT_TASK, sessionId, turnId: TURN_A, rootTaskId: ROOT_WAIT_TASK, parentTaskId: null,
    role: 'orchestrator', taskType: 'root', status: 'waiting', goal: 'Find current roles', hasResult: false, updatedAt: times.updated }
}

function runningRootTurn(sessionId = SESSION_A) {
  return { id: RUNNING_ROOT_TURN, sessionId, source: 'user', goal: RUNNING_ROOT_GOAL, status: 'in_progress', revision: 9,
    activeStepId: 'step-running-root', finalItemId: null, createdAt: RUNNING_ROOT_CREATED_AT,
    updatedAt: RUNNING_ROOT_UPDATED_AT, completedAt: null }
}

function runningRootTask(sessionId = SESSION_A) {
  return { id: RUNNING_ROOT_TASK, sessionId, turnId: RUNNING_ROOT_TURN, rootTaskId: RUNNING_ROOT_TASK, parentTaskId: null,
    role: 'orchestrator', taskType: 'root', status: 'running', goal: RUNNING_ROOT_GOAL, hasResult: false,
    attemptCount: 2, failureReason: null, createdAt: '2026-10-27T11:58:01.000Z', updatedAt: RUNNING_ROOT_TASK_UPDATED_AT }
}

function runningRootChildTask() {
  return { id: RUNNING_ROOT_CHILD_TASK, sessionId: SESSION_A, turnId: RUNNING_ROOT_TURN, rootTaskId: RUNNING_ROOT_TASK,
    parentTaskId: RUNNING_ROOT_TASK, role: 'scout', taskType: 'scout', status: 'running', goal: RUNNING_ROOT_GOAL,
    hasResult: false, attemptCount: 1, failureReason: null, createdAt: '2026-10-27T11:58:02.000Z', updatedAt: RUNNING_ROOT_TASK_UPDATED_AT }
}

function runningRootPlanLedger() {
  return {
    identity: { sessionId: SESSION_A, graphItemId: RUNNING_ROOT_GRAPH_ITEM, turnId: RUNNING_ROOT_TURN,
      rootTaskId: RUNNING_ROOT_TASK, revision: 6 },
    projection: { schemaVersion: 'agent-harness.v2.plan-ledger', sessionId: SESSION_A, revision: 6, goal: RUNNING_ROOT_GOAL,
      nodes: [{ key: 'scout', goal: RUNNING_ROOT_GOAL, status: 'running', resultAvailable: false,
        evidencePreview: null, readiness: 'active', dependencies: [] }] },
    verificationSummary: { schemaVersion: 1, nodes: [{ status: 'unverified', checks: [
      { kind: 'candidate_count_gte', minimum: 1, status: 'unverified' },
    ], totalCount: 1, passedCount: 0, failedCount: 0, unverifiedCount: 1 }] },
  }
}

function event(sessionId: string, turnId: string, id: string, sequence: string, type: string, payload: unknown, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: SCHEMA,
    id,
    sessionId,
    turnId,
    itemId: ITEM_A,
    taskId: null,
    type,
    actor: 'fixture-model',
    sequence,
    payload,
    ...extra,
  }
}

async function installSupervisorFixture(page: Page, selectedJobEnabled = false, selectedJobTurnGateRegression = false, selectedJobPendingWriter = false, selectedJobHistoricalArtifact = false, waitDetailsEnabled = false, rootWaitRestoreEnabled = false, rootWaitTargetProjectionOnly = false, runningRootRestoreProjectionOnly = false, runningRootStalePageRow = false) {
  const fixture = {
    aStreamCount: 0,
    eventSequence: 0,
    lifecycleStarted: false,
    replayArmed: false,
    replayRequestsAfterSequence: [] as Array<string | null>,
    replaySequence: null as string | null,
    replayEvent: null as ReturnType<typeof event> | null,
    replayDuplicateSent: false,
    childTaskStarted: false,
    childTaskCompleted: false,
    taskLifecycleConnections: [] as number[],
    tasksQueryCount: 0,
    turnHistoryRequests: [] as string[],
    taskHistoryRequests: [] as string[],
    rootTaskLookupRequests: [] as string[],
    runningRootTaskLookupRequests: [] as string[],
    runningRootUnexpectedTaskLookups: [] as string[],
    runningRootGraphTaskLookups: [] as Array<{
      method: string; queryKeys: string[]; taskIds: string[]; graphItemId: string | null; graphTurnId: string | null
      rootTaskId: string | null; graphRevision: string | null; verificationSummaryVersion: string | null
    }>,
    waitTargetLookupRequests: [] as string[],
    rootWaitGraphTaskLookups: [] as Array<{
      method: string; queryKeys: string[]; taskIds: string[]; graphItemId: string | null; graphTurnId: string | null
      rootTaskId: string | null; graphRevision: string | null; verificationSummaryVersion: string | null
    }>,
    rootWaitPagedTurnIds: [] as string[],
    rootWaitPagedTaskIds: [] as string[],
    runningRootPagedTurnIds: [] as string[],
    runningRootPagedTaskIds: [] as string[],
    tasksQueryCountAtStartEvent: 0,
    tasksQueryCountAtCompletedEvent: 0,
    retryTurnStatus: null as string | null,
    retryRequests: [] as Array<{
      sessionId: string
      turnId: string
      body: Record<string, unknown>
      idempotencyKey: string | undefined
    }>,
    approvalDecisions: [] as Array<{
      sessionId: string
      approvalId: string
      body: Record<string, unknown>
      idempotencyKey: string | undefined
    }>,
    approvalNonceReads: [] as Array<{ sessionId: string; approvalId: string }>,
    applicationActions: [] as Array<{
      sessionId: string
      body: Record<string, unknown>
      acknowledgement: { queued: true; taskId: string; duplicate: false } | null
    }>,
    selectedJobStarted: selectedJobTurnGateRegression,
    selectedJobRequests: [] as Array<Record<string, unknown>>,
    selectedJobDetailRequests: [] as string[],
    selectedJobListResponses: [] as string[][],
    selectedJobDisconnectArmed: false,
    selectedJobStreamSequences: [] as Array<string | null>,
    selectedJobReconnectSequence: null as string | null,
    selectedJobGraphReleaseArmed: false,
    selectedJobGraphEventSent: false,
    selectedJobPlanEventSent: false,
    ordinaryChatRequests: [] as Array<Record<string, unknown>>,
    ordinaryChatEventSent: false,
    waitStartArmed: false,
    waitStarted: false,
    waitRegistrationScheduled: false,
    waitRegistered: false,
    waitRegistrationRetryServed: false,
    waitDeadlineAt: null as string | null,
    waitParentDeadlineAt: null as string | null,
    waitQueryCount: 0,
    waitParentIds: [] as string[],
    activeWaitRequests: 0,
    maxActiveWaitRequests: 0,
    waitHoldNextRequest: false,
    waitRequestHeld: false,
    releaseWaitRequest: null as (() => void) | null,
    historyMemoryConsent: { enabled: false, version: 0 },
  }
  const stageStatus = () => {
    if (fixture.retryTurnStatus) return fixture.retryTurnStatus
    if (fixture.aStreamCount >= 5) return 'completed'
    return ['queued', 'in_progress', 'waiting_for_user'][Math.min(fixture.aStreamCount, 2)]
  }
  const childStatus = () => fixture.childTaskCompleted ? 'completed' : fixture.childTaskStarted ? 'running' : 'queued'
  const nextEventSequence = () => {
    fixture.eventSequence += 1
    return String(fixture.eventSequence)
  }

  await page.route('**/api/auth/session', route => json(route, {
    user: { id: 'agent-supervisor-fixture', email: 'fixture@applymate.local', name: 'Fixture' },
    expires: '2099-01-01T00:00:00.000Z',
  }))
  await page.route('**/api/me', route => json(route, { id: 'agent-supervisor-fixture', email: 'fixture@applymate.local', name: 'Fixture', plan: 'pro', onboardedAt: times.created }))
  await page.route('**/api/me/agent-search-footprint-memory', route => {
    if (route.request().method() === 'GET') return json(route, { enabled: false, version: 0 })
    return json(route, { error: 'method_not_allowed' }, 405)
  })
  await page.route('**/api/me/agent-task-history-memory', async route => {
    if (route.request().method() === 'GET') return json(route, fixture.historyMemoryConsent)
    if (route.request().method() !== 'POST') return json(route, { error: 'method_not_allowed' }, 405)

    let body: unknown
    try {
      body = route.request().postDataJSON() as unknown
    } catch {
      return json(route, { error: 'invalid_agent_task_history_memory_consent' }, 400)
    }
    const mutation = parseAgentTaskHistoryMemoryMutation(body)
    if (!mutation) return json(route, { error: 'invalid_agent_task_history_memory_consent' }, 400)

    const current = fixture.historyMemoryConsent
    if (mutation.expectedVersion !== current.version) {
      return json(route, { error: 'VERSION_CONFLICT', ...current }, 409)
    }
    if (current.version === 2_147_483_647) {
      return json(route, { error: 'VERSION_EXHAUSTED', ...current }, 409)
    }

    fixture.historyMemoryConsent = { enabled: mutation.enabled, version: current.version + 1 }
    return json(route, fixture.historyMemoryConsent)
  })
  await page.route('**/api/jobs**', route => {
    const url = new URL(route.request().url())
    if (selectedJobPendingWriter && fixture.selectedJobStarted && route.request().method() === 'GET' && url.pathname === '/api/jobs/fixture-selected-job') {
      fixture.selectedJobDetailRequests.push(url.pathname)
      return json(route, { id: 'fixture-selected-job', company: 'Fixture Systems', role: 'Systems Engineer', status: 'saved', description: 'Private detail fixture.' })
    }
    const hideRestoredJobFromList = selectedJobPendingWriter && fixture.selectedJobStarted
    const jobs = selectedJobEnabled ? [
      ...(!hideRestoredJobFromList ? [{ id: 'fixture-selected-job', company: 'Fixture Systems', role: 'Systems Engineer', status: 'saved' }] : []),
      ...(selectedJobTurnGateRegression ? [{ id: 'fixture-selected-job-next', company: 'Northstar Robotics', role: 'Principal Engineer', status: 'saved' }] : []),
    ] : []
    if (url.searchParams.get('status') === 'saved') fixture.selectedJobListResponses.push(jobs.map(job => job.id))
    return json(route, { jobs, total: jobs.length, page: 1, pageSize: 100, statusCounts: {} })
  })
  await page.route('**/api/resume', route => json(route, []))
  await page.route('**/api/agent', route => json(route, { autoApply: false, requireApproval: true, isRunning: false }))
  await page.route('**/api/agent/roles', route => json(route, []))
  await page.route('**/api/agent/roles/custom', route => json(route, []))
  await page.route(/\/api\/agent\/objective-start-attempts(?:\?.*)?$/, route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'private, no-store', 'X-Account-Scope': 'fixture-agent-account-scope' },
    body: JSON.stringify({ accountScope: 'fixture-agent-account-scope', attempts: [] }),
  }))
  await page.route('**/api/agent/automations', route => json(route, { automations: [] }))
  await page.route('**/api/agent/health', route => json(route, { successRate: 100, captchaRate: 0, avgDurationMs: 1200, patternCacheRate: 100, last24hRuns: 1 }))
  await page.route('**/api/notifications**', route => json(route, { notifications: [], unreadCount: 0 }))
  await page.route('**/api/gmail/unread', route => json(route, { hasGmail: false, unread: 0 }))
  await page.route('**/__agent_fixture__/lifecycle', async route => {
    fixture.lifecycleStarted = true
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/replay', async route => {
    fixture.replayArmed = true
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/selected-job-disconnect', async route => {
    fixture.selectedJobDisconnectArmed = true
    fixture.selectedJobStreamSequences = []
    fixture.selectedJobReconnectSequence = null
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/selected-job-graph', async route => {
    fixture.selectedJobGraphReleaseArmed = true
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/wait-start', async route => {
    fixture.waitStartArmed = true
    const body = route.request().postDataJSON() as Record<string, unknown>
    if (typeof body.deadlineAt === 'string') fixture.waitDeadlineAt = body.deadlineAt
    if (typeof body.parentDeadlineAt === 'string') fixture.waitParentDeadlineAt = body.parentDeadlineAt
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/wait-hold', async route => {
    fixture.waitHoldNextRequest = true
    return json(route, { ok: true })
  })
  await page.route('**/__agent_fixture__/retryable', async route => {
    fixture.retryTurnStatus = 'failed'
    fixture.lifecycleStarted = false
    return json(route, { ok: true })
  })
  await page.route(/\/api\/agent\/sessions(?:\?.*)?$/, route => json(route, {
    sessions: [
      { id: SESSION_A, goal: 'Inspect saved roles', status: stageStatus(), updatedAt: times.updated, memorySummary: 'Current fixture execution.' },
      { id: SESSION_B, goal: 'B session evidence', status: 'completed', updatedAt: times.updated, memorySummary: 'Second session.' },
    ],
    lastOpenedSessionId: SESSION_A,
  }))

  await page.route('**/api/agent/sessions/**', async route => {
    const url = new URL(route.request().url())
    const parts = url.pathname.split('/').filter(Boolean)
    const sessionId = parts[3]
    const resource = parts[4] ?? ''
    if (resource === 'messages' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>
      if (selectedJobTurnGateRegression && !('selectedJobPreparation' in body)) {
        fixture.ordinaryChatRequests.push(body)
        return json(route, { inputId: 'fixture-ordinary-chat-input', turnId: ORDINARY_CHAT_TURN, disposition: 'started', sequence: '102' }, 202)
      }
      fixture.selectedJobRequests.push(body)
      fixture.selectedJobStarted = true
      return json(route, {
        inputId: 'fixture-preparation-input',
        turnId: selectedJobTurnGateRegression ? SELECTED_JOB_TURN_B : SELECTED_JOB_TURN_A,
        disposition: 'started',
        sequence: '99',
      }, 202)
    }
    if (resource === 'artifacts' && route.request().method() === 'GET') {
      const url = new URL(route.request().url())
      if (selectedJobTurnGateRegression && parts[5] === 'fixture-cover-letter-next') {
        const validNextRef = url.searchParams.get('contentHash') === `sha256:${'c'.repeat(64)}`
          && url.searchParams.get('sourceDigest') === `sha256:${'d'.repeat(64)}`
        if (sessionId !== SESSION_A || parts[7] !== '1' || !fixture.selectedJobGraphEventSent || !validNextRef) {
          return json(route, { error: 'Not found' }, 404)
        }
        return json(route, {
          job: { company: 'Northstar Robotics', role: 'Principal Engineer' },
          isCurrentVersion: true,
          artifact: {
            artifactId: 'fixture-cover-letter-next', version: 1, contentHash: `sha256:${'c'.repeat(64)}`, sourceDigest: `sha256:${'d'.repeat(64)}`,
            content: { text: 'Second selected-job cover-letter fixture body.' }, provenanceRefs: ['persona:fixture-fact-next'], evidenceRefs: ['job:fixture-selected-job-next'],
          },
          review: null,
          sourceEvidence: { freshness: 'current', items: [
            { reference: 'job:fixture-selected-job-next', kind: 'job', label: 'Job description', text: 'Build principal robotics systems.' },
            { reference: 'persona:fixture-fact-next', kind: 'persona', label: 'Profile fact · experience', text: 'Led reliable backend projects.' },
          ] },
        })
      }
      const validRef = url.searchParams.get('contentHash') === `sha256:${'a'.repeat(64)}`
        && url.searchParams.get('sourceDigest') === `sha256:${'b'.repeat(64)}`
      if (sessionId !== SESSION_A || parts[5] !== 'fixture-cover-letter' || parts[7] !== '1' || !fixture.selectedJobStarted || !validRef) {
        return json(route, { error: 'Not found' }, 404)
      }
      return json(route, {
        job: { company: 'Fixture Systems', role: 'Systems Engineer' },
        isCurrentVersion: !selectedJobHistoricalArtifact,
        artifact: {
          artifactId: 'fixture-cover-letter', version: 1, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}`,
          content: { text: 'Persisted cover-letter fixture body.' }, provenanceRefs: ['persona:fixture-fact'], evidenceRefs: ['job:fixture-selected-job'],
        },
        review: { status: 'passed', reviewHash: 'fixture-review-hash', evidenceRefs: ['resume:fixture-fact'], findings: [
          { code: 'unsupported_claim', severity: 'warning', message: 'Confirm this claim against your resume.', evidenceRefs: ['resume:fixture-fact'] },
        ] },
        sourceEvidence: selectedJobHistoricalArtifact
          ? { freshness: 'current', items: [
            { reference: 'resume:historical-private-source', kind: 'resume', label: 'Private source', text: 'PRIVATE_HISTORICAL_SOURCE_SHOULD_NOT_RENDER' },
          ] }
          : { freshness: 'current', items: [
            { reference: 'job:fixture-selected-job', kind: 'job', label: 'Job description', text: 'Build reliable cloud systems with TypeScript.' },
            { reference: 'resume:fixture-fact', kind: 'resume', label: 'Base resume', text: 'Delivered production services using TypeScript.' },
            { reference: 'persona:fixture-fact', kind: 'persona', label: 'Profile fact · experience', text: 'Led backend reliability work.' },
          ] },
      })
    }
    if (resource === 'approvals' && route.request().method() === 'GET') {
      const approvalId = parts[5] ?? ''
      fixture.approvalNonceReads.push({ sessionId, approvalId })
      return json(route, {
        approvalId,
        receiptNonce: SUBMIT_RECEIPT_NONCE,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    }
    if (resource === 'actions' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>
      const expectedBody = {
        type: 'approval_response', approvalId: APPROVAL_ID, decision: 'approved',
        expectedTurnId: TURN_A, expectedRevision: 1, receiptNonce: SUBMIT_RECEIPT_NONCE,
      }
      const exactBody = sessionId === SESSION_A && Object.keys(body).sort().join(',') === Object.keys(expectedBody).sort().join(',')
        && Object.entries(expectedBody).every(([key, value]) => body[key] === value)
      const acknowledgement = exactBody ? { queued: true as const, taskId: SUBMIT_QUEUE_TASK_ID, duplicate: false as const } : null
      fixture.applicationActions.push({ sessionId, body, acknowledgement })
      return acknowledgement
        ? json(route, acknowledgement, 200)
        : json(route, { error: 'Application action did not match the mounted fixture' }, 409)
    }
    if (resource === 'approvals' && route.request().method() === 'POST') {
      fixture.approvalDecisions.push({
        sessionId,
        approvalId: parts[5] ?? '',
        body: route.request().postDataJSON() as Record<string, unknown>,
        idempotencyKey: route.request().headers()['idempotency-key'],
      })
      return json(route, { error: 'Canonical submission approvals must use the application action route' }, 409)
    }
    if (resource === 'turns') {
      fixture.turnHistoryRequests.push(`${url.pathname}${url.search}`)
      if (parts[6] === 'retry' && route.request().method() === 'POST') {
        fixture.retryRequests.push({
          sessionId,
          turnId: parts[5] ?? '',
          body: route.request().postDataJSON() as Record<string, unknown>,
          idempotencyKey: route.request().headers()['idempotency-key'],
        })
        return json(route, { inputId: 'fixture-retry-input', turnId: TURN_A, disposition: 'started', sequence: '1' }, 202)
      }
      const projectionOnlyRunningRoot = runningRootRestoreProjectionOnly && sessionId === SESSION_A
      const selectedStatus = sessionId === SESSION_A
        ? projectionOnlyRunningRoot ? 'in_progress' : rootWaitRestoreEnabled ? 'waiting_for_dependency' : stageStatus()
        : 'completed'
      const selected = sessionId === SESSION_A
        ? projectionOnlyRunningRoot ? runningRootTurn() : turn(SESSION_A, TURN_A, selectedStatus, selectedStatus === 'completed' || selectedStatus === 'failed' ? null : STEP_A)
        : turn(SESSION_B, TURN_B, 'completed', null)
      const projectionOnlyRootWait = rootWaitTargetProjectionOnly && sessionId === SESSION_A
      const preparationTurn = selectedJobPendingWriter && sessionId === SESSION_A && fixture.selectedJobStarted
        ? { ...turn(SESSION_A, SELECTED_JOB_TURN_A, 'in_progress', null), selectedJobId: 'fixture-selected-job' }
        : null
      const visibleTurns = projectionOnlyRootWait || projectionOnlyRunningRoot
        ? [{ ...turn(SESSION_A, OLDEST_HISTORY_TURN, 'completed', null), createdAt: '2026-08-01T10:00:00.000Z', updatedAt: '2026-08-01T10:01:00.000Z', completedAt: '2026-08-01T10:01:00.000Z' }]
        : preparationTurn ? [selected, preparationTurn] : [selected]
      if (projectionOnlyRootWait) fixture.rootWaitPagedTurnIds.push(...visibleTurns.map(row => row.id))
      if (projectionOnlyRunningRoot) fixture.runningRootPagedTurnIds.push(...visibleTurns.map(row => row.id))
      return json(route, { turns: visibleTurns, page: {
        hasMore: (projectionOnlyRootWait || projectionOnlyRunningRoot), nextCursor: (projectionOnlyRootWait || projectionOnlyRunningRoot) ? historyCursor('turns', visibleTurns[0]!) : null,
      }, projection: {
        activeTurnId: selected.status === 'completed' ? null : selected.id,
        activeTurn: selected.status === 'completed' ? null : { id: selected.id, sessionId, status: selected.status, revision: selected.revision, goal: selected.goal },
        ...(projectionOnlyRootWait ? { currentRootWaitTarget: { turn: selected, rootTaskId: ROOT_WAIT_TASK } } : {}),
        ...(projectionOnlyRunningRoot ? { currentRunningRootTarget: { turn: selected, rootTaskId: RUNNING_ROOT_TASK } } : {}),
        queuedInputCount: 0,
      } })
    }
    if (resource === 'tasks' && parts[6] === 'waits' && route.request().method() === 'GET') {
      const parentTaskId = parts[5] ?? ''
      fixture.waitQueryCount += 1
      fixture.waitParentIds.push(parentTaskId)
      fixture.activeWaitRequests += 1
      fixture.maxActiveWaitRequests = Math.max(fixture.maxActiveWaitRequests, fixture.activeWaitRequests)
      let delayRegistration = false
      if (waitDetailsEnabled && sessionId === SESSION_A && parentTaskId === CHILD_TASK_A && fixture.waitStarted
        && !fixture.waitRegistered && !fixture.waitRegistrationScheduled) {
        fixture.waitRegistrationScheduled = true
        delayRegistration = true
      }
      if (fixture.waitHoldNextRequest) {
        fixture.waitHoldNextRequest = false
        fixture.waitRequestHeld = true
        await new Promise<void>(resolve => { fixture.releaseWaitRequest = resolve })
        fixture.waitRequestHeld = false
        fixture.releaseWaitRequest = null
      }
      if (delayRegistration) setTimeout(() => { fixture.waitRegistered = true }, 180)
      const childWait = waitDetailsEnabled && sessionId === SESSION_A && parentTaskId === CHILD_TASK_A && fixture.waitRegistered
      const rootWait = rootWaitRestoreEnabled && sessionId === SESSION_A && parentTaskId === ROOT_WAIT_TASK
      const wait = (childWait || rootWait)
        ? { mode: 'any', status: 'waiting', deadlineAt: fixture.waitDeadlineAt ?? '2026-10-27T12:00:10.000Z', parentDeadlineAt: fixture.waitParentDeadlineAt, targets: [
          { taskId: WAIT_TARGET_TASK, label: 'analyst', status: 'queued', matched: false },
          ...(rootWaitTargetProjectionOnly && rootWait ? [{ taskId: UNLISTED_WAIT_TARGET_TASK, label: 'unlisted target', status: 'queued', matched: false }] : []),
        ] }
        : null
      if (waitDetailsEnabled && sessionId === SESSION_A && parentTaskId === CHILD_TASK_A && fixture.waitRegistrationScheduled && fixture.waitRegistered) fixture.waitRegistrationRetryServed = true
      fixture.activeWaitRequests -= 1
      return json(route, { wait })
    }
    if (resource === 'tasks') {
      const taskIds = url.searchParams.getAll('taskId')
      if (runningRootRestoreProjectionOnly && sessionId === SESSION_A && taskIds.length > 0) {
        const method = route.request().method(), queryKeys = [...url.searchParams.keys()]
        if (url.searchParams.has('graphItemId')) {
          fixture.runningRootGraphTaskLookups.push({ method, queryKeys, taskIds,
            graphItemId: url.searchParams.get('graphItemId'), graphTurnId: url.searchParams.get('graphTurnId'),
            rootTaskId: url.searchParams.get('rootTaskId'), graphRevision: url.searchParams.get('graphRevision'),
            verificationSummaryVersion: url.searchParams.get('verificationSummaryVersion') })
          const exactGraphLookup = method === 'GET' && taskIds.join(',') === `${RUNNING_ROOT_TASK},${RUNNING_ROOT_CHILD_TASK}`
            && queryKeys.join(',') === 'taskId,taskId,graphItemId,graphTurnId,rootTaskId,graphRevision,verificationSummaryVersion'
            && url.searchParams.get('graphItemId') === RUNNING_ROOT_GRAPH_ITEM && url.searchParams.get('graphTurnId') === RUNNING_ROOT_TURN
            && url.searchParams.get('rootTaskId') === RUNNING_ROOT_TASK && url.searchParams.get('graphRevision') === '6'
            && url.searchParams.get('verificationSummaryVersion') === '2'
          return exactGraphLookup
            ? json(route, { tasks: [runningRootTask(), runningRootChildTask()], planLedger: runningRootPlanLedger(), page: { hasMore: false, nextCursor: null } })
            : json(route, { tasks: [], planLedger: null, page: { hasMore: false, nextCursor: null } })
        }
        const request = `${method} ${url.pathname}${url.search}`
        if (method === 'GET' && taskIds.length === 1 && taskIds[0] === RUNNING_ROOT_TASK && queryKeys.join(',') === 'taskId') {
          fixture.runningRootTaskLookupRequests.push(request)
          return json(route, { tasks: [runningRootTask()], page: { hasMore: false, nextCursor: null } })
        }
        fixture.runningRootUnexpectedTaskLookups.push(request)
        return json(route, { tasks: [], page: { hasMore: false, nextCursor: null } })
      }
      if (rootWaitTargetProjectionOnly && taskIds.length > 0) {
        const method = route.request().method()
        const queryKeys = [...url.searchParams.keys()]
        if (sessionId === SESSION_A && url.searchParams.has('graphItemId')) {
          fixture.rootWaitGraphTaskLookups.push({ method, queryKeys, taskIds,
            graphItemId: url.searchParams.get('graphItemId'), graphTurnId: url.searchParams.get('graphTurnId'),
            rootTaskId: url.searchParams.get('rootTaskId'), graphRevision: url.searchParams.get('graphRevision'),
            verificationSummaryVersion: url.searchParams.get('verificationSummaryVersion') })
          return json(route, { tasks: [], page: { hasMore: false, nextCursor: null } })
        }
        const request = `${method} ${url.pathname}${url.search}`
        const exactRootLookup = sessionId === SESSION_A && method === 'GET' && taskIds.length === 1 && taskIds[0] === ROOT_WAIT_TASK
          && queryKeys.join(',') === 'taskId'
        if (exactRootLookup) {
          fixture.rootTaskLookupRequests.push(request)
          return json(route, { tasks: [rootWaitTask(sessionId)], page: { hasMore: false, nextCursor: null } })
        }
        fixture.waitTargetLookupRequests.push(request)
        const exactTargetLookup = sessionId === SESSION_A && method === 'GET' && taskIds.length === 1 && taskIds[0] === WAIT_TARGET_TASK
          && queryKeys.join(',') === 'taskId'
        const target = exactTargetLookup ? [{
          id: WAIT_TARGET_TASK, sessionId, turnId: TURN_A, rootTaskId: ROOT_WAIT_TASK, parentTaskId: ROOT_WAIT_TASK,
          role: 'analyst', taskType: 'research', status: 'queued', goal: 'Inspect the awaited child', hasResult: false,
          attemptCount: 1, failureReason: null, createdAt: times.created, updatedAt: times.updated,
        }] : []
        return json(route, { tasks: target, page: { hasMore: false, nextCursor: null } })
      }
      fixture.taskHistoryRequests.push(`${url.pathname}${url.search}`)
      fixture.tasksQueryCount += 1
      const selected = sessionId === SESSION_A ? rootWaitRestoreEnabled ? 'waiting' : stageStatus() : 'completed'
      const rootWait = rootWaitRestoreEnabled && sessionId === SESSION_A
      const projectionOnlyRunningRoot = runningRootRestoreProjectionOnly && sessionId === SESSION_A
      const oldestHistoryRoot = { id: OLDEST_HISTORY_ROOT_TASK, sessionId, turnId: OLDEST_HISTORY_TURN,
        rootTaskId: OLDEST_HISTORY_ROOT_TASK, parentTaskId: null, role: 'orchestrator', taskType: 'root',
        status: 'completed', goal: 'Earlier completed work', hasResult: true, createdAt: '2026-08-01T10:00:00.000Z', updatedAt: '2026-08-01T10:01:00.000Z' }
      const tasks: Array<Record<string, unknown>> = rootWait
        ? rootWaitTargetProjectionOnly ? [oldestHistoryRoot] : [rootWaitTask(sessionId)]
        : projectionOnlyRunningRoot ? [oldestHistoryRoot]
        : [{ id: `task-${sessionId}`, sessionId, turnId: sessionId === SESSION_A ? TURN_A : TURN_B, parentTaskId: null, role: 'Scout', taskType: 'read', status: selected, goal: sessionId === SESSION_A ? 'Inspect saved roles' : 'B session evidence', hasResult: selected === 'completed' }]
      const selectedJobTaskGoal = selectedJobPendingWriter ? 'Prepare Systems Engineer at Fixture Systems' : 'Prepare the selected saved job'
      if (sessionId === SESSION_A && !rootWaitTargetProjectionOnly) tasks.push({ id: CHILD_TASK_A, sessionId, turnId: TURN_A, ...(waitDetailsEnabled ? { rootTaskId: rootWait ? ROOT_WAIT_TASK : `task-${SESSION_A}` } : {}), parentTaskId: rootWait ? ROOT_WAIT_TASK : `task-${SESSION_A}`, role: 'Scout', taskType: 'research', status: rootWait ? 'waiting' : childStatus(), goal: 'Check child evidence', hasResult: !rootWait && childStatus() === 'completed' })
      if (sessionId === SESSION_A && waitDetailsEnabled && !rootWaitTargetProjectionOnly) tasks.push({
        id: WAIT_TARGET_TASK, sessionId, turnId: TURN_A, rootTaskId: rootWait ? ROOT_WAIT_TASK : `task-${SESSION_A}`, parentTaskId: rootWait ? ROOT_WAIT_TASK : CHILD_TASK_A,
        role: 'analyst', taskType: 'research', status: 'queued', goal: 'Inspect the awaited child', hasResult: false,
      })
      if (projectionOnlyRunningRoot && runningRootStalePageRow) {
        const currentRoot = runningRootTask()
        tasks.push({ ...currentRoot, updatedAt: new Date(Date.parse(currentRoot.updatedAt) - 1000).toISOString() })
      }
      if (rootWaitTargetProjectionOnly && sessionId === SESSION_A) fixture.rootWaitPagedTaskIds.push(...tasks.map(task => String(task.id)))
      if (projectionOnlyRunningRoot) fixture.runningRootPagedTaskIds.push(...tasks.map(task => String(task.id)))
      if (sessionId === SESSION_A && selectedJobTurnGateRegression) {
        tasks.push({
          id: 'selected-job-plan-root', sessionId, turnId: SELECTED_JOB_TURN_A, rootTaskId: 'selected-job-plan-root', parentTaskId: null,
          role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Prepare Systems Engineer at Fixture Systems', hasResult: true,
        })
        tasks.push({
          id: 'writer-fixture-draft', sessionId, turnId: SELECTED_JOB_TURN_A, rootTaskId: 'selected-job-plan-root', parentTaskId: 'selected-job-plan-root',
          role: 'writer', taskType: 'cover_letter_draft', status: 'completed', goal: 'Prepare Systems Engineer at Fixture Systems', hasResult: true,
          artifactRef: { artifactId: 'fixture-cover-letter', version: 1, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` },
          updatedAt: times.updated,
        })
        if (fixture.selectedJobGraphEventSent) {
          tasks.push({
            id: 'selected-job-plan-root-next', sessionId, turnId: SELECTED_JOB_TURN_B, rootTaskId: 'selected-job-plan-root-next', parentTaskId: null,
            role: 'orchestrator', taskType: 'root', status: 'completed', goal: 'Prepare Principal Engineer at Northstar Robotics', hasResult: true,
          })
          tasks.push({
            id: 'writer-fixture-draft-next', sessionId, turnId: SELECTED_JOB_TURN_B, rootTaskId: 'selected-job-plan-root-next', parentTaskId: 'selected-job-plan-root-next',
            role: 'writer', taskType: 'cover_letter_draft', status: 'completed', goal: 'Prepare Principal Engineer at Northstar Robotics', hasResult: true,
            artifactRef: { artifactId: 'fixture-cover-letter-next', version: 1, contentHash: `sha256:${'c'.repeat(64)}`, sourceDigest: `sha256:${'d'.repeat(64)}` },
            updatedAt: times.updated,
          })
        }
      } else if (sessionId === SESSION_A && !rootWaitTargetProjectionOnly) {
        tasks.push({
          id: 'selected-job-plan-root', sessionId, turnId: 'fixture-preparation-turn', rootTaskId: 'selected-job-plan-root', parentTaskId: null,
          role: 'orchestrator', taskType: 'root', status: 'running', goal: selectedJobTaskGoal, hasResult: false,
        })
        tasks.push({
          id: 'writer-fixture-draft', sessionId, turnId: 'fixture-preparation-turn', rootTaskId: 'selected-job-plan-root', parentTaskId: 'selected-job-plan-root',
          role: 'writer', taskType: 'cover_letter_draft', status: fixture.selectedJobStarted && !selectedJobPendingWriter ? 'completed' : 'queued', goal: selectedJobTaskGoal, hasResult: fixture.selectedJobStarted && !selectedJobPendingWriter,
          ...(fixture.selectedJobStarted && !selectedJobPendingWriter ? { artifactRef: { artifactId: 'fixture-cover-letter', version: 1, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` } } : {}),
          updatedAt: times.updated,
        })
      }
      return json(route, { tasks, page: {
        hasMore: (rootWaitTargetProjectionOnly || projectionOnlyRunningRoot) && sessionId === SESSION_A,
        nextCursor: (rootWaitTargetProjectionOnly || projectionOnlyRunningRoot) && sessionId === SESSION_A ? historyCursor('tasks', oldestHistoryRoot) : null,
      } })
    }
    if (resource === 'timeline') {
      if (sessionId === SESSION_A && runningRootRestoreProjectionOnly) {
        const answeredQuestion = item(SESSION_A, RUNNING_ROOT_TURN, 'fixture-question-answered', '', {
          stepId: null, type: 'question', status: 'completed', revision: 2,
          content: { waitKind: 'question', questionId: 'fixture-question-answered', stage: 'analysis',
            question: 'Which city should I prioritize?', options: [], answerAvailable: true, pending: false },
        })
        const graphItem = item(SESSION_A, RUNNING_ROOT_TURN, RUNNING_ROOT_GRAPH_ITEM, RUNNING_ROOT_GOAL, {
          stepId: null, type: 'task_graph', taskId: RUNNING_ROOT_TASK, revision: 6,
          content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
            { key: 'scout', templateId: 'scout', goal: RUNNING_ROOT_GOAL, successCriteria: ['Collect current evidence'],
              dependsOn: [], depth: 1, taskId: RUNNING_ROOT_CHILD_TASK },
          ] },
        })
        return json(route, { items: [answeredQuestion, graphItem], approvalEvents: [] })
      }
      if (sessionId === SESSION_A && selectedJobPendingWriter) {
        const items = [
          item(SESSION_A, TURN_A, 'fixture-plan-a', 'Read the current session plan.', { type: 'plan', phase: 'commentary', content: { steps: [{ id: 'step-a', label: 'Inspect saved roles', status: 'queued' }] } }),
          item(SESSION_A, TURN_A, 'fixture-tool-a', 'Read the saved roles.', { type: 'tool_call', phase: 'commentary', content: { toolCallId: 'call-a', toolName: 'jobs.search', input: { scope: 'saved roles' } } }),
          item(SESSION_A, TURN_A, ITEM_A, 'The agent is executing the saved roles check.', { status: stageStatus() === 'completed' ? 'completed' : 'queued' }),
        ]
        if (fixture.selectedJobStarted) {
          items.push(item(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-selected-job-request', SELECTED_JOB_TEXT, {
            stepId: null, type: 'user_message', sequence: '99', content: { parts: [{ type: 'text', text: SELECTED_JOB_TEXT }] },
          }))
          items.push(item(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-selected-job-task-graph', 'Prepare Systems Engineer at Fixture Systems.', {
            stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root', revision: 4,
            content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
              { key: 'cover-letter', templateId: 'writer', goal: 'Prepare Systems Engineer at Fixture Systems', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft' },
            ] },
          }))
        }
        return json(route, { items, approvalEvents: [] })
      }
      if (sessionId === SESSION_A && selectedJobTurnGateRegression) {
        const items = [
          item(SESSION_A, TURN_A, 'fixture-plan-a', 'Read the current session plan.', { type: 'plan', phase: 'commentary', content: { steps: [{ id: 'step-a', label: 'Inspect saved roles', status: 'queued' }] } }),
          item(SESSION_A, TURN_A, 'fixture-tool-a', 'Read the saved roles.', { type: 'tool_call', phase: 'commentary', content: { toolCallId: 'call-a', toolName: 'jobs.search', input: { scope: 'saved roles' } } }),
          item(SESSION_A, TURN_A, ITEM_A, 'The agent is executing the saved roles check.', { status: stageStatus() === 'completed' ? 'completed' : 'queued' }),
          item(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-selected-job-request-first', SELECTED_JOB_TEXT, {
            stepId: null, type: 'user_message', sequence: '10', content: { parts: [{ type: 'text', text: SELECTED_JOB_TEXT }] },
          }),
          item(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-selected-job-task-graph-first', 'Prepare Systems Engineer at Fixture Systems.', {
            stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root', revision: 4,
            content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
              { key: 'cover-letter-first', templateId: 'writer', goal: 'Prepare Systems Engineer at Fixture Systems', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft' },
            ] },
          }),
        ]
        if (fixture.selectedJobGraphEventSent) items.push(item(SESSION_A, SELECTED_JOB_TURN_B, 'fixture-selected-job-task-graph-next', 'Prepare Principal Engineer at Northstar Robotics.', {
          stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root-next', revision: 5,
          content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
            { key: 'cover-letter-next', templateId: 'writer', goal: 'Prepare Principal Engineer at Northstar Robotics', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft-next' },
          ] },
        }))
        return json(route, { items, approvalEvents: [] })
      }
      return json(route, { items: sessionId === SESSION_A
        ? [
            item(SESSION_A, TURN_A, 'fixture-plan-a', 'Read the current session plan.', { type: 'plan', phase: 'commentary', content: { steps: [{ id: 'step-a', label: 'Inspect saved roles', status: 'queued' }] } }),
            item(SESSION_A, TURN_A, 'fixture-tool-a', 'Read the saved roles.', { type: 'tool_call', phase: 'commentary', content: { toolCallId: 'call-a', toolName: 'jobs.search', input: { scope: 'saved roles' } } }),
            item(SESSION_A, TURN_A, ITEM_A, 'The agent is executing the saved roles check.', { status: stageStatus() === 'completed' ? 'completed' : 'queued' }),
            item(SESSION_A, 'fixture-preparation-turn', 'fixture-selected-job-task-graph', 'Prepare the selected saved job.', {
              stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root', revision: 4,
              content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
                { key: 'cover-letter', templateId: 'writer', goal: 'Prepare the selected saved job', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft' },
              ] },
            }),
          ]
        : [item(SESSION_B, TURN_B, ITEM_B, 'B session evidence is isolated from session A.', { status: 'completed', phase: 'final_answer', completedAt: times.updated })],
        approvalEvents: sessionId === SESSION_A
          ? [event(SESSION_A, TURN_A, 'fixture-approval-requested', '0', 'approval.requested', { approvalId: APPROVAL_ID, action: 'submit_application', scopeHash: `sha256:${'a'.repeat(64)}`, revision: 1 }, { itemId: null, taskId: null, actor: 'orchestrator' })]
          : [],
      })
    }
    if (resource === 'events') {
      if (sessionId !== SESSION_A) {
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture B stream\n\n' })
      }
      if (waitDetailsEnabled && fixture.waitStartArmed && !fixture.waitStarted) {
        fixture.waitStartArmed = false
        fixture.waitStarted = true
        fixture.childTaskStarted = true
        const started = event(SESSION_A, TURN_A, 'fixture-event-wait-parent-started', nextEventSequence(), 'task.started', { status: 'running' }, { itemId: null, taskId: CHILD_TASK_A })
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(started)}\n\n` })
      }
      if (fixture.selectedJobDisconnectArmed) {
        const afterSequence = url.searchParams.get('afterSequence')
        fixture.selectedJobStreamSequences.push(afterSequence)
        if (fixture.selectedJobStreamSequences.length === 1) {
          fixture.selectedJobReconnectSequence = (BigInt(afterSequence ?? '0') + BigInt(1)).toString()
          const disconnectEvent = event(SESSION_A, TURN_A, 'fixture-selected-job-disconnect', fixture.selectedJobReconnectSequence, 'turn.started', { status: 'in_progress' }, { itemId: null })
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(disconnectEvent)}\n\n` })
        }
        if (fixture.selectedJobStreamSequences.length === 2) {
          fixture.selectedJobDisconnectArmed = false
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': selected-job stream reconnected\n\n' })
        }
      }
      if (selectedJobTurnGateRegression && fixture.selectedJobGraphReleaseArmed && !fixture.selectedJobGraphEventSent) {
        fixture.selectedJobGraphEventSent = true
        fixture.eventSequence = 101
        const graphItem = item(SESSION_A, SELECTED_JOB_TURN_B, 'fixture-selected-job-task-graph-next', 'Prepare Principal Engineer at Northstar Robotics.', {
          stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root-next', revision: 5,
          content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
            { key: 'cover-letter-next', templateId: 'writer', goal: 'Prepare Principal Engineer at Northstar Robotics', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft-next' },
          ] },
        })
        const graphEvent = event(SESSION_A, SELECTED_JOB_TURN_B, 'fixture-event-selected-job-task-graph-next', '101', 'item.started', { item: graphItem }, { itemId: graphItem.id, taskId: graphItem.taskId })
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(graphEvent)}\n\n` })
      }
      if (selectedJobPendingWriter && fixture.selectedJobStarted && !fixture.selectedJobPlanEventSent) {
        fixture.selectedJobPlanEventSent = true
        fixture.eventSequence = 100
        const graphItem = item(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-selected-job-task-graph', 'Prepare Systems Engineer at Fixture Systems.', {
          stepId: null, type: 'task_graph', taskId: 'selected-job-plan-root', revision: 4,
          content: { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
            { key: 'cover-letter', templateId: 'writer', goal: 'Prepare Systems Engineer at Fixture Systems', successCriteria: ['Save a reviewable draft'], dependsOn: [], depth: 1, taskId: 'writer-fixture-draft' },
          ] },
        })
        const graphEvent = event(SESSION_A, SELECTED_JOB_TURN_A, 'fixture-event-selected-job-task-graph', '100', 'item.started', { item: graphItem }, { itemId: graphItem.id, taskId: graphItem.taskId })
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(graphEvent)}\n\n` })
      }
      if (selectedJobTurnGateRegression && fixture.ordinaryChatRequests.length > 0 && !fixture.ordinaryChatEventSent) {
        fixture.ordinaryChatEventSent = true
        fixture.eventSequence = 103
        const chatItem = item(SESSION_A, ORDINARY_CHAT_TURN, 'fixture-ordinary-chat-message', 'Keep the current draft visible.', {
          stepId: null, type: 'user_message', sequence: '103', content: { parts: [{ type: 'text', text: 'Keep the current draft visible.' }] },
        })
        const chatEvent = event(SESSION_A, ORDINARY_CHAT_TURN, 'fixture-event-ordinary-chat-message', '103', 'item.started', { item: chatItem }, { itemId: chatItem.id })
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(chatEvent)}\n\n` })
      }
      if (!fixture.lifecycleStarted) {
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': waiting for lifecycle assertions\n\n' })
      }
      if (fixture.replayArmed) {
        const afterSequence = url.searchParams.get('afterSequence')
        fixture.replayRequestsAfterSequence.push(afterSequence)
        if (fixture.replayRequestsAfterSequence.length === 1) {
          fixture.replaySequence = (BigInt(afterSequence ?? '0') + BigInt(1)).toString()
          fixture.eventSequence = Number(fixture.replaySequence)
          fixture.replayEvent = event(SESSION_A, TURN_A, 'fixture-event-selected-tool-replay', fixture.replaySequence, 'item.delta', {
            text: 'Selected tool evidence survived the disconnect.',
            outputSummary: 'Selected tool evidence survived the disconnect.',
          }, {
            itemId: 'fixture-tool-a', kind: 'delta', baseRevision: 1, revision: 2,
          })
          // Ending this response closes the mocked SSE connection. The client must reconnect with the emitted sequence.
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(fixture.replayEvent)}\n\n` })
        }
        if (fixture.replayRequestsAfterSequence.length === 2) {
          if (!fixture.replayEvent) throw new Error('The replay fixture event was not initialized.')
          fixture.replayDuplicateSent = true
          fixture.replayArmed = false
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(fixture.replayEvent)}\n\n` })
        }
      }
      fixture.aStreamCount += 1
      const count = fixture.aStreamCount
      // Keep each lifecycle state visible long enough for the browser assertion to observe it.
      await new Promise(resolve => setTimeout(resolve, 1_000))
      const nextEvent = count === 1
        ? event(SESSION_A, TURN_A, 'fixture-event-running', nextEventSequence(), 'turn.started', { status: 'in_progress' }, { itemId: null })
        : count === 2
          ? event(SESSION_A, TURN_A, 'fixture-event-waiting', nextEventSequence(), 'step.started', { status: 'waiting_for_user' }, { itemId: null, taskId: `task-${SESSION_A}` })
          : count === 3
            ? event(SESSION_A, TURN_A, 'fixture-event-child-started', nextEventSequence(), 'task.started', { status: 'running' }, { itemId: null, taskId: CHILD_TASK_A })
            : count === 4
              ? event(SESSION_A, TURN_A, 'fixture-event-child-completed', nextEventSequence(), 'task.completed', { status: 'completed' }, { itemId: null, taskId: CHILD_TASK_A })
              : count === 5
                ? event(SESSION_A, TURN_A, 'fixture-event-completed', nextEventSequence(), 'turn.completed', { status: 'completed' }, { itemId: null })
                : event(SESSION_A, TURN_A, `fixture-event-late-${count}`, nextEventSequence(), 'item.delta', { text: 'A late old-session event must stay discarded.' }, { itemId: ITEM_A, kind: 'delta', baseRevision: 3, revision: 4 })
      if (count === 3) {
        fixture.tasksQueryCountAtStartEvent = fixture.tasksQueryCount
        fixture.childTaskStarted = true
        fixture.taskLifecycleConnections.push(count)
      } else if (count === 4) {
        fixture.tasksQueryCountAtCompletedEvent = fixture.tasksQueryCount
        fixture.childTaskCompleted = true
        fixture.taskLifecycleConnections.push(count)
      }
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: timeline\ndata: ${JSON.stringify(nextEvent)}\n\n` })
    }
    if (route.request().method() === 'PATCH') return json(route, {})
    return json(route, { session: { id: sessionId, goal: sessionId === SESSION_A ? 'Inspect saved roles' : 'B session evidence', status: sessionId === SESSION_A ? stageStatus() : 'completed', updatedAt: times.updated, tasks: [], approvals: [], applicationTasks: [], questions: [], artifacts: [], qualityScore: 100 } })
  })
  return fixture
}

async function showTaskDetails(page: Page, isZh: boolean) {
  const toggle = page.getByRole('button', { name: isZh ? /^任务与结果/ : /^Tasks & results/ })
  await expect(toggle).toBeVisible({ timeout: 20_000 })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('[data-agent-supervisor-panel]')).toBeVisible()
}

async function showConversation(page: Page, isZh: boolean) {
  const toggle = page.getByRole('button', { name: isZh ? /^任务与结果/ : /^Tasks & results/ })
  if (await toggle.getAttribute('aria-expanded') === 'true') {
    await page.getByRole('button', { name: isZh ? '返回对话' : 'Back to conversation', exact: true }).click()
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.agent-composer textarea')).toBeVisible()
}

async function selectConversation(page: Page, isZh: boolean, goal: string) {
  if ((await page.evaluate(() => window.innerWidth)) <= 900) {
    await page.getByRole('button', { name: isZh ? /^对话(?: ·|$)/ : /^Conversations(?: ·|$)/ }).click()
  }
  await page.locator('.agent-session-console').getByRole('button', { name: new RegExp(`^${goal}`) }).click()
}

test('continues Workbench Turn and Task history independently through their third page', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page)
  const isZh = testInfo.project.name.includes('zh')
  const firstTurn = { ...turn(SESSION_A, TURN_A, 'in_progress', STEP_A), goal: 'Original Objective' }
  const secondTurn = { ...turn(SESSION_A, 'history-turn-2', 'completed', null), goal: 'Second history turn', createdAt: times.updated }
  const thirdTurn = { ...turn(SESSION_A, 'history-turn-3', 'completed', null), goal: 'Third history turn', createdAt: '2026-09-07T10:02:00.000Z' }
  const rootId = 'history-root-task'
  const firstTask = { id: 'history-task-1', sessionId: SESSION_A, turnId: TURN_A, rootTaskId: rootId, parentTaskId: rootId,
    role: 'analyst', taskType: 'job_analysis', status: 'completed', goal: 'Original child task', hasResult: true, createdAt: times.created }
  const rootTask = { ...firstTask, id: rootId, parentTaskId: null, role: 'orchestrator', taskType: 'root', goal: 'Objective root' }
  const secondTask = { ...firstTask, id: 'history-task-2', goal: 'Second history task', createdAt: times.updated }
  const thirdTask = { ...firstTask, id: 'history-task-3', goal: 'Third history task', createdAt: thirdTurn.createdAt }
  const turnCursors = [historyCursor('turns', firstTurn), historyCursor('turns', secondTurn)]
  const taskCursors = [historyCursor('tasks', firstTask), historyCursor('tasks', secondTask)]
  const turnRequests: string[] = []
  const taskRequests: string[] = []
  const listingPath = '/api/agent/sessions/' + SESSION_A

  await page.route(url => url.searchParams.get('limit') === '100'
    && (url.pathname === listingPath + '/turns' || url.pathname === listingPath + '/tasks'), async route => {
    const url = new URL(route.request().url())
    const requested = url.searchParams.get('cursor')
    if (url.pathname.endsWith('/turns')) {
      if (!requested) return json(route, { turns: [firstTurn], page: { hasMore: true, nextCursor: turnCursors[0] },
        projection: { activeTurnId: firstTurn.id, activeTurn: firstTurn } })
      turnRequests.push(requested)
      if (requested === turnCursors[0]) return json(route, {
        turns: [{ ...firstTurn, goal: 'Conflicting Objective' }, secondTurn, { ...secondTurn }],
        page: { hasMore: true, nextCursor: turnCursors[1] },
      })
      if (requested === turnCursors[1]) return json(route, { turns: [thirdTurn], page: { hasMore: false, nextCursor: null } })
    } else {
      if (!requested) return json(route, { tasks: [rootTask, firstTask], page: { hasMore: true, nextCursor: taskCursors[0] } })
      taskRequests.push(requested)
      if (requested === taskCursors[0]) {
        if (taskRequests.length === 1) return json(route, { error: 'Temporary fixture failure' }, 503)
        return json(route, { tasks: [{ ...firstTask, goal: 'Conflicting child task' }, secondTask, { ...secondTask }],
          page: { hasMore: true, nextCursor: taskCursors[1] } })
      }
      if (requested === taskCursors[1]) return json(route, { tasks: [thirdTask], page: { hasMore: false, nextCursor: null } })
    }
    return json(route, { error: 'Unexpected history cursor' }, 400)
  })

  await page.goto('/agent-preview?supervisor=1&locale=' + (isZh ? 'zh' : 'en') + '&sessionId=' + SESSION_A)
  await showTaskDetails(page, isZh)
  const panel = page.locator('[data-agent-supervisor-panel]')
  const more = panel.getByRole('button', { name: isZh ? '加载更多记录' : 'Load more records' })
  const loadError = panel.getByText(isZh ? '无法加载更多监督记录。' : 'Could not load more supervisor records.', { exact: true })
  await more.click()
  await expect(panel.getByText('Second history turn', { exact: true })).toHaveCount(1)
  await expect(loadError).toBeVisible()
  expect(turnRequests).toEqual([turnCursors[0]])
  expect(taskRequests).toEqual([taskCursors[0]])

  await more.click()
  await expect(panel.getByText('Third history turn', { exact: true })).toBeVisible()
  await expect(panel.getByText('Second history task', { exact: true })).toHaveCount(1)
  await expect(loadError).toHaveCount(0)
  expect(turnRequests).toEqual(turnCursors)
  expect(taskRequests).toEqual([taskCursors[0], taskCursors[0]])

  await more.click()
  await expect(panel.getByText('Third history task', { exact: true })).toBeVisible()
  await expect(more).toHaveCount(0)
  await expect(panel.getByText('Original Objective', { exact: true })).toBeVisible()
  await expect(panel.getByText('Original child task', { exact: true })).toBeVisible()
  await expect(panel.getByText(/Conflicting Objective|Conflicting child task/)).toHaveCount(0)
  expect(turnRequests).toEqual(turnCursors)
  expect(taskRequests).toEqual([taskCursors[0], ...taskCursors])
  expect(fixture.approvalDecisions).toEqual([])

  const historicalTurn = panel.locator('[data-task-node-id="turn:history-turn-3"]')
  await historicalTurn.click()
  await expect(historicalTurn).toHaveAttribute('aria-current', 'true')
})

test('drops a held Workbench history response after switching sessions', async ({ page }, testInfo) => {
  await installSupervisorFixture(page)
  const isZh = testInfo.project.name.includes('zh')
  const firstA = turn(SESSION_A, TURN_A, 'in_progress', STEP_A)
  const firstB = turn(SESSION_B, TURN_B, 'completed', null)
  const lateA = { ...turn(SESSION_A, 'late-history-turn-a', 'completed', null), goal: 'Abandoned history row' }
  const nextB = { ...turn(SESSION_B, 'history-turn-b-2', 'completed', null), goal: 'Current history row' }
  const pathA = '/api/agent/sessions/' + SESSION_A + '/turns'
  const pathB = '/api/agent/sessions/' + SESSION_B + '/turns'
  const cursorA = historyCursor('turns', firstA), cursorB = historyCursor('turns', firstB)
  const requests: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  // Let the one fixture fetch deliver its late body even after the real request signal is aborted.
  await page.addInitScript(({ path, cursor }) => {
    const nativeFetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? new URL(input, window.location.href) : null
      if (url?.pathname === path && url.searchParams.get('cursor') === cursor) {
        init?.signal?.addEventListener('abort', () => { document.documentElement.dataset.historyFixtureAborted = 'true' })
        return nativeFetch(input, { ...init, signal: undefined })
      }
      return nativeFetch(input, init)
    }
  }, { path: pathA, cursor: cursorA })

  await page.route(url => url.pathname === pathA || url.pathname === pathB, async route => {
    const url = new URL(route.request().url())
    const requested = url.searchParams.get('cursor')
    const isA = url.pathname === pathA
    if (!requested) return json(route, { turns: [isA ? firstA : firstB],
      page: { hasMore: true, nextCursor: isA ? cursorA : cursorB } })
    requests.push(requested)
    if (isA && requested === cursorA) {
      await held
      return json(route, { turns: [lateA], page: { hasMore: false, nextCursor: null } })
    }
    if (!isA && requested === cursorB) return json(route, { turns: [nextB], page: { hasMore: false, nextCursor: null } })
    return json(route, { error: 'Unexpected session history cursor' }, 400)
  })

  try {
    await page.goto('/agent-preview?supervisor=1&locale=' + (isZh ? 'zh' : 'en') + '&sessionId=' + SESSION_A)
    await showTaskDetails(page, isZh)
    const panel = page.locator('[data-agent-supervisor-panel]')
    const more = panel.getByRole('button', { name: isZh ? '加载更多记录' : 'Load more records' })
    await more.click()
    await expect.poll(() => requests).toEqual([cursorA])
    if ((await page.evaluate(() => window.innerWidth)) <= 900) await showConversation(page, isZh)
    await selectConversation(page, isZh, 'B session evidence')
    await showTaskDetails(page, isZh)
    await expect(panel.locator('[data-task-node-id="turn:' + TURN_B + '"]')).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-history-fixture-aborted', 'true')
    const lateResponse = page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.pathname === pathA && url.searchParams.get('cursor') === cursorA && response.ok()
    })
    release()
    await (await lateResponse).finished()
    await expect(panel.getByText('Abandoned history row')).toHaveCount(0)
    await more.click()
    await expect(panel.getByText('Current history row')).toBeVisible()
    await expect(more).toHaveCount(0)
    expect(requests).toEqual([cursorA, cursorB])
  } finally {
    release()
  }
})

test('real page mounts the shared timeline, supervisor tree, and isolated session evidence', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page)
  const consoleErrors: string[] = []
  const submissionRequests: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (/^\/api\/jobs\/[^/]+\/apply$/.test(url.pathname)) submissionRequests.push(url.pathname)
  })
  page.on('pageerror', error => consoleErrors.push(`pageerror: ${error.stack ?? error.message}`))
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`)
  })
  const isZh = testInfo.project.name.includes('zh')
  await page.goto(`/agent-preview?supervisor=1&applicationReview=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)

  const supervisor = page.locator('[data-agent-supervisor-panel]')
  await expect(supervisor).toBeHidden()
  const liveStream = page.locator('.agent-live-stream-body')
  await expect(liveStream).toContainText(isZh ? '申请队列' : 'Application queue')
  await expect(liveStream).toContainText('Fixture Robotics')
  await expect(liveStream).toContainText('Backend Engineer')
  const reviewLetterButton = liveStream.getByRole('button', { name: isZh ? /查看求职信/ : /View cover letter/ })
  await expect(reviewLetterButton).toBeVisible()
  await reviewLetterButton.click()
  await expect(liveStream).toContainText('Fixture cover letter for review only. No application will be submitted.')
  const applyNowButton = liveStream.getByRole('button', { name: isZh ? /立即投递/ : /Apply now/ })
  await expect(applyNowButton).toBeVisible()
  await expect(applyNowButton).toBeEnabled()
  expect(submissionRequests).toEqual([])
  await expect(page.locator('[data-agent-harness-item="fixture-item-a"]')).toBeVisible()
  await expect(page.locator('[data-agent-harness-item="fixture-item-a"]')).toHaveCount(1)
  await showTaskDetails(page, isZh)
  const labels = isZh
    ? { queued: /排队任务/, running: /运行中/, waiting: /等待中/, done: /完成/, connection: /实时连接|正在重新连接/ }
    : { queued: /Queued Tasks/, running: /Running/, waiting: /Waiting/, done: /Done/, connection: /Live connection|Reconnecting/ }
  const taskNode = page.locator('[data-task-node-id="task:task-fixture-session-a"]')
  const childTaskNode = page.locator(`[data-task-node-id="task:${CHILD_TASK_A}"]`)
  const stepNode = supervisor.locator('[data-task-node-id="step:fixture-step-a"]')
  await expect(taskNode).toContainText(labels.queued)
  await expect(childTaskNode).toContainText(labels.queued)
  await expect(stepNode).toHaveCount(1)
  await expect(stepNode).toContainText(labels.queued)
  await expect(page.locator('[data-agent-supervisor-connection]')).toContainText(labels.connection)

  const approvalCard = page.locator('[data-agent-approval-ledger="true"]')
  await expect(approvalCard).toBeVisible()
  const approveButton = approvalCard.getByRole('button').first()
  await expect(approveButton).toBeEnabled()
  await approveButton.click()
  await expect(approveButton).toBeDisabled()
  await expect.poll(() => fixture.applicationActions.length).toBe(1)
  expect(fixture.approvalNonceReads).toEqual([{ sessionId: SESSION_A, approvalId: APPROVAL_ID }])
  expect(fixture.applicationActions[0]).toMatchObject({
    sessionId: SESSION_A,
    body: {
      type: 'approval_response', approvalId: APPROVAL_ID, decision: 'approved',
      expectedTurnId: TURN_A, expectedRevision: 1, receiptNonce: SUBMIT_RECEIPT_NONCE,
    },
    acknowledgement: { queued: true, taskId: SUBMIT_QUEUE_TASK_ID, duplicate: false },
  })
  expect(Object.keys(fixture.applicationActions[0]!.body).sort()).toEqual([
    'approvalId', 'decision', 'expectedRevision', 'expectedTurnId', 'receiptNonce', 'type',
  ])
  expect(fixture.approvalDecisions).toEqual([])

  await page.evaluate(() => fetch('/__agent_fixture__/lifecycle', { method: 'POST' }))

  await expect(taskNode).toContainText(labels.running, { timeout: 5_000 })
  await expect(stepNode).toContainText(labels.running, { timeout: 5_000 })
  await expect(taskNode).toContainText(labels.waiting, { timeout: 5_000 })
  await expect(stepNode).toContainText(labels.waiting, { timeout: 5_000 })
  await expect(childTaskNode).toContainText(labels.running, { timeout: 5_000 })
  await expect.poll(() => fixture.tasksQueryCount).toBeGreaterThan(fixture.tasksQueryCountAtStartEvent)
  await expect(childTaskNode).toContainText(labels.done, { timeout: 5_000 })
  await expect.poll(() => fixture.tasksQueryCount).toBeGreaterThan(fixture.tasksQueryCountAtCompletedEvent)
  expect(fixture.taskLifecycleConnections).toEqual([3, 4])
  await expect(taskNode).toContainText(labels.done, { timeout: 5_000 })
  await expect(page.locator('[data-agent-harness-item="fixture-item-a"]')).toContainText(labels.queued)

  if (testInfo.project.name === 'desktop-en' || testInfo.project.name === 'mobile-en') {
    const artifactDir = path.join(process.cwd(), 'apps', 'web', 'tests', 'e2e', '__artifacts__')
    await page.screenshot({ path: path.join(artifactDir, `agent-supervisor-${testInfo.project.name}-a.png`), fullPage: true })
  }

  const toolNode = page.locator('[data-task-node-id^="tool:"]').first()
  await toolNode.click()
  await expect(page.locator('[data-agent-supervisor-selection]')).toBeVisible()
  await expect(toolNode).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('[data-agent-supervisor-selection]')).toContainText('jobs.search')
  await showConversation(page, isZh)
  await expect(page.locator('[data-agent-harness-item="fixture-tool-a"]')).toBeVisible()
  await expect(page.locator('[data-agent-harness-item="fixture-tool-a"]')).toHaveCount(1)
  await page.evaluate(() => fetch('/__agent_fixture__/replay', { method: 'POST' }))
  await expect.poll(() => fixture.replayRequestsAfterSequence.length).toBe(2)
  expect(fixture.replayDuplicateSent).toBe(true)
  expect(fixture.replaySequence).not.toBeNull()
  expect(fixture.replayRequestsAfterSequence[1]).toBe(fixture.replaySequence)
  await showTaskDetails(page, isZh)
  await expect(page.locator('[data-agent-supervisor-connection]')).toContainText(labels.connection)
  await expect(childTaskNode).toContainText(labels.done)
  await expect(stepNode).toContainText(labels.running)
  await expect(page.locator('[data-agent-supervisor-selection]')).toBeVisible()
  await expect(page.locator('[data-agent-supervisor-selection]')).toContainText('jobs.search')
  await expect(page.locator('[data-agent-harness-item="fixture-tool-a"]')).toHaveCount(1)
  await expect(page.locator('[data-agent-harness-item="fixture-tool-a"]')).toContainText('Selected tool evidence survived the disconnect.')
  const timelineWidthWithDetails = await liveStream.evaluate(element => element.getBoundingClientRect().width)
  await showConversation(page, isZh)
  if ((await page.evaluate(() => window.innerWidth)) > 900) {
    await expect.poll(() => liveStream.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(timelineWidthWithDetails)
  }
  await expect(page.getByRole('button', { name: isZh ? /^任务与结果/ : /^Tasks & results/ })).toBeFocused()
  await expect.poll(async () => page.evaluate(() => {
    const item = document.querySelector<HTMLElement>('[data-agent-harness-item="fixture-tool-a"]')
    const streamBody = document.querySelector<HTMLElement>('.agent-live-stream-body')
    if (!item || !streamBody) return false
    const itemRect = item.getBoundingClientRect()
    const streamRect = streamBody.getBoundingClientRect()
    if (itemRect.height <= streamRect.height) return itemRect.top >= streamRect.top && itemRect.bottom <= streamRect.bottom
    // A result taller than a short mobile pane must still be centered for reading.
    const itemCenter = (itemRect.top + itemRect.bottom) / 2
    return itemCenter >= streamRect.top && itemCenter <= streamRect.bottom
  })).toBe(true)

  await selectConversation(page, isZh, 'B session evidence')
  await expect(page.locator('[data-agent-harness-item="fixture-item-b"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-agent-harness-item="fixture-item-a"]')).toHaveCount(0)
  await expect(page.locator('.agent-composer textarea')).toBeVisible()
  const mobileLayout = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[data-agent-supervisor-panel]')?.getBoundingClientRect()
    const composer = document.querySelector<HTMLTextAreaElement>('.agent-composer textarea')?.getBoundingClientRect()
    return { panelHeight: panel?.height ?? 0, composerHeight: composer?.height ?? 0, viewportHeight: window.innerHeight }
  })
  if ((await page.evaluate(() => window.innerWidth)) <= 900) {
    expect(mobileLayout.composerHeight).toBeGreaterThan(40)
    expect(mobileLayout.panelHeight).toBe(0)
    const composer = page.locator('.agent-composer textarea')
    await composer.fill('Keep this unsent draft when viewing task details.')
    await showTaskDetails(page, isZh)
    await expect(composer).toBeHidden()
    const detailsBox = await page.locator('#agent-workspace-details').boundingBox()
    expect(detailsBox).not.toBeNull()
    expect(detailsBox!.height).toBeGreaterThan(40)
    expect(detailsBox!.y + detailsBox!.height).toBeLessThanOrEqual(mobileLayout.viewportHeight)
    await showConversation(page, isZh)
    await expect(composer).toHaveValue('Keep this unsent draft when viewing task details.')
    await composer.clear()
  }
  await expect(page.locator('body')).not.toContainText('A late old-session event must stay discarded')
  expect(submissionRequests).toEqual([])

  const artifactDir = path.join(process.cwd(), 'apps', 'web', 'tests', 'e2e', '__artifacts__')
  if (testInfo.project.name === 'desktop-en' || testInfo.project.name === 'mobile-en') {
    await page.screenshot({ path: path.join(artifactDir, `agent-supervisor-${testInfo.project.name}.png`), fullPage: true })
  }

  await page.evaluate(() => fetch('/__agent_fixture__/retryable', { method: 'POST' }))
  await selectConversation(page, isZh, 'Inspect saved roles')
  await showTaskDetails(page, isZh)
  const retryableTurn = page.locator(`[data-task-node-id="turn:${TURN_A}"]`)
  await expect(retryableTurn).toBeVisible({ timeout: 20_000 })
  await retryableTurn.click()
  const retryPanel = page.locator('[data-agent-turn-retry="true"]')
  await expect(retryPanel).toBeVisible()
  const retryButton = retryPanel.getByRole('button', { name: isZh ? '重试' : 'Retry' })
  await expect(retryButton).toBeEnabled()
  await retryButton.click()
  await expect.poll(() => fixture.retryRequests.length).toBe(1)
  expect(fixture.retryRequests[0]).toMatchObject({
    sessionId: SESSION_A,
    turnId: TURN_A,
    body: { expectedRevision: 1, clientMessageId: expect.any(String) },
  })
  expect(fixture.retryRequests[0]?.idempotencyKey).toBe(fixture.retryRequests[0]?.body.clientMessageId)
  expect(fixture.retryRequests[0]?.idempotencyKey).toMatch(/^agent-turn-retry-/)
  await expect(retryPanel.locator('[data-agent-turn-retry-status="accepted"]')).toBeVisible()
  expect(submissionRequests).toEqual([])
  expect(consoleErrors).toEqual([])
})

test('selected-job preparation sends typed scope and restores the persisted draft after stream reconnect', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, true)
  const isZh = testInfo.project.name.includes('zh')
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const preparation = page.locator('[data-selected-job-preparation="true"]')
  await expect(preparation).toBeVisible({ timeout: 20_000 })
  await preparation.getByLabel(isZh ? '已保存的职位' : 'Saved job').selectOption('fixture-selected-job')
  await preparation.getByRole('button', { name: isZh ? '准备草稿' : 'Prepare draft' }).click()
  await expect.poll(() => fixture.selectedJobRequests.length).toBe(1)
  const command = fixture.selectedJobRequests[0]
  expect(command).toMatchObject({ delivery: 'follow_up', selectedJobPreparation: { jobId: 'fixture-selected-job' } })
  expect(command?.content).toEqual([{ type: 'text', text: 'Prepare a cover letter draft for the selected job.' }])
  expect(JSON.stringify(command?.content)).not.toContain('fixture-selected-job')

  const draft = page.locator('[data-selected-job-draft="true"]')
  await expect(draft).toBeVisible({ timeout: 10_000 })
  await expect(draft).toHaveAttribute('aria-label', 'Systems Engineer · Fixture Systems v1')
  await expect(draft).toContainText('Persisted cover-letter fixture body.')
  await expect(draft).toContainText('persona:fixture-fact')
  await expect(draft).toContainText('job:fixture-selected-job')
  await expect(draft).toContainText('resume:fixture-fact')
  await expect(draft).toContainText(isZh ? '通过' : 'passed')
  await expect(draft).toHaveAttribute('data-draft-version', '1')
  await expect(draft).toContainText('unsupported_claim')
  await expect(draft).toContainText('Confirm this claim against your resume.')
  await expect(draft.locator('[data-draft-source-evidence="current"]')).toContainText(isZh ? '来源版本与草稿一致。' : 'References match the current source versions.')
  const jobEvidence = draft.locator('[data-source-evidence-item="job:fixture-selected-job"]')
  await expect(jobEvidence).toContainText(isZh ? '职位 · Job description' : 'Job · Job description')
  await expect(jobEvidence).toContainText('Build reliable cloud systems with TypeScript.')
  await expect(draft.locator('[data-source-evidence-item="resume:fixture-fact"]')).toContainText('Delivered production services using TypeScript.')

  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  await expect(plan).toBeVisible({ timeout: 10_000 })
  await expect(plan).toHaveAttribute('data-agent-task-graph-session', SESSION_A)
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', '4')
  await expect(plan).toContainText('Prepare the selected saved job')
  await expect(plan.locator('ol li').first()).toContainText(isZh ? '已完成' : 'Completed')
  const planBeforeReconnect = await plan.evaluate(element => ({
    session: element.getAttribute('data-agent-task-graph-session'),
    revision: element.getAttribute('data-agent-task-graph-revision'),
    text: element.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  }))

  await page.evaluate(async () => {
    const response = await fetch('/__agent_fixture__/selected-job-disconnect', { method: 'POST' })
    if (!response.ok) throw new Error('Could not arm the selected-job stream disconnect fixture.')
  })
  await expect.poll(() => fixture.selectedJobStreamSequences.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  expect(fixture.selectedJobReconnectSequence).not.toBeNull()
  expect(fixture.selectedJobStreamSequences[1]).toBe(fixture.selectedJobReconnectSequence)

  await expect(draft).toBeVisible()
  await expect(draft).toContainText('Persisted cover-letter fixture body.')
  await expect(draft).toHaveAttribute('aria-label', 'Systems Engineer · Fixture Systems v1')
  await expect(draft).toContainText('persona:fixture-fact')
  await expect(draft).toContainText('job:fixture-selected-job')
  await expect(draft).toContainText('resume:fixture-fact')
  await expect(draft).toHaveAttribute('data-draft-version', '1')
  await expect(draft).toContainText('unsupported_claim')
  await expect(draft).toContainText('Confirm this claim against your resume.')
  await expect(plan).toBeVisible()
  await expect(plan.locator('ol li').first()).toContainText(isZh ? '已完成' : 'Completed')
  expect(await plan.evaluate(element => ({
    session: element.getAttribute('data-agent-task-graph-session'),
    revision: element.getAttribute('data-agent-task-graph-revision'),
    text: element.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  }))).toEqual(planBeforeReconnect)

  // A full page refresh must rebuild the same Workbench view from persisted
  // session/task/artifact reads, rather than relying on the pre-disconnect UI.
  await page.reload()
  await showTaskDetails(page, isZh)
  await expect(page.locator('[data-selected-job-draft="true"]')).toBeVisible({ timeout: 20_000 })
  const restoredDraft = page.locator('[data-selected-job-draft="true"]')
  await expect(restoredDraft).toHaveAttribute('aria-label', 'Systems Engineer · Fixture Systems v1')
  await expect(restoredDraft).toContainText('Persisted cover-letter fixture body.')
  await expect(restoredDraft).toContainText('persona:fixture-fact')
  await expect(restoredDraft).toContainText('job:fixture-selected-job')
  await expect(restoredDraft).toContainText('resume:fixture-fact')
  await expect(restoredDraft).toContainText(isZh ? '通过' : 'passed')
  await expect(restoredDraft).toContainText('unsupported_claim')
  await expect(restoredDraft.locator('[data-source-evidence-item="persona:fixture-fact"]')).toContainText('Led backend reliability work.')
  const restoredPlan = page.locator('[data-agent-task-graph-plan="true"]')
  await expect(restoredPlan).toBeVisible({ timeout: 10_000 })
  expect(await restoredPlan.evaluate(element => ({
    session: element.getAttribute('data-agent-task-graph-session'),
    revision: element.getAttribute('data-agent-task-graph-revision'),
    text: element.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  }))).toEqual(planBeforeReconnect)

  await selectConversation(page, isZh, 'B session evidence')
  await expect(page.locator('[data-selected-job-draft="true"]')).toHaveCount(0, { timeout: 10_000 })
  await expect(page.locator('body')).not.toContainText('Persisted cover-letter fixture body.')
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toHaveCount(0)
})

test('historical selected-job artifact warns, hides source text, and drops its prior passing review', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, true, false, false, true)
  const isZh = testInfo.project.name.includes('zh')
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const preparation = page.locator('[data-selected-job-preparation="true"]')
  await expect(preparation).toBeVisible({ timeout: 20_000 })
  await preparation.getByLabel(isZh ? '已保存的职位' : 'Saved job').selectOption('fixture-selected-job')
  await preparation.getByRole('button', { name: isZh ? '准备草稿' : 'Prepare draft' }).click()
  await expect.poll(() => fixture.selectedJobRequests.length).toBe(1)

  const draft = page.locator('[data-selected-job-draft="true"]')
  await expect(draft).toBeVisible({ timeout: 10_000 })
  await expect(draft.locator('[data-draft-version-state="historical"]')).toContainText(
    isZh ? '此版本不是已确认的当前草稿；此前的审核结果已过期。' : 'This is not the confirmed current draft; any prior review is stale.',
  )
  const sourceEvidence = draft.locator('[data-draft-source-evidence="stale"]')
  await expect(sourceEvidence).toContainText(
    isZh ? '来源内容已变化；为避免误导，来源文本已隐藏。' : 'Sources changed after this draft; source text is hidden.',
  )
  await expect(sourceEvidence.locator('[data-source-evidence-item]')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('PRIVATE_HISTORICAL_SOURCE_SHOULD_NOT_RENDER')
  await expect(draft).toContainText(isZh ? '审核: 已过期' : 'Review: stale')
  await expect(draft).not.toContainText(isZh ? '通过' : 'passed')
  await expect(draft).not.toContainText('Confirm this claim against your resume.')
})

test('refresh restores the selected saved job and its graph before the Writer artifact exists without leaking across sessions', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, true, false, true)
  const isZh = testInfo.project.name.includes('zh')
  await page.goto('/agent-preview?supervisor=1&locale=' + (isZh ? 'zh' : 'en') + '&sessionId=' + SESSION_A)
  await showTaskDetails(page, isZh)

  const preparation = page.locator('[data-selected-job-preparation="true"]')
  const savedJob = preparation.getByLabel(isZh ? '已保存的职位' : 'Saved job')
  await expect(preparation).toBeVisible({ timeout: 20_000 })
  await savedJob.selectOption('fixture-selected-job')
  await expect.poll(() => fixture.selectedJobListResponses.length).toBeGreaterThan(0)
  expect(fixture.selectedJobListResponses[0]).toContain('fixture-selected-job')
  await preparation.getByRole('button', { name: isZh ? '准备草稿' : 'Prepare draft' }).click()
  await expect.poll(() => fixture.selectedJobRequests.length).toBe(1)
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toContainText('Prepare Systems Engineer at Fixture Systems')
  await expect(page.locator('[data-selected-job-draft="true"]')).toHaveCount(0)

  await page.reload()
  await showTaskDetails(page, isZh)
  await expect.poll(() => fixture.selectedJobDetailRequests.length, { timeout: 20_000 }).toBe(1)
  expect(fixture.selectedJobDetailRequests).toEqual(['/api/jobs/fixture-selected-job'])
  await expect.poll(() => fixture.selectedJobListResponses.length).toBeGreaterThan(1)
  expect(fixture.selectedJobListResponses[fixture.selectedJobListResponses.length - 1]).not.toContain('fixture-selected-job')
  const restoredPreparation = page.locator('[data-selected-job-preparation="true"]')
  const restoredSavedJob = restoredPreparation.getByLabel(isZh ? '已保存的职位' : 'Saved job')
  await expect(restoredSavedJob).toHaveValue('fixture-selected-job', { timeout: 20_000 })
  await expect(restoredSavedJob.locator('option:checked')).toContainText('Fixture Systems · Systems Engineer')
  const restoredPlan = page.locator('[data-agent-task-graph-plan="true"]')
  await expect(restoredPlan).toBeVisible({ timeout: 10_000 })
  await expect(restoredPlan).toContainText('Prepare Systems Engineer at Fixture Systems')
  await expect(page.locator('[data-selected-job-draft="true"]')).toHaveCount(0)

  await selectConversation(page, isZh, 'B session evidence')
  await expect(restoredSavedJob).toHaveValue('', { timeout: 10_000 })
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toHaveCount(0)
  await expect(page.locator('[data-selected-job-draft="true"]')).toHaveCount(0)

  await selectConversation(page, isZh, 'Inspect saved roles')
  await showTaskDetails(page, isZh)
  await expect(page.locator('[data-selected-job-preparation="true"]').getByLabel(isZh ? '已保存的职位' : 'Saved job')).toHaveValue('fixture-selected-job', { timeout: 10_000 })
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toContainText('Prepare Systems Engineer at Fixture Systems')
})

test('selected Writer disclosure loads its exact version lazily and fences a late response after switching tasks', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, true, true)
  const isZh = testInfo.project.name.includes('zh')
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)
  await expect(page.locator('[data-selected-job-draft="true"]')).toContainText('Persisted cover-letter fixture body.', { timeout: 20_000 })

  const artifactRequests: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname.includes('/artifacts/')) artifactRequests.push(url.href)
  })
  const initialRequestCount = artifactRequests.length
  const firstWriter = page.locator('[data-task-node-id="task:writer-fixture-draft"]')
  await expect(firstWriter).toBeVisible()
  await firstWriter.click()
  const selection = page.locator('[data-agent-supervisor-selection]')
  const disclosure = selection.locator('[data-selected-worker-draft-disclosure="true"]')
  const openLabel = isZh ? '打开已保存草稿' : 'Open saved draft'
  await expect(disclosure.getByRole('button', { name: openLabel })).toBeVisible()
  await expect(disclosure.locator('[data-selected-job-draft="true"]')).toHaveCount(0)
  expect(artifactRequests).toHaveLength(initialRequestCount)

  let resolveHeldResponse!: () => void
  let markRequestHeld!: () => void
  let finishHeldRoute!: () => void
  const heldResponse = new Promise<void>(resolve => { resolveHeldResponse = resolve })
  const requestHeld = new Promise<void>(resolve => { markRequestHeld = resolve })
  const heldRouteFinished = new Promise<void>(resolve => { finishHeldRoute = resolve })
  await page.route(/\/api\/agent\/sessions\/fixture-session-a\/artifacts\/fixture-cover-letter\/versions\/1\?/, async route => {
    markRequestHeld()
    await heldResponse
    try { await route.fallback() } catch { /* The browser may have aborted after the selected task changed. */ }
    finishHeldRoute()
  })

  await disclosure.getByRole('button', { name: openLabel }).click()
  await requestHeld
  const firstWorkerRequest = new URL(artifactRequests[artifactRequests.length - 1]!)
  expect(firstWorkerRequest.pathname).toBe('/api/agent/sessions/fixture-session-a/artifacts/fixture-cover-letter/versions/1')
  expect(firstWorkerRequest.searchParams.get('contentHash')).toBe(`sha256:${'a'.repeat(64)}`)
  expect(firstWorkerRequest.searchParams.get('sourceDigest')).toBe(`sha256:${'b'.repeat(64)}`)

  await page.evaluate(async () => {
    const response = await fetch('/__agent_fixture__/selected-job-graph', { method: 'POST' })
    if (!response.ok) throw new Error('Could not release the second selected-job TaskGraph fixture.')
  })
  await expect.poll(() => fixture.selectedJobGraphEventSent, { timeout: 10_000 }).toBe(true)
  const nextWriter = page.locator('[data-task-node-id="task:writer-fixture-draft-next"]')
  await expect(nextWriter).toBeVisible({ timeout: 10_000 })
  await nextWriter.click()
  const nextDisclosure = page.locator('[data-agent-supervisor-selection] [data-selected-worker-draft-disclosure="true"]')
  await expect(nextDisclosure.getByRole('button', { name: openLabel })).toBeVisible()
  await expect(nextDisclosure.locator('[data-selected-job-draft="true"]')).toHaveCount(0)

  resolveHeldResponse()
  await heldRouteFinished
  await expect(nextDisclosure.locator('[data-selected-job-draft="true"]')).toHaveCount(0)
  await expect(nextDisclosure).not.toContainText('Persisted cover-letter fixture body.')

  const requestsBeforeNextOpen = artifactRequests.length
  await nextDisclosure.getByRole('button', { name: openLabel }).click()
  const nextDraft = nextDisclosure.locator('[data-selected-job-draft="true"]')
  await expect(nextDraft).toContainText('Second selected-job cover-letter fixture body.', { timeout: 10_000 })
  const nextWorkerRequest = artifactRequests.slice(requestsBeforeNextOpen).map(value => new URL(value))
    .find(url => url.pathname === '/api/agent/sessions/fixture-session-a/artifacts/fixture-cover-letter-next/versions/1')
  expect(nextWorkerRequest?.searchParams.get('contentHash')).toBe(`sha256:${'c'.repeat(64)}`)
  expect(nextWorkerRequest?.searchParams.get('sourceDigest')).toBe(`sha256:${'d'.repeat(64)}`)
  await nextDisclosure.getByRole('button', { name: isZh ? '收起已保存草稿' : 'Close saved draft' }).click()
  await expect(nextDisclosure.locator('[data-selected-job-draft="true"]')).toHaveCount(0)
})

test('a newer selected-job Turn hides the prior plan and draft until its graph arrives, while ordinary chat keeps them visible', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, true, true)
  const isZh = testInfo.project.name.includes('zh')
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const preparation = page.locator('[data-selected-job-preparation="true"]')
  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  const draft = page.locator('[data-selected-job-draft="true"]')
  await expect(preparation).toBeVisible({ timeout: 20_000 })
  await expect(plan).toBeVisible({ timeout: 10_000 })
  await expect(plan).toContainText('Prepare Systems Engineer at Fixture Systems')
  await expect(draft).toBeVisible({ timeout: 10_000 })
  await expect(draft).toHaveAttribute('aria-label', 'Systems Engineer · Fixture Systems v1')
  await expect(draft).toContainText('Persisted cover-letter fixture body.')

  await preparation.getByLabel(isZh ? '已保存的职位' : 'Saved job').selectOption('fixture-selected-job-next')
  await preparation.getByRole('button', { name: isZh ? '准备草稿' : 'Prepare draft' }).click()
  await expect.poll(() => fixture.selectedJobRequests.length).toBe(1)
  expect(fixture.selectedJobRequests[0]).toMatchObject({
    delivery: 'follow_up',
    selectedJobPreparation: { jobId: 'fixture-selected-job-next' },
  })
  await expect(preparation.getByRole('status')).toBeVisible()
  await expect(plan).toHaveCount(0)
  await expect(draft).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('Persisted cover-letter fixture body.')

  await page.evaluate(async () => {
    const response = await fetch('/__agent_fixture__/selected-job-graph', { method: 'POST' })
    if (!response.ok) throw new Error('Could not release the second selected-job TaskGraph fixture.')
  })
  await expect.poll(() => fixture.selectedJobGraphEventSent, { timeout: 10_000 }).toBe(true)
  await expect(plan).toBeVisible({ timeout: 10_000 })
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', '5')
  await expect(plan).toContainText('Prepare Principal Engineer at Northstar Robotics')
  await expect(draft).toBeVisible({ timeout: 10_000 })
  await expect(draft).toHaveAttribute('aria-label', 'Principal Engineer · Northstar Robotics v1')
  await expect(draft).toContainText('Second selected-job cover-letter fixture body.')
  await expect(draft).toContainText('job:fixture-selected-job-next')
  await expect(draft.locator('[data-draft-source-evidence="current"]')).toContainText(isZh ? '来源版本与草稿一致。' : 'References match the current source versions.')
  await expect(draft.locator('[data-source-evidence-item="job:fixture-selected-job-next"]')).toContainText('Build principal robotics systems.')
  await expect(page.locator('body')).not.toContainText('Persisted cover-letter fixture body.')

  await showConversation(page, isZh)
  const composer = page.locator('.agent-composer textarea')
  await expect(composer).toBeVisible()
  await composer.fill('Keep the current draft visible.')
  await composer.press('Enter')
  await expect.poll(() => fixture.ordinaryChatRequests.length).toBe(1)
  expect(fixture.ordinaryChatRequests[0]?.content).toEqual([{ type: 'text', text: 'Keep the current draft visible.' }])
  await expect.poll(() => fixture.ordinaryChatEventSent, { timeout: 10_000 }).toBe(true)
  await showTaskDetails(page, isZh)
  await expect(plan).toBeVisible()
  await expect(plan).toContainText('Prepare Principal Engineer at Northstar Robotics')
  await expect(draft).toBeVisible()
  await expect(draft).toHaveAttribute('aria-label', 'Principal Engineer · Northstar Robotics v1')
  await expect(draft).toContainText('Second selected-job cover-letter fixture body.')
})

test('durable child wait details revalidate in the mounted mocked supervisor fixture', async ({ page }, testInfo) => {
  // This fixture mocks /api/auth/session and all session routes; it covers browser wiring, not authenticated PostgreSQL evidence.
  const fixture = await installSupervisorFixture(page, false, false, false, false, true)
  await page.clock.install({ time: new Date('2026-10-27T11:59:00.000Z') })
  await page.addInitScript(() => {
    let hidden = false
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    Object.assign(window, { __setWaitHidden: (value: boolean) => {
      hidden = value
      document.dispatchEvent(new Event('visibilitychange'))
    } })
  })
  const isZh = testInfo.project.name.includes('zh')
  const copy = isZh
    ? { any: '任一子任务', empty: '当前没有等待中的子任务。', matched: '尚未匹配', waitDeadline: '等待截止时间', taskDeadline: '任务总截止时间', due: '任务总截止时间已到', select: '选择analyst' }
    : { any: 'Any child', empty: 'No current child wait.', matched: 'Not matched', waitDeadline: 'Wait deadline', taskDeadline: 'Task deadline', due: 'Task deadline reached', select: 'Select analyst' }
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const parentNode = page.locator(`[data-task-node-id="task:${CHILD_TASK_A}"]`)
  await expect(parentNode).toBeVisible({ timeout: 20_000 })
  await parentNode.click()
  const waitCard = page.locator('[data-agent-task-wait-details="true"]')
  await expect(waitCard).toContainText(copy.empty)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')
  await expect.poll(() => fixture.waitParentIds.filter(id => id === CHILD_TASK_A).length).toBeGreaterThanOrEqual(1)

  await page.evaluate(async () => { await fetch('/__agent_fixture__/wait-hold', { method: 'POST' }) })
  await page.evaluate(async () => {
    const now = Date.now()
    const deadlineAt = new Date(now + 10_000).toISOString()
    const parentDeadlineAt = new Date(now + 5_000).toISOString()
    const response = await fetch('/__agent_fixture__/wait-start', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deadlineAt, parentDeadlineAt }),
    })
    if (!response.ok) throw new Error('Could not arm the delayed child-wait fixture.')
  })
  await expect(parentNode).toContainText(isZh ? '运行中' : 'Running', { timeout: 10_000 })
  await expect.poll(() => fixture.waitRequestHeld, { timeout: 10_000 }).toBe(true)
  const heldRequestCount = fixture.waitQueryCount
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.clock.fastForward(0)
  expect(fixture.waitQueryCount).toBe(heldRequestCount)
  expect(fixture.activeWaitRequests).toBe(1)
  fixture.releaseWaitRequest?.()
  await expect.poll(() => fixture.waitRegistrationRetryServed, { timeout: 10_000 }).toBe(true)
  await expect(waitCard).toContainText(copy.any)
  await expect(waitCard).toContainText(copy.matched)
  await expect(waitCard).toContainText(copy.waitDeadline)
  await expect(waitCard).toContainText(copy.taskDeadline)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')
  expect(fixture.maxActiveWaitRequests).toBe(1)

  const clockNow = await page.evaluate(() => Date.now())
  // pauseAt advances to its target asynchronously; give the live page clock a
  // small lead so the target is still in the future when Playwright applies it.
  await page.clock.pauseAt(clockNow + 1_000)
  const beforeDeadline = fixture.waitQueryCount
  await page.clock.fastForward(5_000)
  await expect(waitCard).toContainText(copy.due)
  await expect.poll(() => fixture.waitQueryCount).toBe(beforeDeadline + 1)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')

  const beforePoll = fixture.waitQueryCount
  await page.clock.fastForward(29_999)
  expect(fixture.waitQueryCount).toBe(beforePoll)
  await page.clock.fastForward(1)
  await expect.poll(() => fixture.waitQueryCount).toBe(beforePoll + 1)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')

  await page.evaluate(() => (window as Window & { __setWaitHidden?: (value: boolean) => void }).__setWaitHidden?.(true))
  const whileHidden = fixture.waitQueryCount
  await page.clock.fastForward(60_000)
  expect(fixture.waitQueryCount).toBe(whileHidden)
  await page.evaluate(() => (window as Window & { __setWaitHidden?: (value: boolean) => void }).__setWaitHidden?.(false))
  await page.clock.fastForward(0)
  await expect.poll(() => fixture.waitQueryCount).toBe(whileHidden + 1)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')

  await waitCard.getByRole('button', { name: copy.select }).click()
  const targetNode = page.locator(`[data-task-node-id="task:${WAIT_TARGET_TASK}"]`)
  await expect(targetNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.empty)
  await expect(waitCard).toHaveAttribute('data-wait-loading', 'false')
  expect(fixture.waitParentIds.at(-1)).toBe(WAIT_TARGET_TASK)
  await expect(waitCard).not.toContainText(copy.any)
  const afterSelection = fixture.waitParentIds.length
  await page.clock.fastForward(30_000)
  await expect.poll(() => fixture.waitQueryCount).toBeGreaterThan(afterSelection)
  expect(fixture.waitParentIds.slice(afterSelection).every(id => id === WAIT_TARGET_TASK)).toBe(true)
})

test('restores the current Root wait after reload while preserving manual selection and current navigation', async ({ page }, testInfo) => {
  // This mounted browser fixture mocks auth and session routes; the owner-authenticated route itself is covered separately.
  const fixture = await installSupervisorFixture(page, false, false, false, false, true, true)
  const isZh = testInfo.project.name.includes('zh')
  const copy = isZh
    ? { any: '任一子任务', select: '选择analyst', returnToCurrent: '返回当前计划' }
    : { any: 'Any child', select: 'Select analyst', returnToCurrent: 'Return to current plan' }
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const rootNode = page.locator(`[data-task-node-id="task:${ROOT_WAIT_TASK}"]`)
  const childNode = page.locator(`[data-task-node-id="task:${CHILD_TASK_A}"]`)
  const waitCard = page.locator('[data-agent-task-wait-details="true"]')
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.any)
  await expect.poll(() => fixture.waitParentIds.filter(id => id === ROOT_WAIT_TASK).length).toBeGreaterThanOrEqual(1)

  await childNode.click()
  await expect(childNode).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: copy.returnToCurrent })).toBeVisible()
  await page.getByRole('button', { name: copy.returnToCurrent }).click()
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.any)

  const rootReadsBeforeReload = fixture.waitParentIds.filter(id => id === ROOT_WAIT_TASK).length
  await page.reload()
  await showTaskDetails(page, isZh)
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.any)
  await expect.poll(() => fixture.waitParentIds.filter(id => id === ROOT_WAIT_TASK).length).toBeGreaterThan(rootReadsBeforeReload)

  await waitCard.getByRole('button', { name: copy.select }).click()
  const targetNode = page.locator(`[data-task-node-id="task:${WAIT_TARGET_TASK}"]`)
  await expect(targetNode).toHaveAttribute('aria-current', 'true')
  await expect.poll(() => fixture.waitParentIds.at(-1)).toBe(WAIT_TARGET_TASK)
})

test('restores a current Root wait omitted from both history pages through its scoped projection', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, false, false, false, false, true, true, true)
  await page.clock.install({ time: new Date('2026-10-27T11:59:00.000Z') })
  const isZh = testInfo.project.name.includes('zh')
  const copy = isZh
    ? { any: '任一子任务', waitDeadline: '等待截止时间' }
    : { any: 'Any child', waitDeadline: 'Wait deadline' }
  const loadMoreLabel = isZh ? '加载更多记录' : 'Load more records'
  const expectedLookup = `GET /api/agent/sessions/${encodeURIComponent(SESSION_A)}/tasks?taskId=${encodeURIComponent(ROOT_WAIT_TASK)}`
  const graphLookupValid = () => fixture.rootWaitGraphTaskLookups.length > 0 && fixture.rootWaitGraphTaskLookups.every(request =>
    request.method === 'GET' && request.queryKeys.join(',') === 'taskId,taskId,graphItemId,graphTurnId,rootTaskId,graphRevision,verificationSummaryVersion'
    && request.taskIds.join(',') === 'selected-job-plan-root,writer-fixture-draft'
    && request.graphItemId === 'fixture-selected-job-task-graph' && request.graphTurnId === 'fixture-preparation-turn'
    && request.rootTaskId === 'selected-job-plan-root' && request.graphRevision === '4' && request.verificationSummaryVersion === '2')
  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const rootNode = page.locator(`[data-task-node-id="task:${ROOT_WAIT_TASK}"]`)
  const waitCard = page.locator('[data-agent-task-wait-details="true"]')
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.any)
  await expect(waitCard).toContainText(copy.waitDeadline)
  await expect(waitCard.locator('time[datetime="2026-10-27T12:00:10.000Z"]')).toBeVisible()
  await expect(page.getByRole('button', { name: loadMoreLabel })).toBeVisible()
  const listedTarget = waitCard.locator(`[data-agent-wait-target="${WAIT_TARGET_TASK}"]`)
  const unlistedTarget = waitCard.locator(`[data-agent-wait-target="${UNLISTED_WAIT_TARGET_TASK}"]`)
  await expect(listedTarget).toBeVisible()
  await expect(listedTarget.getByRole('button')).toBeVisible()
  await expect(unlistedTarget).toBeVisible()
  await expect(unlistedTarget.getByRole('button')).toBeVisible()
  await expect.poll(() => fixture.rootTaskLookupRequests.length).toBeGreaterThan(0)
  expect(fixture.rootTaskLookupRequests.every(request => request === expectedLookup)).toBe(true)
  expect(fixture.waitTargetLookupRequests).toEqual([])
  expect(graphLookupValid()).toBe(true)
  expect(fixture.rootWaitPagedTurnIds).toContain(OLDEST_HISTORY_TURN)
  expect(fixture.rootWaitPagedTurnIds).not.toContain(TURN_A)
  expect(fixture.rootWaitPagedTaskIds).toContain(OLDEST_HISTORY_ROOT_TASK)
  expect(fixture.rootWaitPagedTaskIds).not.toContain(ROOT_WAIT_TASK)
  expect(fixture.rootWaitPagedTaskIds).not.toContain(CHILD_TASK_A)
  expect(fixture.rootWaitPagedTaskIds).not.toContain(WAIT_TARGET_TASK)
  const hasCursor = (request: string) => new URL(request, 'http://fixture.local').searchParams.has('cursor')
  expect(fixture.turnHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.taskHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.waitParentIds.every(taskId => taskId === ROOT_WAIT_TASK)).toBe(true)

  const lookupsBeforeReload = fixture.rootTaskLookupRequests.length
  await page.reload()
  await showTaskDetails(page, isZh)
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(waitCard).toContainText(copy.any)
  await expect(waitCard).toContainText(copy.waitDeadline)
  await expect(waitCard.locator('time[datetime="2026-10-27T12:00:10.000Z"]')).toBeVisible()
  await expect(page.getByRole('button', { name: loadMoreLabel })).toBeVisible()
  await expect.poll(() => fixture.rootTaskLookupRequests.length).toBeGreaterThan(lookupsBeforeReload)
  expect(fixture.rootTaskLookupRequests.every(request => request === expectedLookup)).toBe(true)
  expect(graphLookupValid()).toBe(true)
  await expect(waitCard.locator(`[data-agent-wait-target="${WAIT_TARGET_TASK}"]`)).toBeVisible()
  expect(fixture.waitTargetLookupRequests).toEqual([])
  expect(fixture.waitParentIds.every(taskId => taskId === ROOT_WAIT_TASK)).toBe(true)
  const expectedTargetLookup = `GET /api/agent/sessions/${encodeURIComponent(SESSION_A)}/tasks?taskId=${encodeURIComponent(WAIT_TARGET_TASK)}`
  await waitCard.locator(`[data-agent-wait-target="${WAIT_TARGET_TASK}"]`).getByRole('button').click()
  const targetNode = page.locator(`[data-task-node-id="task:${WAIT_TARGET_TASK}"]`)
  await expect(targetNode).toBeVisible()
  await expect(targetNode).toHaveAttribute('aria-current', 'true')
  await expect.poll(() => fixture.waitTargetLookupRequests).toEqual([expectedTargetLookup])
  expect(graphLookupValid()).toBe(true)
  expect(fixture.turnHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.taskHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  await expect.poll(() => fixture.waitParentIds.at(-1)).toBe(WAIT_TARGET_TASK)
  expect(fixture.waitParentIds).not.toContain(UNLISTED_WAIT_TARGET_TASK)
})

test('restores a running Objective Root after a durable answer without paging or wait reads', async ({ page }, testInfo) => {
  // This mounted browser fixture mocks auth, timeline, turns, tasks, and verification responses; it is not PostgreSQL evidence.
  const fixture = await installSupervisorFixture(page, false, false, false, false, false, false, false, true)
  const isZh = testInfo.project.name.includes('zh')
  const copy = isZh ? { answered: '已回答', returnToCurrent: '返回当前计划' }
    : { answered: 'Answered', returnToCurrent: 'Return to current plan' }
  const expectedRootLookup = `GET /api/agent/sessions/${encodeURIComponent(SESSION_A)}/tasks?taskId=${encodeURIComponent(RUNNING_ROOT_TASK)}`
  const expectedGraphLookup = {
    method: 'GET', queryKeys: ['taskId', 'taskId', 'graphItemId', 'graphTurnId', 'rootTaskId', 'graphRevision', 'verificationSummaryVersion'],
    taskIds: [RUNNING_ROOT_TASK, RUNNING_ROOT_CHILD_TASK], graphItemId: RUNNING_ROOT_GRAPH_ITEM,
    graphTurnId: RUNNING_ROOT_TURN, rootTaskId: RUNNING_ROOT_TASK, graphRevision: '6', verificationSummaryVersion: '2',
  }
  const hasCursor = (request: string) => new URL(request, 'http://fixture.local').searchParams.has('cursor')

  await page.goto(`/agent-preview?supervisor=1&locale=${isZh ? 'zh' : 'en'}&sessionId=${SESSION_A}`)
  await showTaskDetails(page, isZh)

  const rootNode = page.locator(`[data-task-node-id="task:${RUNNING_ROOT_TASK}"]`)
  const plan = page.locator('[data-agent-task-graph-plan="true"]')
  const questionCard = page.locator('[data-agent-question-card="true"]')
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect(plan).toHaveAttribute('data-agent-task-graph-revision', '6')
  await expect(questionCard).toContainText(copy.answered)
  await expect.poll(() => fixture.runningRootTaskLookupRequests.length).toBe(1)
  expect(fixture.runningRootTaskLookupRequests).toEqual([expectedRootLookup])
  expect(fixture.runningRootUnexpectedTaskLookups).toEqual([])
  expect(fixture.runningRootPagedTurnIds).not.toContain(RUNNING_ROOT_TURN)
  expect(fixture.runningRootPagedTaskIds).not.toContain(RUNNING_ROOT_TASK)
  expect(fixture.turnHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.taskHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.waitParentIds).toEqual([])
  // The existing current-plan query reads this ledger from the timeline identity; restoring the Root adds no lookup.
  await expect.poll(() => fixture.runningRootGraphTaskLookups.length).toBe(1)
  expect(fixture.runningRootGraphTaskLookups[0]).toMatchObject(expectedGraphLookup)
  const graphLookupsBeforeManualSelection = fixture.runningRootGraphTaskLookups.length

  await rootNode.click()
  await expect(page.locator('[data-task-graph-verification="unverified"]')).toBeVisible()
  await expect.poll(() => fixture.runningRootGraphTaskLookups.length).toBe(graphLookupsBeforeManualSelection + 1)
  expect(fixture.runningRootGraphTaskLookups.at(-1)).toMatchObject(expectedGraphLookup)

  const earlierRoot = page.locator(`[data-task-node-id="task:${OLDEST_HISTORY_ROOT_TASK}"]`)
  await earlierRoot.click()
  await expect(earlierRoot).toHaveAttribute('aria-current', 'true')
  await page.getByRole('button', { name: copy.returnToCurrent }).click()
  await expect(rootNode).toHaveAttribute('aria-current', 'true')

  const lookupsBeforeReload = fixture.runningRootTaskLookupRequests.length
  const graphLookupsBeforeReload = fixture.runningRootGraphTaskLookups.length
  await page.reload()
  await showTaskDetails(page, isZh)
  await expect(rootNode).toBeVisible({ timeout: 20_000 })
  await expect(rootNode).toHaveAttribute('aria-current', 'true')
  await expect.poll(() => fixture.runningRootTaskLookupRequests.length).toBe(lookupsBeforeReload + 1)
  expect(fixture.runningRootTaskLookupRequests.every(request => request === expectedRootLookup)).toBe(true)
  expect(fixture.runningRootUnexpectedTaskLookups).toEqual([])
  expect(fixture.runningRootPagedTurnIds).not.toContain(RUNNING_ROOT_TURN)
  expect(fixture.runningRootPagedTaskIds).not.toContain(RUNNING_ROOT_TASK)
  expect(fixture.turnHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.taskHistoryRequests.every(request => !hasCursor(request))).toBe(true)
  expect(fixture.waitParentIds).toEqual([])
  await expect.poll(() => fixture.runningRootGraphTaskLookups.length).toBe(graphLookupsBeforeReload + 1)
  expect(fixture.runningRootGraphTaskLookups.slice(0, graphLookupsBeforeReload)).toEqual(
    Array.from({ length: graphLookupsBeforeReload }, () => expect.objectContaining(expectedGraphLookup)),
  )
  expect(fixture.runningRootGraphTaskLookups.at(-1)).toMatchObject(expectedGraphLookup)
})

test('restores a paused Objective Root and rejects its late lookup after Resume', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, false, false, false, false, false, false, false, true)
  const isZh = testInfo.project.name.includes('zh')
  const sessionPath = '/api/agent/sessions/' + SESSION_A
  const rootLookup = sessionPath + '/tasks?taskId=' + encodeURIComponent(RUNNING_ROOT_TASK)
  const queuedTurn = { ...runningRootTurn(), status: 'queued', activeStepId: null }
  const queuedRoot = { ...runningRootTask(), status: 'queued' }
  const historyTurn = turn(SESSION_A, OLDEST_HISTORY_TURN, 'completed', null)
  const lookups: string[] = []
  const mutations: string[] = []
  const cursors: string[] = []
  const resumeCommands: unknown[] = []
  let sessionStatus: 'paused' | 'resuming' = 'paused'
  let releaseRoot!: () => void
  let finishRoot!: () => void
  const heldRoot = new Promise<void>(resolve => { releaseRoot = resolve })
  const finishedRoot = new Promise<void>(resolve => { finishRoot = resolve })
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/') && request.method() !== 'GET') mutations.push(request.method() + ' ' + url.pathname)
    if (url.pathname.startsWith(sessionPath + '/') && url.searchParams.has('cursor')) cursors.push(url.pathname)
  })
  await page.route(url => url.pathname === sessionPath || url.pathname.startsWith(sessionPath + '/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === sessionPath + '/control' && request.method() === 'POST') {
      resumeCommands.push(request.postDataJSON())
      sessionStatus = 'resuming'
      return json(route, { sessionId: SESSION_A, turnId: RUNNING_ROOT_TURN, action: 'resume', status: 'resuming', disposition: 'requested' }, 202)
    }
    if (request.method() !== 'GET') return route.fulfill({ status: 405 })
    if (url.pathname === sessionPath) return json(route, { session: { id: SESSION_A, status: sessionStatus } })
    if (url.pathname === sessionPath + '/turns') return json(route, {
      turns: [historyTurn], page: { hasMore: true, nextCursor: 'history-turns' },
      // Hold the old turns projection even after the owned Session reports Resume.
      projection: { activeTurnId: queuedTurn.id, activeTurn: { id: queuedTurn.id, status: queuedTurn.status,
        revision: queuedTurn.revision, goal: queuedTurn.goal }, queuedInputCount: 0,
        currentPausedRootTarget: { sessionId: SESSION_A, turnId: queuedTurn.id, rootTaskId: queuedRoot.id,
          turnRevision: queuedTurn.revision, createdAt: queuedTurn.createdAt, updatedAt: queuedTurn.updatedAt,
          rootUpdatedAt: queuedRoot.updatedAt } },
    })
    if (url.pathname + url.search !== rootLookup) return route.fallback()
    lookups.push(url.pathname + url.search)
    if (lookups.length !== 2) return json(route, { tasks: [queuedRoot] })
    await heldRoot
    try {
      if (!request.failure()) await json(route, { tasks: [queuedRoot] })
    } catch (error) {
      if (!request.failure()) throw error
    } finally { finishRoot() }
  })

  try {
    await page.goto('/agent-preview?supervisor=1&locale=' + (isZh ? 'zh' : 'en') + '&sessionId=' + SESSION_A)
    await showTaskDetails(page, isZh)
    const control = page.locator('[data-agent-session-control="true"]')
    const root = page.locator('[data-task-node-id="task:' + RUNNING_ROOT_TASK + '"]')
    const oldRoot = page.locator('[data-task-node-id="task:' + OLDEST_HISTORY_ROOT_TASK + '"]')
    const plan = page.locator('[data-agent-task-graph-plan="true"]')
    await expect(control.locator('[data-agent-session-durable-status]')).toHaveAttribute('data-agent-session-durable-status', 'paused')
    await expect(root).toHaveAttribute('aria-current', 'true', { timeout: 20_000 })
    await expect(plan).toHaveAttribute('data-agent-task-graph-revision', '6')
    expect(lookups).toEqual([rootLookup])
    expect(fixture.runningRootPagedTaskIds).not.toContain(RUNNING_ROOT_TASK)
    expect(fixture.runningRootGraphTaskLookups).toContainEqual(expect.objectContaining({
      method: 'GET', graphTurnId: RUNNING_ROOT_TURN, rootTaskId: RUNNING_ROOT_TASK, graphRevision: '6',
    }))

    await oldRoot.click()
    await expect(oldRoot).toHaveAttribute('aria-current', 'true')
    await page.getByRole('button', { name: isZh ? '返回当前计划' : 'Return to current plan' }).click()
    await expect(root).toHaveAttribute('aria-current', 'true')
    expect(lookups).toEqual([rootLookup])
    expect(mutations).toEqual([])

    await page.reload()
    await showTaskDetails(page, isZh)
    await expect.poll(() => lookups.length).toBe(2)
    await showConversation(page, isZh)
    const cancelledRoot = page.waitForEvent('requestfailed', { predicate: request => {
      const url = new URL(request.url())
      return url.pathname + url.search === rootLookup
    } })
    await control.getByRole('button').click()
    await expect(control.locator('[data-agent-session-durable-status]')).toHaveAttribute('data-agent-session-durable-status', 'resuming')
    releaseRoot()
    await Promise.all([cancelledRoot, finishedRoot])
    await expect(page.locator('[data-task-node-id="task:' + RUNNING_ROOT_TASK + '"][aria-current="true"]')).toHaveCount(0)
    expect(resumeCommands).toEqual([expect.objectContaining({ action: 'resume', expectedTurnId: queuedTurn.id, expectedRevision: queuedTurn.revision })])
    expect(mutations).toEqual(['POST ' + sessionPath + '/control'])
    expect(lookups).toEqual([rootLookup, rootLookup])
    expect(cursors).toEqual([])
    expect(fixture.waitParentIds).toEqual([])
  } finally { releaseRoot() }
})

test('refreshes a stale listed paused Root while preserving the paged history and other tasks', async ({ page }, testInfo) => {
  const fixture = await installSupervisorFixture(page, false, false, false, false, false, false, false, true, true)
  const isZh = testInfo.project.name.includes('zh')
  const sessionPath = '/api/agent/sessions/' + SESSION_A
  const rootLookup = sessionPath + '/tasks?taskId=' + encodeURIComponent(RUNNING_ROOT_TASK)
  const queuedTurn = { ...runningRootTurn(), status: 'queued', activeStepId: null }
  const queuedRoot = { ...runningRootTask(), status: 'queued' }
  const historyTurn = turn(SESSION_A, OLDEST_HISTORY_TURN, 'completed', null)
  const lookups: string[] = []

  await page.route(url => url.pathname === sessionPath || url.pathname.startsWith(sessionPath + '/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() !== 'GET') return route.fulfill({ status: 405 })
    if (url.pathname === sessionPath) return json(route, { session: { id: SESSION_A, status: 'paused' } })
    if (url.pathname === sessionPath + '/turns') return json(route, {
      turns: [historyTurn], page: { hasMore: true, nextCursor: 'history-turns' },
      projection: { activeTurnId: queuedTurn.id, activeTurn: { id: queuedTurn.id, status: queuedTurn.status,
        revision: queuedTurn.revision, goal: queuedTurn.goal }, queuedInputCount: 0,
        currentPausedRootTarget: { sessionId: SESSION_A, turnId: queuedTurn.id, rootTaskId: queuedRoot.id,
          turnRevision: queuedTurn.revision, createdAt: queuedTurn.createdAt, updatedAt: queuedTurn.updatedAt,
          rootUpdatedAt: queuedRoot.updatedAt } },
    })
    if (url.pathname + url.search === rootLookup) {
      lookups.push(url.pathname + url.search)
      return json(route, { tasks: [queuedRoot], page: { hasMore: false, nextCursor: null } })
    }
    return route.fallback()
  })

  await page.goto('/agent-preview?supervisor=1&locale=' + (isZh ? 'zh' : 'en') + '&sessionId=' + SESSION_A)
  await showTaskDetails(page, isZh)
  const root = page.locator('[data-task-node-id="task:' + RUNNING_ROOT_TASK + '"]')
  const oldRoot = page.locator('[data-task-node-id="task:' + OLDEST_HISTORY_ROOT_TASK + '"]')
  await expect(root).toHaveAttribute('aria-current', 'true', { timeout: 20_000 })
  await expect(page.locator('[data-agent-task-graph-plan="true"]')).toHaveAttribute('data-agent-task-graph-revision', '6')
  expect(fixture.runningRootPagedTaskIds).toContain(RUNNING_ROOT_TASK)
  expect(fixture.runningRootPagedTaskIds).toContain(OLDEST_HISTORY_ROOT_TASK)
  expect(fixture.runningRootPagedTaskIds).toContain(CHILD_TASK_A)
  expect(lookups).toEqual([rootLookup])
  expect(fixture.runningRootGraphTaskLookups).toContainEqual(expect.objectContaining({
    method: 'GET', graphTurnId: RUNNING_ROOT_TURN, rootTaskId: RUNNING_ROOT_TASK, graphRevision: '6',
  }))

  await oldRoot.click()
  await expect(oldRoot).toHaveAttribute('aria-current', 'true')
  await page.getByRole('button', { name: isZh ? '返回当前计划' : 'Return to current plan' }).click()
  await expect(root).toHaveAttribute('aria-current', 'true')
  expect(lookups).toEqual([rootLookup])
})
