import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { reviewedFillAccountingTerminalEventDigest } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sourceFence: vi.fn(), selection: vi.fn(), material: vi.fn(),
}))
vi.mock("../../db/source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.sourceFence }))
vi.mock("../../db/reviewed-application-submit-material.js", () => ({
  readReviewedApplicationSubmitSelection: mocks.selection,
  readReviewedApplicationSubmitMaterial: mocks.material,
}))

import { ApprovalStoreError } from "../approval/types.js"
import { reviewedFillDependencyWaitReceipt } from "../../queue/settled-approved-fill-dependency-park.js"
import { parkedSettledFillProof, readApprovedFillSettledTerminalProof, readExpiredActiveReviewedFillSubmittedProof } from "./approved-fill-settled-terminal-proof.js"

const checkedAt = new Date("2026-12-01T12:00:00.000Z")
const lease = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "owner-a", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-01T11:00:00.000Z"), leaseExpiresAt: new Date("2026-12-01T12:01:00.000Z") }
const rootTaskId = "root-a", applicationTaskId = "application-a", approvalId = "approval-a", jobId = "job-a"
const dispatchDigest = createHash("sha256").update(JSON.stringify([applicationTaskId, lease.turnId, approvalId])).digest("hex")
const ids = { rootTaskId, applicationTaskId, approvalId, jobId, fillerTaskId: "filler-a",
  workerTaskId: `apply-submit-${dispatchDigest}`, outboxId: `application-submit-outbox-${dispatchDigest}` }
const hashes = { constraint: "c".repeat(64), resource: "a".repeat(64), material: "b".repeat(64), answers: "d".repeat(64) }
const times = {
  browser: new Date("2026-12-01T09:58:00.000Z"), queued: new Date("2026-12-01T10:00:00.000Z"),
  outbox: new Date("2026-12-01T10:00:00.000Z"), published: new Date("2026-12-01T10:03:00.000Z"),
  started: new Date("2026-12-01T10:02:00.000Z"), decided: new Date("2026-12-01T09:50:00.000Z"),
  consumed: new Date("2026-12-01T10:01:30.000Z"), attemptCreated: new Date("2026-12-01T10:01:45.000Z"),
  attemptUpdated: new Date("2026-12-01T10:05:00.000Z"), settled: new Date("2026-12-01T10:06:00.000Z"),
  terminal: new Date("2026-12-01T10:07:00.000Z"),
}
const expectedIntent = { applicationTaskId: ids.applicationTaskId, userId: lease.userId, jobId: ids.jobId,
  sessionId: lease.sessionId, fillTurnId: lease.turnId, receiptId: ids.approvalId, constraintHash: hashes.constraint }
const browserData = () => ({ schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
  userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, jobId: ids.jobId,
  applicationTaskId: ids.applicationTaskId, fillerTaskId: ids.fillerTaskId, attemptCount: 2, leaseOwner: "fill-owner",
  leaseExpiresAt: "2026-12-01T10:00:30.000Z", sourceTurnId: "source-turn", rootTaskId: "source-root", graphRevision: 7,
  writerTaskId: "writer-a", reviewerTaskId: "reviewer-a", reviewerToolCallId: "review-call-a",
  reviewHash: `sha256:${"e".repeat(64)}`, artifactId: "reviewed-artifact", version: 3,
  contentHash: `sha256:${"f".repeat(64)}`, sourceDigest: `sha256:${"1".repeat(64)}` })
const event = (type: string, id: string, createdAt: Date, data: Record<string, unknown>, actor: string, body: string) =>
  ({ id, type, actor, body, data, createdAt })
const events = () => {
  const submitQueued = { ...expectedIntent, approvalId: ids.approvalId, workerTaskId: ids.workerTaskId }
  const execution = { applicationTaskId: ids.applicationTaskId, approvalId: ids.approvalId, constraintHash: hashes.constraint,
    executionId: "execution-a", fillTurnId: lease.turnId, jobId: ids.jobId, sessionId: lease.sessionId,
    userId: lease.userId, workerTaskId: ids.workerTaskId }
  const terminal = { ...submitQueued, terminalState: "completed", attemptsMade: 1, attempts: 3 }
  return [
    event("reviewed_application_fill_browser_started", "event-browser", times.browser, browserData(), "worker", "Reviewed application material bound to browser-start attempt."),
    event("submission_queued", "event-queued", times.queued, submitQueued, "user", "User approved this job for background submission."),
    event("submission_execution_started", "event-started", times.started, execution, "worker", "Submit execution started"),
    event("submission_execution_settled", "event-settled", times.settled, execution, "worker", "Submit execution settled"),
    event("submission_terminal_observed", "event-terminal", times.terminal, terminal, "worker", "Worker observed a final terminal submit delivery"),
  ]
}
const approval = (status: "consumed" | "approved" = "consumed") => ({ id: ids.approvalId, status,
  scopeHash: hashes.constraint, scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, jobId: ids.jobId,
    toolCallId: `application-submit:${ids.applicationTaskId}`, action: "submit_application", resourceHash: hashes.resource,
    materialHash: hashes.material, answersHash: hashes.answers, revision: 8, expiresAt: new Date("2026-12-01T11:00:00Z") },
  payload: { applicationTaskId: ids.applicationTaskId, jobId: ids.jobId }, decidedAt: times.decided,
  consumedAt: status === "consumed" ? times.consumed : null })
