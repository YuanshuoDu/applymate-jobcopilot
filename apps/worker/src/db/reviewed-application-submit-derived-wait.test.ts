import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { hasExactResolvedApplicationSubmitWaitWithClient } from "./reviewed-application-submit-derived-wait.js"

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "turn", fillTurnId: "turn", applicationTaskId: "application",
  jobId: "job", approvalId: "application-fill:application:turn", constraintHash: "a".repeat(64),
  workerTaskId: "worker-task", executionId: "execution",
}
const approvalId = scope.approvalId
const itemId = `agent-wait:approval:${approvalId}`
const toolCallId = `application-submit:${scope.applicationTaskId}`
const decisionKey = "agent-wait-command:decision-1"
const nextTurnRevision = 6
const scopeHash = scope.constraintHash
const decidedAt = new Date("2026-12-01T10:00:00.000Z")
const expiry = new Date("2026-12-01T10:15:00.000Z")
const consumedAt = new Date("2026-12-01T10:03:00.000Z")

type Row = Record<string, unknown>
type WaitEvent = Row & {
  id: string; turnId: string; type: string; actor: string; taskId: string | null; itemId: string | null; correlationId: string
  causationId: string | null; idempotencyKey: string | null; payload: unknown; sequence: bigint
}
type Options = {
  task?: Row
  taskRows?: readonly Row[]
  approval?: Row
  approvalRows?: readonly Row[]
  item?: Row
  itemRows?: readonly Row[]
  events?: readonly WaitEvent[]
  noPendingWait?: boolean
  noPendingPause?: boolean
  noStopRequest?: boolean
}

const task = { id: scope.applicationTaskId, userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
  fillTurnId: scope.fillTurnId, fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId, workerTaskId: scope.workerTaskId }
const approval = (status: "approved" | "consumed" = "approved") => ({ id: approvalId, userId: scope.userId, sessionId: scope.sessionId,
  turnId: scope.fillTurnId, taskId: scope.applicationTaskId, jobId: scope.jobId, type: "submit_application", status,
  toolCallId, title: "Final submission authorization",
  body: "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission.",
  scopeHash, revision: 4, expiresAt: expiry, decidedAt, consumedAt: status === "consumed" ? consumedAt : null })
const waitContent = () => ({ waitKind: "approval", approvalId, toolCallId, action: "submit_application",
  title: "Final submission authorization",
  body: "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission.",
  impact: { externalSubmission: true, jobId: scope.jobId }, scopeHash, receiptRevision: 4, expiresAt: expiry.toISOString(),
  decision: "approved", responseAvailable: true, respondedAt: decidedAt.toISOString() })
const item = { id: itemId, sessionId: scope.sessionId, turnId: scope.fillTurnId, stepId: null, taskId: null,
  type: "approval_request", status: "completed", phase: "commentary", revision: 1, content: waitContent(),
  startedAt: new Date("2026-12-01T09:59:00.000Z"), completedAt: decidedAt }

function payload() { return { waitKind: "approval", waitId: approvalId, itemId, turnId: scope.fillTurnId,
  toolCallId, status: "approved", nextTurnRevision, answerAvailable: false } }
function events(status: "approved" | "consumed" = "approved"): WaitEvent[] {
  const resolvedId = "resolved-event", wakeupId = "wakeup-event"
  const rows: WaitEvent[] = [
    { id: "wait-started", turnId: scope.fillTurnId, type: "item.started", actor: "orchestrator", taskId: scope.applicationTaskId, itemId,
      correlationId: itemId, causationId: null, idempotencyKey: `agent-wait:${itemId}:started`,
      payload: { itemId, waitKind: "approval", approvalId, toolCallId }, sequence: 10n },
    { id: "approval-requested", turnId: scope.fillTurnId, type: "approval.requested", actor: "orchestrator", taskId: scope.applicationTaskId, itemId: null,
      correlationId: approvalId, causationId: null, idempotencyKey: `approval:${approvalId}:requested`,
      payload: { approvalId, action: "submit_application", scopeHash, revision: 4 }, sequence: 11n },
    { id: resolvedId, turnId: scope.fillTurnId, type: "approval.resolved", actor: "user", taskId: scope.applicationTaskId, itemId,
      correlationId: approvalId, causationId: itemId, idempotencyKey: decisionKey, payload: payload(), sequence: 12n },
    { id: wakeupId, turnId: scope.fillTurnId, type: "turn.wakeup", actor: "user", taskId: null, itemId, correlationId: scope.fillTurnId,
      causationId: resolvedId, idempotencyKey: `${decisionKey}:wakeup`, payload: payload(), sequence: 13n },
    { id: "resumed-event", turnId: scope.fillTurnId, type: "turn.resumed", actor: "system", taskId: null, itemId, correlationId: scope.fillTurnId,
      causationId: wakeupId, idempotencyKey: `agent-wakeup:${wakeupId}:resumed`,
      payload: { ...payloadWithoutRevision(), resumedFromEventId: wakeupId }, sequence: 14n },
  ]
  if (status === "consumed") rows.push({ id: "approval-consumed", turnId: scope.fillTurnId, type: "approval.consumed", actor: "system",
    taskId: scope.applicationTaskId, itemId: null, correlationId: approvalId, causationId: null,
    idempotencyKey: `approval:${approvalId}:consumed`,
    payload: { approvalId, action: "submit_application", scopeHash, revision: 4 }, sequence: 15n })
  return rows
}
function payloadWithoutRevision() { const { nextTurnRevision: _revision, answerAvailable: _available, ...rest } = payload(); return rest }