const attempt = () => ({ id: "attempt-a", userId: lease.userId, jobId: ids.jobId, receiptId: ids.approvalId,
  constraintHash: hashes.constraint, artifactHash: hashes.resource, state: "submitted", responseRef: `application:${applicationTaskId}`,
  errorCode: null, createdAt: times.attemptCreated, updatedAt: times.attemptUpdated })
const outboxPayload = () => ({ applicationTaskId: ids.applicationTaskId, userId: lease.userId, jobId: ids.jobId,
  sessionId: lease.sessionId, fillTurnId: lease.turnId, receiptId: ids.approvalId, constraintHash: hashes.constraint,
  workerTaskId: ids.workerTaskId, submitPayload: { applicationTaskId: ids.applicationTaskId, userId: lease.userId,
    jobId: ids.jobId, applyUrl: "https://example.test/apply", personaId: "server-side", resumePath: "", operation: "submit",
    sessionId: lease.sessionId, fillTurnId: lease.turnId, receiptId: ids.approvalId, constraintHash: hashes.constraint } })
const outbox = () => ({ id: ids.outboxId, topic: "application.submit.dispatch", aggregateId: lease.sessionId,
  idempotencyKey: `application-submit:${dispatchDigest}`, payload: outboxPayload(), publishedAt: times.published, createdAt: times.outbox, attemptCount: 1 })