function fixture(options: Options = {}) {
  const rows = (items: readonly unknown[]) => ({ rows: items, rowCount: items.length })
  const currentTask = { ...task, ...(options.task ?? {}) }
  const currentApproval = { ...approval(options.approval?.status === "consumed" ? "consumed" : "approved"), ...(options.approval ?? {}) }
  const currentItem = { ...item, ...(options.item ?? {}) }
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql.includes('AS "noPendingWait"')) return rows([{
      noPendingWait: options.noPendingWait ?? true, noPendingPause: options.noPendingPause ?? true,
      noStopRequest: options.noStopRequest ?? true,
    }])
    if (sql.includes('FROM "application_tasks"')) return rows(options.taskRows ?? [currentTask])
    if (sql.includes('FROM "agent_approvals"')) return rows(options.approvalRows ?? [currentApproval])
    if (sql.includes('FROM "agent_items"')) return rows(options.itemRows ?? [currentItem])
    if (sql.includes('FROM "agent_events"')) return rows(options.events ?? events(currentApproval.status === "consumed" ? "consumed" : "approved"))
    throw new Error("Unexpected derived wait query")
  })
  return { client: { query } as unknown as PoolClient, query }
}

describe("derived submit-approval wait proof", () => {
  it.each(["approved", "consumed"] as const)("accepts an exact resolved wait before or after canonical receipt consumption (%s)", async status => {
    const test = fixture({ approval: { status } })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(true)
    const statements = test.query.mock.calls.map(([sql]) => sql)
    expect(statements.some(sql => sql.includes('FROM "agent_approvals"'))).toBe(true)
    expect(statements.some(sql => sql.includes('FROM "agent_events"'))).toBe(true)
    expect(statements.some(sql => sql.includes('agent-task-graph-stop:'))).toBe(true)
    expect(statements.some(sql => sql.includes("session.pause_requested"))).toBe(true)
    expect(statements.some(sql => sql.includes('owner_turn."userId"=$1')
      && sql.includes("'waiting_for_user'") && sql.includes('wait."turnId"=$3 OR EXISTS'))).toBe(true)
    expect(statements.some(sql => sql.includes('FROM "application_task_events"'))).toBe(false)
    const eventIndex = statements.findIndex(sql => sql.includes("'approval.requested'") && sql.includes("'turn.resumed'"))
    const eventSql = statements[eventIndex]!
    const placeholders = [...new Set([...eventSql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])))].sort()
    expect(placeholders).toEqual([1, 2, 3, 4, 5, 6])
    expect(eventSql).toContain("LIMIT 17")
    expect(test.query.mock.calls[eventIndex]?.[1]).toEqual([
      scope.sessionId, itemId, `agent-wait:${itemId}:started`, approvalId,
      `approval:${approvalId}:requested`, `approval:${approvalId}:consumed`,
    ])
  })

  it("rejects a pending wait owned by a different active Turn in the same Session", async () => {
    const test = fixture({ noPendingWait: false })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
    const guard = test.query.mock.calls.map(([sql]) => sql).find(sql => sql.includes('AS "noPendingWait"'))
    expect(guard).toContain('owner_turn."sessionId"=$2')
    expect(guard).toContain('owner_turn."userId"=$1')
    expect(guard).toContain('owner_turn."status" IN (\'queued\', \'in_progress\', \'waiting_for_dependency\', \'waiting_for_approval\', \'waiting_for_user\')')
    expect(guard).toContain('approval."turnId"=$3 OR EXISTS')
    expect(guard).toContain('wait."turnId"=$3 OR EXISTS')
  })

  it("accepts the exact redacted answer-availability bit only on the canonical wakeup", async () => {
    const test = fixture({ events: events().map(event => event.type === "turn.wakeup"
      ? { ...event, payload: { ...payload(), answerAvailable: "[REDACTED]" } } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(true)
  })

  it("rejects a redacted answer-availability bit on the user resolution", async () => {
    const test = fixture({ events: events().map(event => event.type === "approval.resolved"
      ? { ...event, payload: { ...payload(), answerAvailable: "[REDACTED]" } } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
  })

  it("rejects a related resolution event recorded against a different Turn", async () => {
    const test = fixture({ events: [...events(), { ...events()[2]!, id: "foreign-turn-resolution", turnId: "another-turn" }] })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
  })

  it.each([
    ["foreign application owner", { task: { userId: "other" } }],
    ["foreign application Turn", { task: { fillTurnId: "other-turn" } }],
    ["successor Worker attempt", { task: { workerTaskId: "other-worker" } }],
    ["foreign approval owner", { approval: { userId: "other" } }],
    ["foreign approval Turn", { approval: { turnId: "other-turn" } }],
    ["foreign approval task", { approval: { taskId: "other-task" } }],
    ["foreign approval Job", { approval: { jobId: "other-job" } }],
    ["wrong approval hash", { approval: { scopeHash: "b".repeat(64) } }],
    ["rejected approval", { approval: { status: "rejected" } }],
    ["missing approval", { approvalRows: [] }],
    ["duplicate approval", { approvalRows: [approval(), approval()] }],
    ["missing wait item", { itemRows: [] }],
    ["duplicate wait item", { itemRows: [item, item] }],
    ["wait item with extra content", { item: { content: { ...waitContent(), private: true } } }],
    ["missing requested event", { events: events().filter(event => event.type !== "approval.requested") }],
    ["duplicate user resolution", { events: [...events(), events()[2]!] }],
    ["wrong resolution actor", { events: events().map(event => event.type === "approval.resolved" ? { ...event, actor: "system" } : event) }],
    ["wrong resolution wait", { events: events().map(event => event.type === "approval.resolved" ? { ...event, itemId: "other-item" } : event) }],
    ["wrong wake causation", { events: events().map(event => event.type === "turn.wakeup" ? { ...event, causationId: "other-event" } : event) }],
    ["wrong resume event", { events: events().map(event => event.type === "turn.resumed" ? { ...event, idempotencyKey: "other" } : event) }],
    ["out-of-order resume", { events: events().map(event => event.type === "turn.resumed" ? { ...event, sequence: 12n } : event) }],
    ["competing user wait", { noPendingWait: false }],
    ["unresolved pause", { noPendingPause: false }],
    ["durable Stop present", { noStopRequest: false }],
  ] satisfies Array<[string, Options]>)("rejects %s", async (_label, options) => {
    const test = fixture(options)
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
  })

  it("rejects a consumed approval when its unique consumption receipt is missing or malformed", async () => {
    const missing = fixture({ approval: { status: "consumed" }, events: events("approved") })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(missing.client, scope, 9)).resolves.toBe(false)
    const malformed = fixture({ approval: { status: "consumed" }, events: events("consumed").map(event =>
      event.type === "approval.consumed" ? { ...event, actor: "user" } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(malformed.client, scope, 9)).resolves.toBe(false)
  })

  it("rejects a canonical consumption event while the receipt still says approved", async () => {
    const test = fixture({ events: events("consumed") })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
  })

  it("binds issuance and consumption payload revisions to the durable receipt revision", async () => {
    const wrongRequestedRevision = fixture({ events: events().map(event => event.type === "approval.requested"
      ? { ...event, payload: { approvalId, action: "submit_application", scopeHash, revision: 5 } } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(wrongRequestedRevision.client, scope, 9)).resolves.toBe(false)
    const wrongConsumedRevision = fixture({ approval: { status: "consumed" }, events: events("consumed").map(event => event.type === "approval.consumed"
      ? { ...event, payload: { approvalId, action: "submit_application", scopeHash, revision: 5 } } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(wrongConsumedRevision.client, scope, 9)).resolves.toBe(false)
  })

  it("requires canonical receipt consumption to follow the durable wake and resume", async () => {
    const test = fixture({ approval: { status: "consumed" }, events: events("consumed").map(event =>
      event.type === "approval.consumed" ? { ...event, sequence: 14n } : event) })
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 9)).resolves.toBe(false)
  })

  it("rejects a resumed wait that cannot precede this normal terminal revision", async () => {
    const test = fixture()
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, scope, 7)).resolves.toBe(false)
  })

  it("binds the wait identity to the exact Fill Turn and submit approval", async () => {
    const test = fixture()
    await expect(hasExactResolvedApplicationSubmitWaitWithClient(test.client, { ...scope, approvalId: "other-approval" }, 9)).resolves.toBe(false)
    expect(test.query).not.toHaveBeenCalled()
  })

})