function fixture(options: { events?: Record<string, unknown>[]; approval?: ReturnType<typeof approval> | null; attempt?: Record<string, unknown>; outbox?: Record<string, unknown>; turn?: Record<string, unknown>; task?: Record<string, unknown>; root?: Record<string, unknown>; failAt?: string;
  dependency?: { consumed: boolean; fillerAttemptCount: number } } = {}) {
  const calls: string[] = [], order: string[] = [], eventQueries: Array<{ sql: string; params: unknown[] }> = []
  const taskHint = { id: ids.applicationTaskId, userId: lease.userId, jobId: ids.jobId, sessionId: lease.sessionId,
    fillTurnId: lease.turnId, fillTurnSessionId: lease.sessionId, fillTurnUserId: lease.userId }
  const taskState = { ...taskHint, workerTaskId: ids.workerTaskId, status: "submitted", checkpoint: "submission_verified",
    completedAt: times.terminal, error: null, question: null, jobStatus: "applied", workflowState: "submitted",
    appliedAt: times.terminal, url: "https://example.test/apply", ...options.task }
  const root = { id: ids.rootTaskId, status: "running", leaseOwner: lease.ownerId, attemptCount: 1,
    leaseExpiresAt: lease.leaseExpiresAt, interruptRequestedAt: null, completedAt: null, closedAt: null,
    nextAttemptAt: null, failureReason: null, ...options.root }
  const turn = { id: lease.turnId, source: "user", executionMode: "canonical_task_graph", status: "in_progress",
    rootTaskId: ids.rootTaskId, leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion,
    leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt, revision: 12, sessionStatus: "running",
    checkedAt, notStopped: true, notPaused: true, ...options.turn }
  const values = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push(sql)
    if (options.failAt && sql.includes(options.failAt)) throw new Error("database read failed")
    if (sql.includes("FROM \"agent_sessions\" WHERE")) return { rows: [{ id: lease.sessionId }] }
    if (sql.includes("FROM \"agent_turns\" WHERE")) return { rows: [{ id: lease.turnId }] }
    if (sql.includes("ORDER BY filler.\"id\" FOR UPDATE")) return { rows: [{ id: ids.fillerTaskId }] }
    if (sql.includes("SELECT \"sessionId\", \"fillTurnId\", \"fillTurnSessionId\"")) return { rows: [{ sessionId: lease.sessionId,
      fillTurnId: lease.turnId, fillTurnSessionId: lease.sessionId, fillTurnUserId: lease.userId }] }
    if (sql.includes("FROM \"Job\" WHERE")) return { rows: [{ id: ids.jobId }] }
    if (sql.includes("FROM \"application_tasks\" AS app JOIN \"Job\"")) return { rows: [taskState] }
    if (sql.includes("FROM \"application_tasks\" WHERE")) return { rows: [taskHint] }
    if (sql.includes("FROM \"submission_attempt\"") && sql.includes("FOR UPDATE")) return { rows: [options.attempt ?? attempt()] }
    if (sql.includes("FROM \"submission_attempt\"")) return { rows: [{ receiptId: ids.approvalId, userId: lease.userId,
      jobId: ids.jobId, constraintHash: hashes.constraint }] }
    if (sql.includes("WITH wall_clock AS MATERIALIZED")) return { rows: [turn] }
    if (sql.includes("FROM \"sub_agent_tasks\" AS root")) return { rows: [root] }
    const dependency = options.dependency
    if (sql.includes('FROM "agent_wait_conditions"')) return { rows: dependency?.consumed ? [
      { id: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", userId: lease.userId, sessionId: lease.sessionId, consumedAt: times.decided },
    ] : [] }
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return { rows: [{ id: ids.fillerTaskId, attemptCount: dependency?.fillerAttemptCount,
      taskType: "application_fill_for_review", status: "completed", completedAt: times.decided, leaseOwner: null, leaseExpiresAt: null,
      interruptRequestedAt: null, closedAt: null, nextAttemptAt: null, failureReason: null }] }
    if (sql.includes("FROM \"sub_agent_tasks\"")) return { rows: [{ id: ids.fillerTaskId, attemptCount: 2 }] }
    if (sql.includes("FROM \"application_task_events\"")) {
      if (params?.[1] === "reviewed_fill_dependency_wait_consumed") return { rows: dependency ? [{
        ...reviewedFillDependencyWaitReceipt({ ...ids, userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId },
          { waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", stepCount: 2, toolCallCount: 1, fillerTaskId: ids.fillerTaskId,
            fillerAttemptCount: dependency.fillerAttemptCount, waitStepId: "wait-step", waitToolCallId: "wait-call" }, times.decided),
        createdAt: times.decided,
      }] : [] }
      eventQueries.push({ sql, params: params ?? [] })
      const currentEvents = options.events ?? events()
      return { rows: currentEvents.filter(row => {
        const data = row.data as Record<string, unknown>
        return row.type === "reviewed_application_fill_browser_started"
          ? data.fillerTaskId === params?.[1] && String(data.attemptCount) === params?.[2]
          : data.approvalId === params?.[3] || data.receiptId === params?.[3] || data.workerTaskId === params?.[4]
      }) }
    }
    if (sql.includes("FROM \"agent_outbox\"")) return { rows: [options.outbox ?? outbox()] }
    throw new Error("unexpected SQL read")
  })
  const client = { query: vi.fn(async (sql: string, params?: unknown[]) => values(sql, params)) } as unknown as PoolClient
  const approvals = { inspectSubmissionInTransaction: vi.fn(async () => { order.push("approval"); return options.approval === undefined ? approval() as never : options.approval as never }) }
  mocks.sourceFence.mockImplementation(async () => { order.push("source") })
  mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source-turn" })
  mocks.material.mockImplementation(async () => { order.push("historical-material"); return { artifactHash: hashes.resource } })
  const readWithLease = (currentLease: typeof lease, parked?: typeof parkedSettledFillProof,
    onTerminalObservation?: (event: Readonly<Record<string, unknown>>) => void) =>
    readApprovedFillSettledTerminalProof(client, { lease: currentLease, ...ids, approvals, onTerminalObservation }, parked)
  return { client, calls, order, eventQueries, approvals,
    read: (parked?: typeof parkedSettledFillProof, onTerminalObservation?: (event: Readonly<Record<string, unknown>>) => void) =>
      readWithLease(lease, parked, onTerminalObservation),
    readWithLease,
    readExpired: (expiredLease: typeof lease) => readExpiredActiveReviewedFillSubmittedProof(client, {
      lease: expiredLease, ...ids, approvals, expectedTurnRevision: 12,
    }) }
}

beforeEach(() => { vi.clearAllMocks() })

describe("approved Fill settled terminal proof", () => {
  it("proves a submitted expired Turn only through its dedicated recovery reader", async () => {
    const expiredAt = new Date("2026-12-01T11:59:59.999Z")
    const expiredLease = { ...lease, leaseExpiresAt: expiredAt }
    await expect(fixture().readExpired(lease)).resolves.toBeNull()
    const test = fixture({ turn: { leaseExpiresAt: expiredAt }, root: { leaseExpiresAt: expiredAt } })
    await expect(test.readWithLease(expiredLease)).resolves.toBeNull()
    await expect(test.readExpired(expiredLease)).resolves.toMatchObject({
      userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId,
      applicationTaskId, jobId, executionId: "execution-a", sourceTurnId: "source-turn",
      terminalState: "completed", submittedResponsePresent: true,
    })
    expect(test.order).toContain("source")
    expect(test.order).toContain("approval")
    expect(test.order).toContain("historical-material")
  })

  it("rejects expired recovery without the same owner and durable submitted state", async () => {
    const expiredAt = new Date("2026-12-01T11:59:59.999Z")
    const expiredLease = { ...lease, leaseExpiresAt: expiredAt }
    const options = { turn: { leaseExpiresAt: expiredAt }, root: { leaseExpiresAt: expiredAt } }
    for (const mismatch of [{ userId: "user-b" }, { sessionId: "session-b" }, { turnId: "turn-b" }, { ownerId: "owner-b" }])
      await expect(fixture(options).readExpired({ ...expiredLease, ...mismatch })).resolves.toBeNull()
    await expect(fixture({ ...options, turn: { revision: 13 } }).readExpired(expiredLease)).resolves.toBeNull()
    await expect(fixture({ ...options, task: { status: "filling", checkpoint: "submission_request_started" } }).readExpired(expiredLease)).resolves.toBeNull()
    await expect(fixture({ ...options, task: { error: "submission_failed" } }).readExpired(expiredLease)).resolves.toBeNull()
    await expect(fixture({ ...options, turn: { leaseExpiresAt: expiredAt, notStopped: false } }).readExpired(expiredLease)).resolves.toBeNull()
    await expect(fixture({ ...options, turn: { leaseExpiresAt: expiredAt, notPaused: false } }).readExpired(expiredLease)).resolves.toBeNull()

    const changedExecution = events().map(row => row.type === "submission_execution_settled"
      ? { ...row, data: { ...(row.data as Record<string, unknown>), executionId: "foreign-execution" } } : row)
    await expect(fixture({ ...options, events: changedExecution }).readExpired(expiredLease)).resolves.toBeNull()
    const wrongSource = fixture(options)
    mocks.selection.mockResolvedValueOnce({ kind: "selected", sourceTurnId: "foreign-source" })
    await expect(wrongSource.readExpired(expiredLease)).resolves.toBeNull()
  })

  it("reports only the validated first terminal observation without altering the proof", async () => {
    const observed = vi.fn((_event: Readonly<Record<string, unknown>>) => {}), test = fixture(), before = await test.read(), proof = await test.read(undefined, observed)
    const terminal = events().find(row => row.type === "submission_terminal_observed")!
    const digest = reviewedFillAccountingTerminalEventDigest({ ...terminal, taskId: applicationTaskId })
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(proof).toEqual(before)
    expect(observed).toHaveBeenCalledOnce()
    expect(observed).toHaveBeenCalledWith({ ...terminal, taskId: applicationTaskId })
    expect(reviewedFillAccountingTerminalEventDigest(observed.mock.calls[0]?.[0])).toBe(digest)
    expect(Object.keys(proof ?? {})).not.toContain("terminalEventDigest")
    const isolated = await fixture().read(undefined, event => {
      Object.assign(event.data as Record<string, unknown>, { attemptsMade: 9 })
      const observedAt = event.createdAt as Date
      observedAt.setTime(0)
    })
    expect(isolated).toEqual(before)
  })
  it("does not report invalid or incomplete proof and propagates an observer failure", async () => {
    const observed = vi.fn(), wrong = events().map(row => row.type === "submission_terminal_observed" ? { ...row, actor: "user" } : row)
    expect(await fixture({ events: wrong }).read(undefined, observed)).toBeNull()
    expect(await fixture({ outbox: { ...outbox(), publishedAt: null } }).read(undefined, observed)).toBeNull()
    expect(observed).not.toHaveBeenCalled()
    await expect(fixture().read(undefined, () => { throw new Error("observer failed") })).rejects.toThrow("observer failed")
  })
  it("uses the idle waiting root only with the private nomination reader and keeps the final read strict", async () => {
    const root = { status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null }
    const test = fixture({ root, turn: { sessionStatus: "completed" } })
    await expect(test.read()).resolves.toBeNull()
    await expect(test.read(parkedSettledFillProof)).resolves.toMatchObject({ rootTaskId, terminalEventId: "event-terminal" })
    await expect(fixture().read(parkedSettledFillProof)).resolves.toBeNull()
    await expect(fixture({ root: { ...root, leaseExpiresAt: new Date(1) } }).read(parkedSettledFillProof)).resolves.toBeNull()
  })

  it("does not use a dependency Root and the submitted result as proof of the dependency closure", async () => {
    const root = { status: "waiting", leaseOwner: null, leaseExpiresAt: null, result: {
      status: "waiting_for_dependency", stepCount: 2, toolCallCount: 1, finalItemId: null, waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a",
    } }
    const test = fixture({ root })
    await expect(test.read()).resolves.toBeNull()
    await expect(test.read(parkedSettledFillProof)).resolves.toBeNull()
  })

  it("proves the same dependency before and after the original Root rebind", async () => {
    const result = { status: "waiting_for_dependency", stepCount: 2, toolCallCount: 1, finalItemId: null, waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a" }
    const dependency = { consumed: true, fillerAttemptCount: 2 }
    const parked = fixture({ root: { status: "waiting", leaseOwner: null, leaseExpiresAt: null, result }, dependency })
    await expect(parked.read(parkedSettledFillProof)).resolves.toMatchObject({ fillerTaskId: ids.fillerTaskId, terminalEventId: "event-terminal" })
    const rebound = fixture({ root: { result }, dependency })
    await expect(rebound.read()).resolves.toMatchObject({ fillerTaskId: ids.fillerTaskId, terminalEventId: "event-terminal" })
    await expect(fixture({ root: { result }, dependency: { ...dependency, consumed: false } }).read()).resolves.toBeNull()
    await expect(fixture({ root: { result }, dependency: { ...dependency, fillerAttemptCount: 1 } }).read()).resolves.toBeNull()
  })

  it("returns a frozen exact proof only after queue, consumed scope, material, and local success agree", async () => {
    const test = fixture(), result = await test.read()
    expect(test.order).toEqual(["source", "approval", "historical-material"])
    expect(result).toMatchObject({ schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1",
      applicationTaskId: ids.applicationTaskId, jobId: ids.jobId, approvalId: ids.approvalId, terminalState: "completed",
      sourceTurnId: "source-turn", reviewedArtifactVersion: 3, workerTaskId: ids.workerTaskId, outboxId: ids.outboxId })
    expect(Object.isFrozen(result)).toBe(true)
    expect(test.order).toEqual(["source", "approval", "historical-material"])
    expect(test.calls.every(sql => !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(true)
    expect(mocks.sourceFence).toHaveBeenCalledWith(test.client, [lease.userId])
    expect(mocks.material).toHaveBeenCalledWith(expect.objectContaining({ client: test.client, sourceTurnId: "source-turn", currentSource: false }))
    expect(test.eventQueries[0]?.sql).toContain("\"data\"->>'approvalId'=$4")
    expect(test.eventQueries[0]?.sql).toContain("\"data\"->>'workerTaskId'=$5")
    expect(test.eventQueries[0]?.sql).toContain("\"data\"->>'attemptCount'=$3")
    expect(test.eventQueries[0]?.params.slice(0, 5)).toEqual([ids.applicationTaskId, ids.fillerTaskId, "2", ids.approvalId, ids.workerTaskId])
    expect(test.eventQueries[0]?.sql).toContain("LIMIT 12")
    const locks = [
      test.calls.findIndex(sql => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")),
      test.calls.findIndex(sql => sql.includes('FROM "agent_turns" WHERE') && sql.includes("FOR UPDATE")),
      test.calls.findIndex(sql => sql.includes('ORDER BY filler."id" FOR UPDATE')),
      test.calls.findIndex(sql => sql.includes('SELECT "sessionId", "fillTurnId"') && sql.includes("FOR UPDATE")),
      test.calls.findIndex(sql => sql.includes('FROM "Job" WHERE') && sql.includes("FOR UPDATE")),
      test.calls.findIndex(sql => sql.includes('FROM "submission_attempt"') && sql.includes("FOR UPDATE")),
    ]
    expect(locks.every(index => index >= 0)).toBe(true)
    expect(locks).toEqual([...locks].sort((a, b) => a - b))
    expect(test.approvals.inspectSubmissionInTransaction).toHaveBeenCalledWith(test.client, ids.approvalId,
      expect.objectContaining({ applicationTaskId: ids.applicationTaskId, constraintHash: hashes.constraint }), expect.any(Date))
  })

  it.each([
    ["failed terminal queue receipt", () => events().map(row => row.type === "submission_terminal_observed" ? { ...row, data: { ...(row.data as object), terminalState: "failed", attemptsMade: 3 } } : row)],
    ["duplicate terminal receipt", () => [...events(), events().at(-1)!]],
    ["foreign terminal attempt", () => events().map(row => row.type === "submission_terminal_observed" ? { ...row, data: { ...(row.data as object), workerTaskId: "other-worker" } } : row)],
    ["historical source drift", () => events().map(row => row.type === "reviewed_application_fill_browser_started" ? { ...row, data: { ...(row.data as object), sourceTurnId: "stale-source" } } : row)],
  ])("fails closed on %s", async (_label, change) => {
    const test = fixture({ events: change() })
    await expect(test.read()).resolves.toBeNull()
  })

  it("ignores a prior completed attempt with disjoint Fill, worker, and approval identities", async () => {
    const prior = events().map(row => ({ ...row, id: `prior-${row.id}`, data: {
      ...(row.data as Record<string, unknown>), fillTurnId: "prior-fill", workerTaskId: "prior-worker",
      approvalId: "prior-approval", receiptId: "prior-approval", fillerTaskId: "prior-filler", attemptCount: 1,
    } }))
    await expect(fixture({ events: [...prior, ...events()] }).read()).resolves.not.toBeNull()
  })

  it("accepts queue delivery before outbox acknowledgement and skewed approval timestamps", async () => {
    const skewedApproval = { ...approval(), decidedAt: new Date("2026-12-01T12:00:01.000Z"),
      consumedAt: new Date("2026-12-01T12:00:02.000Z") }
    await expect(fixture({ approval: skewedApproval, outbox: outbox() }).read()).resolves.not.toBeNull()
  })

  it("requires the native provider confirmation to identify this exact ApplicationTask", async () => {
    await expect(fixture({ attempt: { ...attempt(), responseRef: "application:another-task" } }).read()).resolves.toBeNull()
  })

  it("rejects an approved but unconsumed receipt and a mismatched outbox identity", async () => {
    await expect(fixture({ approval: approval("approved") }).read()).resolves.toBeNull()
    await expect(fixture({ outbox: { ...outbox(), aggregateId: "foreign-session" } }).read()).resolves.toBeNull()
  })

  it("requires exact current Root/Turn ownership, no Stop or unresolved pause, and final task/job state", async () => {
    await expect(fixture({ turn: { leaseVersion: lease.leaseVersion + 1 } }).read()).resolves.toBeNull()
    await expect(fixture({ turn: { notStopped: false } }).read()).resolves.toBeNull()
    await expect(fixture({ turn: { notPaused: false } }).read()).resolves.toBeNull()
    await expect(fixture({ task: { checkpoint: "submission_uncertain" } }).read()).resolves.toBeNull()
  })

  it("propagates operational reads and treats only known approval absence as ineligible", async () => {
    await expect(fixture({ failAt: "FROM \"submission_attempt\"" }).read()).rejects.toThrow("database read failed")
    const unavailable = fixture()
    unavailable.approvals.inspectSubmissionInTransaction.mockRejectedValueOnce(new Error("inspector failed"))
    await expect(unavailable.read()).rejects.toThrow("inspector failed")
    const absent = fixture()
    absent.approvals.inspectSubmissionInTransaction.mockRejectedValueOnce(new ApprovalStoreError("approval_not_found", "missing"))
    await expect(absent.read()).resolves.toBeNull()
  })
})
