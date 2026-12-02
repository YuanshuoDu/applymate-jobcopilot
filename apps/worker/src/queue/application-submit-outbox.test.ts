import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Pool } from "pg"
import { drainApplicationSubmitOutbox, startApplicationSubmitOutboxPublisher, APPLICATION_SUBMIT_OUTBOX_TOPIC } from "./application-submit-outbox.js"
import { settledFillResumeAttachment } from "./application-submit-settled-resume-attachment.js"
import { prepareApplicationSubmitOutboxOwnerScope } from "./application-submit-outbox-owner-scope.js"
import type { ApplyTaskSubmitPayload } from "@jobcopilot/shared"

const mockReconcileClaimedSubmissionUncertain = vi.hoisted(() => vi.fn().mockResolvedValue(true))
const mockStage = vi.hoisted(() => vi.fn())
vi.mock("../db/submission-guard.js", () => ({ reconcileClaimedSubmissionUncertain: mockReconcileClaimedSubmissionUncertain }))
vi.mock("./settled-approved-fill-resume-outbox.js", () => ({ stageSettledApprovedFillResumeInTransaction: mockStage }))

const identity = {
  applicationTaskId: "application-1", userId: "user-1", jobId: "job-1", sessionId: "session-1",
  fillTurnId: "turn-1", receiptId: "approval-1", constraintHash: "a".repeat(64),
}
const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
const workerTaskId = `apply-submit-${digest}`
const payload: ApplyTaskSubmitPayload = {
  ...identity, operation: "submit", applyUrl: "https://jobs.example/apply", personaId: "server-side", resumePath: "",
}
const intent = { ...identity, workerTaskId, submitPayload: payload }
const topic = APPLICATION_SUBMIT_OUTBOX_TOPIC
const terminalEventId = "terminal-observed-1"
const completedProof = { ...identity, approvalId: identity.receiptId, workerTaskId, terminalState: "completed", attemptsMade: 3, attempts: 3 }
const makeOutbox = () => ({
  id: `application-submit-outbox-${digest}`, topic, aggregateId: identity.sessionId,
  idempotencyKey: `application-submit:${digest}`, payload: intent,
  attemptCount: 0, publishedAt: null as Date | null, lastError: null as string | null,
})
type FixtureOptions = { turnId?: string; checkpoint?: string; taskStatus?: string; jobWorkflow?: string; failAckOnce?: boolean; failRemoveOnce?: boolean; removeDeletesJob?: boolean; jobState?: string; paused?: boolean; lock?: string | null; approvalExpired?: boolean; approvalProblem?: "missing" | "revoked" | "mismatched"; accountStatus?: string; terminalOnRollback?: boolean; attemptsMade?: number; attempts?: number }
  & { jobStatus?: string; terminalProof?: unknown; data?: unknown; lockedData?: unknown; failPendingScanOnce?: boolean;
    duplicateTerminalProof?: boolean; attemptEvidence?: Record<string, unknown>; approvalEvidence?: Record<string, unknown>;
    losePublishedCommitOnce?: boolean }

function makeFixture(options: FixtureOptions = {}) {
  const state = {
    outbox: { ...makeOutbox(), payload: options.data ?? intent },
    task: { status: options.taskStatus ?? "filling", checkpoint: options.checkpoint ?? "submission_authorized",
      workerTaskId, sessionId: identity.sessionId, fillTurnId: options.turnId ?? identity.fillTurnId },
    job: { status: options.jobStatus ?? "saved", workflowState: options.jobWorkflow ?? "queued" },
    terminalProof: options.terminalProof,
  }
  let transactionSnapshot: typeof state | null = null
  let tenant: unknown
  let failPendingScanOnce = options.failPendingScanOnce ?? false
  let failAckOnce = options.failAckOnce ?? false
  let failRemoveOnce = options.failRemoveOnce ?? false
  let losePublishedCommitOnce = options.losePublishedCommitOnce ?? false
  let jobState = options.jobState ?? "waiting"
  const jobs = new Map<string, { id: string; data: ApplyTaskSubmitPayload; attemptsMade: number; opts: { attempts: number }; getState: () => Promise<string>; retry: (state: string, opts: unknown) => Promise<void>; remove: () => Promise<void> }>()
  const makeJob = (id: string, data: ApplyTaskSubmitPayload) => ({ id, data,
    attemptsMade: options.attemptsMade ?? 3, opts: { attempts: options.attempts ?? 3 },
    getState: vi.fn(async () => jobState), retry: vi.fn(async () => { jobState = "waiting" }), remove: vi.fn(async () => {
      if (failRemoveOnce) { failRemoveOnce = false; throw new Error("injected terminal job removal failure") }
      if (options.failRemoveOnce || options.removeDeletesJob) jobs.delete(id)
    }) })
  const client = {
    query: vi.fn(async (rawSql: string, values: unknown[] = []) => {
      const sql = rawSql.replace(/\s+/g, " ").trim()
      if (sql === "BEGIN") { tenant = undefined; transactionSnapshot = structuredClone(state); return result([]) }
      if (sql === "COMMIT") {
        const losesResponse = losePublishedCommitOnce && transactionSnapshot?.outbox.publishedAt === null && state.outbox.publishedAt !== null
        tenant = undefined
        transactionSnapshot = null
        if (losesResponse) { losePublishedCommitOnce = false; throw new Error("lost acknowledgement COMMIT response") }
        return { ...result([]), command: "COMMIT" }
      }
      if (sql === "ROLLBACK") {
        if (transactionSnapshot) {
          Object.assign(state.outbox, transactionSnapshot.outbox); Object.assign(state.task, transactionSnapshot.task); Object.assign(state.job, transactionSnapshot.job)
          state.terminalProof = transactionSnapshot.terminalProof
        }
        transactionSnapshot = null
        if (options.terminalOnRollback) state.outbox.lastError = "terminal:concurrent_drain"
        tenant = undefined
        return { ...result([]), command: "ROLLBACK" }
      }
      if (sql.startsWith("SELECT set_config(")) { tenant = values[1]; return result([]) }
      if (sql.includes("row_security_active")) return result([{ scoped: true }])
      if (sql.includes("has_column_privilege")) return result([{ writable: true }])
      if (sql.includes('AS "ownerId"')) {
        expect(tenant).toBe(values[3])
        expect(sql.split('FROM')[0]).not.toContain("payload")
        if (failPendingScanOnce && Number(values[1]) > 0 && !sql.includes('"publishedAt" IS NOT NULL')) {
          failPendingScanOnce = false
          throw new Error("Injected pending scan error with a private identity")
        }
        const matches = values[0] === topic && Number(values[1]) > 0 && values[3] === identity.userId
          && (state.outbox.publishedAt !== null) === sql.includes('"publishedAt" IS NOT NULL')
          && !state.outbox.lastError?.startsWith("terminal:") && (values[2] === null || state.outbox.id > String(values[2]))
        return result(matches ? [{ id: state.outbox.id, ownerId: identity.userId }] : [])
      }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('WHERE "topic" = $1')) {
        const matches = values[0] === topic && (sql.includes('"publishedAt" IS NOT NULL')
          ? state.outbox.publishedAt !== null && !state.outbox.lastError?.startsWith("terminal:")
          : state.outbox.publishedAt === null && !state.outbox.lastError?.startsWith("terminal:"))
          && (values[2] === null || state.outbox.id > String(values[2]))
        return result(matches ? [{ id: state.outbox.id, topic, aggregateId: state.outbox.aggregateId,
          idempotencyKey: state.outbox.idempotencyKey, payload: state.outbox.payload }] : [])
      }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('WHERE "id" = $1')) {
        if (sql.includes("submit_session")) expect(tenant).toBe(values[2])
        const matches = (values.length < 3 || values[2] === identity.userId) && values[0] === state.outbox.id && values[1] === topic && (sql.includes('"publishedAt" IS NOT NULL')
          ? state.outbox.publishedAt !== null
          : state.outbox.publishedAt === null && !state.outbox.lastError?.startsWith("terminal:"))
        const data = sql.endsWith("FOR UPDATE") ? options.lockedData ?? state.outbox.payload : state.outbox.payload
        return result(matches ? [{ id: state.outbox.id, topic, aggregateId: state.outbox.aggregateId,
          idempotencyKey: state.outbox.idempotencyKey, payload: data }] : [])
      }
      if (sql.startsWith("SELECT") && sql.includes('FROM "agent_sessions"')) return result([{ id: identity.sessionId }])
      if (sql.includes('FROM "agent_turns"')) return result([{ id: identity.fillTurnId }])
      if (sql.includes('FROM "sub_agent_tasks" AS filler')) return result([{ id: "filler-1" }])
      if (sql.includes('SELECT "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId" FROM "application_tasks"')) {
        return result([{ sessionId: identity.sessionId, fillTurnId: state.task.fillTurnId,
          fillTurnSessionId: identity.sessionId, fillTurnUserId: identity.userId }])
      }
      if (sql.startsWith('SELECT "status", "checkpoint" FROM "application_tasks"')) {
        const exact = values[0] === identity.applicationTaskId && values[1] === identity.userId && values[2] === identity.jobId
          && values[3] === state.task.sessionId && values[4] === state.task.fillTurnId && values[5] === workerTaskId
        return result(exact ? [{ status: state.task.status, checkpoint: state.task.checkpoint }] : [])
      }
      if (sql.startsWith('SELECT 1 FROM "application_tasks"')) {
        const exactClaim = values[0] === identity.applicationTaskId && values[1] === identity.userId && values[2] === identity.jobId
          && values[3] === identity.sessionId && values[4] === identity.fillTurnId && values[5] === workerTaskId
          && state.task.status === "filling" && ["browser_active", "submission_request_started"].includes(state.task.checkpoint)
        return result(exactClaim ? [{ id: identity.applicationTaskId }] : [])
      }
      if (sql.includes('FROM "Job"') && sql.includes('SELECT "id"')) return result([{ id: identity.jobId }])
      if (sql.includes('SELECT "status", "checkpoint", "workerTaskId" FROM "application_tasks"')) {
        const exact = values[0] === identity.applicationTaskId && values[1] === identity.userId && values[2] === identity.jobId
          && values[3] === state.task.sessionId && values[4] === state.task.fillTurnId
        return result(exact ? [{ ...state.task }] : [])
      }
      if (sql.includes('SELECT "status", "workflowState" FROM "Job"')) return result([{ ...state.job }])
      if (sql.includes('SELECT "status", "workflowState", "appliedAt" FROM "Job"')) return result([{ ...state.job, appliedAt: new Date() }])
      if (sql.includes('SELECT "accountStatus" FROM "User"')) return result([{ accountStatus: options.accountStatus ?? "active" }])
      if (sql.includes('FROM "submission_attempt"')) return result([{ id: "submitted-attempt", userId: identity.userId, jobId: identity.jobId,
        receiptId: identity.receiptId, constraintHash: identity.constraintHash, artifactHash: "b".repeat(64), state: "submitted",
        responseRef: `application:${identity.applicationTaskId}`, errorCode: null, ...options.attemptEvidence }])
      if (sql.includes('FROM "agent_approvals"') && sql.includes('"resourceHash"')) return result([{
        id: identity.receiptId, userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, taskId: identity.applicationTaskId,
        jobId: identity.jobId, type: "submit_application", toolCallId: `application-submit:${identity.applicationTaskId}`,
        status: "consumed", scopeHash: identity.constraintHash, resourceHash: "b".repeat(64), consumedAt: new Date(),
        payload: { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId },
        ...options.approvalEvidence,
      }])
      if (sql.includes('FROM "agent_approvals"')) return options.approvalProblem ? result([], 0) : result([{ expired: options.approvalExpired ?? false }], 1)
      if (sql.includes('FROM "application_task_events"') && sql.includes("submission_terminal_observed")) {
        if (!state.terminalProof) return result([])
        const proof = { id: terminalEventId, data: state.terminalProof }
        return result(options.duplicateTerminalProof ? [proof, { ...proof, id: "duplicate-observation" }] : [proof])
      }
      if (sql.includes('FROM "application_task_events"')) return result([{ id: "queued-event" }])
      if (sql.startsWith("UPDATE application_tasks SET status = 'waiting_for_authorization'")) {
        state.task.status = "waiting_for_authorization"; state.task.checkpoint = "form_filled"; return result([], 1)
      }
      if (sql.startsWith('UPDATE "Job" SET "workflowState" = \'ready_to_apply\'')) {
        state.job.workflowState = "ready_to_apply"; return result([], 1)
      }
      if (sql.startsWith("INSERT INTO application_task_events")) return result([], 1)
      if (sql.startsWith('INSERT INTO "application_task_events"') && sql.includes("submission_terminal_observed")) {
        state.terminalProof = JSON.parse(String(values[1])) as unknown
        return result([], 1)
      }
      if (sql.startsWith('UPDATE "agent_outbox"') && sql.includes("submit_session")) {
        expect(tenant).toBe(values[values.length - 3])
        if (tenant !== identity.userId || values.at(-2) !== state.outbox.idempotencyKey ||
          String(values.at(-1)) !== JSON.stringify(state.outbox.payload)) return result([], 0)
      }
      if (sql.startsWith('UPDATE "agent_outbox"') && sql.includes('"publishedAt" = CURRENT_TIMESTAMP')) {
        if (failAckOnce) { failAckOnce = false; throw new Error("injected acknowledgement failure") }
        state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
        state.outbox.attemptCount += 1; state.outbox.lastError = null
        return result([], 1)
      }
      if (sql.startsWith('UPDATE "agent_outbox"')) {
        if (sql.includes("NOT LIKE 'terminal:%'") && state.outbox.lastError?.startsWith("terminal:")) return result([], 0)
        state.outbox.attemptCount += 1; state.outbox.lastError = String(values[3])
        return result([], 1)
      }
      throw new Error(`Unhandled test SQL: ${sql}`)
    }),
    release: vi.fn(),
  }
  const redis = { get: vi.fn(async (_key?: string) => options.lock ?? null) }
  const queue = {
    getJob: vi.fn(async (jobId: string) => jobs.get(jobId)),
    add: vi.fn(async (_name: string, data: ApplyTaskSubmitPayload, opts: { jobId: string }) => {
      jobState = "waiting"
      const job = makeJob(opts.jobId, data); jobs.set(opts.jobId, job); return job
    }),
    isPaused: vi.fn(async () => options.paused ?? false),
    toKey: vi.fn((key: string) => `bull:apply:${key}`),
    client: Promise.resolve(redis),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool
  return { state, pool, client, queue, redis, jobs, makeJob, getTerminalProof: () => state.terminalProof,
    setJobState: (value: string) => { jobState = value } }
}
function result<Row>(rows: unknown[], rowCount = rows.length) { return { rows: rows as Row[], rowCount } }

describe("application submit outbox publisher", () => {
  beforeEach(() => {
    mockReconcileClaimedSubmissionUncertain.mockReset().mockResolvedValue(true)
    mockStage.mockReset().mockResolvedValue("staged")
  })

  it.each(["retained", "already pruned"])("passes the exact private attachment through startup with a %s completed delivery", async delivery => {
    const fixture = makeFixture({
      taskStatus: "submitted", checkpoint: "submission_verified", jobStatus: "applied", jobWorkflow: "submitted",
      jobState: "completed", removeDeletesJob: true, terminalProof: delivery === "already pruned" ? completedProof : undefined,
    })
    fixture.state.outbox.publishedAt = new Date()
    const job = fixture.makeJob(workerTaskId, payload)
    if (delivery === "retained") fixture.jobs.set(workerTaskId, job)
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      _pool: unknown, _scope: unknown, _worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => validate(fixture.client))

    const publisher = startApplicationSubmitOutboxPublisher(fixture.pool, fixture.queue as never, {
      pollMs: 30_000, settledFillResumeAttachment,
    })
    await publisher.close()

    expect(mockStage).toHaveBeenCalledExactlyOnceWith(fixture.client, intent, terminalEventId)
    expect(fixture.getTerminalProof()).toEqual(completedProof)
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.retry).not.toHaveBeenCalled()
    expect(job.remove).toHaveBeenCalledTimes(delivery === "retained" ? 1 : 0)
  })

  it("keeps a published success recoverable when its private attachment throws", async () => {
    const fixture = makeFixture({
      taskStatus: "submitted", checkpoint: "submission_verified", jobStatus: "applied", jobWorkflow: "submitted",
      jobState: "completed", removeDeletesJob: true, terminalProof: completedProof,
    })
    fixture.state.outbox.publishedAt = new Date()
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      _pool: unknown, _scope: unknown, _worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => validate(fixture.client))
    const failure = new Error("unconfirmed private insert")
    mockStage.mockRejectedValueOnce(failure).mockResolvedValueOnce("duplicate")

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, settledFillResumeAttachment)).rejects.toBe(failure)
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(job.remove).not.toHaveBeenCalled()
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, settledFillResumeAttachment)).resolves.toBe(0)
    expect(mockStage).toHaveBeenCalledTimes(2)
    expect(job.remove).toHaveBeenCalledOnce()
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("types the initial null outbox cursor as text", async () => {
    const fixture = makeFixture()

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(1)

    const pageQuery = fixture.client.query.mock.calls.find(([statement, values]) =>
      statement.includes('FROM "agent_outbox"') && statement.includes('WHERE "topic" = $1') && values?.[2] === null)
    expect(pageQuery?.[0]).toContain("$3::text IS NULL OR \"id\" > $3::text")
  })

  it("recovers Redis-accepted delivery after the database acknowledgement fails", async () => {
    const fixture = makeFixture({ failAckOnce: true })
    fixture.queue.add.mockImplementationOnce(async (_name, data, options) => {
      const sql = fixture.client.query.mock.calls.map(([statement]) => statement.replace(/\s+/g, " ").trim())
      const attemptSql = sql.slice(sql.lastIndexOf("BEGIN") + 1)
      expect(attemptSql.some(statement => statement.includes('FROM "agent_sessions"') && statement.includes("FOR UPDATE"))).toBe(true)
      expect(attemptSql.some(statement => statement.includes('FROM "agent_turns"') && statement.includes("FOR UPDATE"))).toBe(true)
      expect(attemptSql.some(statement => statement.includes('FROM "sub_agent_tasks" AS filler') && statement.includes("FOR UPDATE OF filler"))).toBe(true)
      expect(attemptSql.some(statement => statement.includes('FROM "application_tasks"') && statement.includes("FOR UPDATE"))).toBe(true)
      expect(attemptSql.some(statement => statement.includes('FROM "Job"') && statement.includes("FOR UPDATE"))).toBe(true)
      expect(attemptSql).not.toContain("COMMIT")
      const job = fixture.makeJob(options.jobId, data)
      fixture.jobs.set(options.jobId, job)
      return job
    })
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).rejects.toThrow("injected acknowledgement failure")
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.jobs.has(workerTaskId)).toBe(true)

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(1)
    expect(fixture.queue.add).toHaveBeenCalledTimes(1)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(3)
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
  })

  it("recovers an ack-failed exact claim after terminal delivery without requeueing it", async () => {
    const fixture = makeFixture({ failAckOnce: true })
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).rejects.toThrow("injected acknowledgement failure")
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.jobs.has(workerTaskId)).toBe(true)

    fixture.state.task.status = "filling"
    fixture.state.task.checkpoint = "browser_active"
    fixture.state.job.workflowState = "submitting"
    fixture.setJobState("completed")
    const queueLookupsBeforeRecovery = fixture.queue.getJob.mock.calls.length
    mockReconcileClaimedSubmissionUncertain.mockImplementationOnce(async (...args: unknown[]) => {
      expect(args).toHaveLength(4)
      expect(args[1]).toMatchObject({ applicationTaskId: identity.applicationTaskId, approvalId: identity.receiptId })
      expect(args[2]).toBe(workerTaskId)
      expect(args[3]).toBeTypeOf("function")
      expect(fixture.queue.getJob).toHaveBeenCalledTimes(queueLookupsBeforeRecovery + 2)
      const isCurrentTerminalDelivery = args[3] as (client: unknown) => Promise<boolean>
      expect(await isCurrentTerminalDelivery({ query: fixture.client.query })).toBe(true)
      expect(fixture.queue.getJob).toHaveBeenCalledTimes(queueLookupsBeforeRecovery + 4)
      fixture.state.task.status = "waiting_for_user"
      fixture.state.task.checkpoint = "submission_uncertain"
      return true
    })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(mockReconcileClaimedSubmissionUncertain).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        applicationTaskId: identity.applicationTaskId,
        userId: identity.userId,
        jobId: identity.jobId,
        sessionId: identity.sessionId,
        fillTurnId: identity.fillTurnId,
        approvalId: identity.receiptId,
        constraintHash: identity.constraintHash,
      }), workerTaskId, expect.any(Function),
    )
    expect(fixture.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "submission_uncertain" })
    expect(fixture.state.job.workflowState).toBe("submitting")
    expect(fixture.queue.add).toHaveBeenCalledTimes(1)
    expect(fixture.jobs.get(workerTaskId)?.retry).not.toHaveBeenCalled()
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.state.outbox.lastError).toBe("terminal:terminal_submit_reconciled")
  })

  it("terminalizes an intent after its fill Turn is superseded without publishing it", async () => {
    const fixture = makeFixture({ turnId: "successor-turn" })
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_superseded")
  })

  it("never re-adds an intent once its exact Worker claim advanced the task", async () => {
    const fixture = makeFixture({ checkpoint: "browser_active", jobWorkflow: "submitting" })
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(mockReconcileClaimedSubmissionUncertain).toHaveBeenCalledOnce()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.state.outbox.lastError).toBe("terminal:terminal_submit_reconciled")
  })

  it("re-adds an evicted published intent with the same stable ID while its exact attempt is still pre-claim", async () => {
    const fixture = makeFixture()
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(1)
    expect(fixture.queue.add).toHaveBeenCalledWith("apply", payload, expect.objectContaining({ jobId: workerTaskId }))
    expect(fixture.jobs.has(workerTaskId)).toBe(true)
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
  })

  it.each(["completed", "failed"]) ("requeues the exact retained %s job in place after confirming its lock is absent", async state => {
    const fixture = makeFixture({ jobState: state })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(1)
    expect(job.retry).toHaveBeenCalledWith(state, { resetAttemptsMade: true, resetAttemptsStarted: true })
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.queue.toKey).toHaveBeenCalledWith(`${workerTaskId}:lock`)
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
  })

  it.each([
    { taskStatus: "submitting", checkpoint: "browser_active", jobWorkflow: "submitting" },
    { taskStatus: "submission_uncertain", checkpoint: "submission_request_started", jobWorkflow: "submission_uncertain" },
    { taskStatus: "filling", checkpoint: "submission_request_started", jobWorkflow: "submitting" },
    { taskStatus: "completed", checkpoint: "submitted", jobWorkflow: "applied" },
    { turnId: "successor-turn" },
  ])("does not redispatch after claim or uncertainty ($taskStatus/$checkpoint)", async options => {
    const fixture = makeFixture(options)
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.lastError).toMatch(/^terminal:/)
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
    const lookups = fixture.queue.getJob.mock.calls.length
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(lookups)
  })

  it("skips terminal-job recovery while its exact BullMQ lock still exists", async () => {
    const fixture = makeFixture({ jobState: "failed", lock: "active-token" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(job.retry).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("keeps a claimed published intent scan-eligible while its exact job is active", async () => {
    const fixture = makeFixture({ taskStatus: "submitting", checkpoint: "browser_active", jobWorkflow: "submitting", jobState: "active", lock: "active-token" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
  })

  it("does not scan or publish while the queue is paused", async () => {
    const fixture = makeFixture({ paused: true })
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.getJob).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.publishedAt).toBeNull()
  })

  it("does not recover a same-ID job whose submit identity differs", async () => {
    const fixture = makeFixture()
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, { ...payload, applyUrl: "https://other.example/apply" })
    fixture.jobs.set(workerTaskId, job)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(job.retry).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.lastError).toBe("terminal:queue_job_identity_mismatch")
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
    const lookups = fixture.queue.getJob.mock.calls.length
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(lookups)
  })

  it("terminalizes a Queue.add result whose BullMQ job ID differs from the persisted attempt ID", async () => {
    const fixture = makeFixture()
    fixture.queue.add.mockImplementationOnce(async (_name, data) => fixture.makeJob(`unexpected-${workerTaskId}`, data))

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.queue.add).toHaveBeenCalledWith("apply", payload, expect.objectContaining({ jobId: workerTaskId }))
    expect(fixture.state.outbox.publishedAt).toBeNull()
    expect(fixture.state.outbox.lastError).toBe("terminal:queue_job_identity_mismatch")
  })

  it("returns an exact expired preclaim attempt for fresh authorization", async () => {
    const fixture = makeFixture({ approvalExpired: true })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.state.task).toMatchObject({ status: "waiting_for_authorization", checkpoint: "form_filled" })
    expect(fixture.state.job).toEqual({ status: "saved", workflowState: "ready_to_apply" })
    expect(fixture.state.outbox.lastError).toBe("terminal:approval_expired")
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.client.query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO application_task_events"))).toBe(true)
  })

  it("keeps terminal cleanup retryable when exact job removal fails once", async () => {
    const fixture = makeFixture({ taskStatus: "waiting_for_user", checkpoint: "submission_uncertain", jobWorkflow: "submitting",
      jobState: "completed", failRemoveOnce: true })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (...args: unknown[]) => {
      const validateDelivery = args[3] as ((client: unknown) => Promise<boolean>) | undefined
      return validateDelivery ? validateDelivery({ query: fixture.client.query }) : true
    })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never))
      .rejects.toThrow("injected terminal job removal failure")
    expect(fixture.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "submission_uncertain" })
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.getTerminalProof()).toMatchObject({ ...identity, workerTaskId, terminalState: "completed" })
    expect(fixture.jobs.get(workerTaskId)).toBe(job)
    expect(job.id).toBe(workerTaskId)
    expect(job.data).toEqual(payload)
    expect(await job.getState()).toBe("completed")
    expect(await (await fixture.queue.client).get(fixture.queue.toKey(`${workerTaskId}:lock`))).toBeNull()
    expect(job.remove).toHaveBeenCalledOnce()
    const proofInsert = fixture.client.query.mock.calls.findIndex(([sql]) => String(sql).includes('INSERT INTO "application_task_events"') && String(sql).includes("submission_terminal_observed"))
    expect(proofInsert).toBeGreaterThanOrEqual(0)
    expect(fixture.client.query.mock.invocationCallOrder[proofInsert]).toBeLessThan(job.remove.mock.invocationCallOrder[0]!)
    expect(fixture.queue.add).not.toHaveBeenCalled()

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(job.remove).toHaveBeenCalledTimes(2)
    expect(fixture.jobs.has(workerTaskId)).toBe(false)
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
    expect(fixture.client.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "application_task_events"') && String(sql).includes("submission_terminal_observed"))).toHaveLength(1)
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("keeps the outbox retryable when a lock appears at post-proof cleanup", async () => {
    const fixture = makeFixture({ taskStatus: "waiting_for_user", checkpoint: "submission_uncertain", jobWorkflow: "submitting",
      jobState: "completed", removeDeletesJob: true })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    fixture.redis.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce("late-lock")
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (...args: unknown[]) => {
      const validateDelivery = args[3] as ((client: unknown) => Promise<boolean>) | undefined
      return validateDelivery ? validateDelivery({ query: fixture.client.query }) : true
    })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.getTerminalProof()).toMatchObject({ ...identity, workerTaskId, terminalState: "completed" })
    expect(job.remove).not.toHaveBeenCalled()
    expect(fixture.jobs.get(workerTaskId)).toBe(job)
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
    expect(fixture.queue.add).not.toHaveBeenCalled()

    fixture.redis.get.mockResolvedValue(null)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(job.remove).toHaveBeenCalledOnce()
    expect(fixture.jobs.has(workerTaskId)).toBe(false)
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
    expect(fixture.client.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "application_task_events"') && String(sql).includes("submission_terminal_observed"))).toHaveLength(1)
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("terminalizes an inactive account's completed published delivery without retrying it", async () => {
    const fixture = makeFixture({ accountStatus: "suspended", jobState: "completed" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.state.outbox.lastError).toBe("terminal:application_account_inactive")
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.retry).not.toHaveBeenCalled()

    const lookups = fixture.queue.getJob.mock.calls.length
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(lookups)
  })

  it.each(["missing", "revoked", "mismatched"] as const)("does not reset an exact task when approval is %s", async approvalProblem => {
    const fixture = makeFixture({ approvalProblem })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.state.task).toMatchObject({ status: "filling", checkpoint: "submission_authorized" })
    expect(fixture.state.job).toEqual({ status: "saved", workflowState: "queued" })
    expect(fixture.state.outbox.lastError).toBe("terminal:approval_scope_mismatch")
  })

  it.each([
    { name: "a runnable job", options: { approvalExpired: true, jobState: "waiting" } },
    { name: "an active job", options: { approvalExpired: true, jobState: "active" } },
    { name: "a live lock", options: { approvalExpired: true, jobState: "completed", lock: "active-token" } },
    { name: "a paused queue", options: { approvalExpired: true, paused: true } },
    { name: "a retryable failure", options: { approvalExpired: true, jobState: "failed", attemptsMade: 1, attempts: 3 } },
  ])("defers expiry reset while $name may still run", async ({ options }) => {
    const fixture = makeFixture(options)
    if (options.jobState) fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, payload))

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.state.task).toMatchObject({ status: "filling", checkpoint: "submission_authorized" })
    expect(fixture.state.job).toEqual({ status: "saved", workflowState: "queued" })
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("repairs a claimed published delivery before terminalizing its intent", async () => {
    const fixture = makeFixture({ checkpoint: "submission_request_started", jobWorkflow: "submitting", jobState: "completed" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, payload))
    mockReconcileClaimedSubmissionUncertain.mockImplementationOnce(async (...args: unknown[]) => {
      expect(args[1]).toMatchObject({ applicationTaskId: identity.applicationTaskId, approvalId: identity.receiptId })
      expect(args[2]).toBe(workerTaskId)
      fixture.state.task.status = "waiting_for_user"
      fixture.state.task.checkpoint = "submission_uncertain"
      return true
    })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(fixture.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "submission_uncertain" })
    expect(fixture.state.job).toEqual({ status: "saved", workflowState: "submitting" })
    expect(fixture.state.outbox.lastError).toBe("terminal:terminal_submit_reconciled")
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.jobs.get(workerTaskId)?.retry).not.toHaveBeenCalled()
  })

  it("leaves a published claim eligible when terminal reconciliation fails", async () => {
    const fixture = makeFixture({ checkpoint: "browser_active", jobWorkflow: "submitting", jobState: "failed" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, payload))
    mockReconcileClaimedSubmissionUncertain.mockRejectedValueOnce(new Error("transient recovery write failure"))

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).rejects.toThrow("transient recovery write failure")

    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.jobs.get(workerTaskId)?.retry).not.toHaveBeenCalled()

    mockReconcileClaimedSubmissionUncertain.mockResolvedValueOnce(true)
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)
    expect(fixture.state.outbox.lastError).toBe("terminal:terminal_submit_reconciled")
  })

  it("does not recover an exact claimed attempt after pruning without terminal proof", async () => {
    const fixture = makeFixture({ checkpoint: "browser_active", jobWorkflow: "submitting" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    mockReconcileClaimedSubmissionUncertain.mockImplementationOnce(async (...args: unknown[]) => {
      const validateDelivery = args[3] as ((client: unknown) => Promise<boolean>) | undefined
      const safeToRecover = validateDelivery ? await validateDelivery({ query: fixture.client.query }) : false
      if (safeToRecover) {
        fixture.state.task.status = "waiting_for_user"
        fixture.state.task.checkpoint = "submission_uncertain"
      }
      return safeToRecover
    })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(mockReconcileClaimedSubmissionUncertain).toHaveBeenCalledOnce()
    expect(fixture.state.task).toMatchObject({ status: "filling", checkpoint: "browser_active" })
    expect(fixture.state.job).toEqual({ status: "saved", workflowState: "submitting" })
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.publishedAt).toBeInstanceOf(Date)
    expect(fixture.state.outbox.lastError).toBeNull()
  })

  it("defers a pruned claimed delivery while its exact Redis lock remains", async () => {
    const fixture = makeFixture({ checkpoint: "browser_active", jobWorkflow: "submitting", lock: "live-lock" })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(fixture.state.task).toMatchObject({ status: "filling", checkpoint: "browser_active" })
    expect(fixture.state.job.workflowState).toBe("submitting")
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox.lastError).toBeNull()
  })

  it("keeps a claimed intent eligible after a retryable failed delivery", async () => {
    const fixture = makeFixture({ checkpoint: "submission_request_started", jobWorkflow: "submitting", jobState: "failed", attemptsMade: 1, attempts: 3 })
    fixture.state.outbox.publishedAt = new Date("2026-10-16T12:00:00.000Z")
    fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, payload))

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).resolves.toBe(0)

    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(fixture.state.outbox.lastError).toBeNull()
    expect(fixture.queue.add).not.toHaveBeenCalled()
  })

  it("does not overwrite a concurrent terminal marker when the first dispatch fails", async () => {
    const fixture = makeFixture({ terminalOnRollback: true })
    fixture.queue.add.mockImplementationOnce(async () => { throw new Error("injected queue failure") })

    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never)).rejects.toThrow("injected queue failure")

    expect(fixture.state.outbox.lastError).toBe("terminal:concurrent_drain")
  })
})

describe("owner-scoped submit outbox attachment", () => {
  const submitted: FixtureOptions = {
    taskStatus: "submitted", checkpoint: "submission_verified", jobStatus: "applied", jobWorkflow: "submitted", jobState: "completed",
  }

  beforeEach(() => {
    mockReconcileClaimedSubmissionUncertain.mockReset().mockResolvedValue(true)
    mockStage.mockReset().mockResolvedValue("staged")
  })

  it.each(["retained", "pruned"] as const)("acknowledges the original dispatch and stages the handoff on one client for a %s job", async delivery => {
    const fixture = makeFixture({ ...submitted, terminalProof: delivery === "pruned" ? completedProof : undefined })
    const job = fixture.makeJob(workerTaskId, payload)
    if (delivery === "retained") fixture.jobs.set(workerTaskId, job)
    mockStage.mockImplementation(async () => {
      expect(fixture.state.outbox).toMatchObject({ publishedAt: expect.any(Date), attemptCount: 1, lastError: null })
      expect(fixture.getTerminalProof()).toEqual(completedProof)
      return delivery === "pruned" ? "duplicate" : "staged"
    })
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(1)
    expect(mockStage).toHaveBeenCalledExactlyOnceWith(fixture.client, intent, terminalEventId)
    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.retry).not.toHaveBeenCalled()
    expect(job.remove).not.toHaveBeenCalled()
    expect(fixture.client.query.mock.calls.at(-1)).toEqual(["COMMIT"])
  })

  it.each([
    ["missing observation", {}, undefined],
    ["failed observation", { terminalProof: { ...completedProof, terminalState: "failed" } }, undefined],
    ["ambiguous observation", { terminalProof: completedProof, duplicateTerminalProof: true }, undefined],
    ["foreign observation", { terminalProof: { ...completedProof, userId: "another-user" } }, undefined],
    ["mismatched approval", { approvalEvidence: { status: "approved" } }, payload],
    ["mismatched attempt", { attemptEvidence: { responseRef: "application:another-task" } }, payload],
    ["foreign queue job", {}, { ...payload, jobId: "another-job" }],
    ["failed queue job", { jobState: "failed", terminalProof: completedProof }, payload],
    ["live queue lock", { lock: "active" }, payload],
  ] satisfies Array<[string, FixtureOptions, ApplyTaskSubmitPayload | undefined]>)("leaves a pending row intact with %s", async (_label, options: FixtureOptions, jobPayload) => {
    const fixture = makeFixture({ ...submitted, ...options })
    const job = jobPayload && fixture.makeJob(workerTaskId, jobPayload)
    if (job) fixture.jobs.set(workerTaskId, job)
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
    expect(fixture.getTerminalProof()).toEqual(options.terminalProof)
    expect(mockStage).not.toHaveBeenCalled()
    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    if (job) { expect(job.retry).not.toHaveBeenCalled(); expect(job.remove).not.toHaveBeenCalled() }
  })

  it.each(["ack", "handoff", "late lock", "changed delivery"] as const)("rolls back the original dispatch and the new observation on %s failure", async failure => {
    const fixture = makeFixture({ ...submitted, failAckOnce: failure === "ack" })
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    if (failure === "handoff") mockStage.mockResolvedValueOnce("unavailable")
    if (failure === "late lock") fixture.redis.get.mockResolvedValueOnce(null).mockResolvedValueOnce("active")
    if (failure === "changed delivery") mockStage.mockImplementationOnce(async () => {
      fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, { ...payload, jobId: "foreign-job" }))
      return "staged"
    })
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const drain = () => drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)
    const errors = {
      ack: "injected acknowledgement failure", handoff: "settled_fill_dispatch_ack_handoff_unconfirmed",
      "late lock": "settled_fill_dispatch_ack_delivery_changed", "changed delivery": "settled_fill_dispatch_ack_delivery_changed",
    }
    await expect(drain()).rejects.toThrow(errors[failure])
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
    expect(fixture.getTerminalProof()).toBeUndefined()
    expect(fixture.client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
    fixture.jobs.set(workerTaskId, job)
    expect(await drain()).toBe(1)
    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.retry).not.toHaveBeenCalled()
    expect(job.remove).not.toHaveBeenCalled()
  })

  it("uses the existing published readback after the repaired COMMIT response is lost", async () => {
    const fixture = makeFixture({ ...submitted, losePublishedCommitOnce: true })
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const drain = () => drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)
    await expect(drain()).rejects.toThrow("lost acknowledgement COMMIT response")
    expect(fixture.state.outbox).toMatchObject({ publishedAt: expect.any(Date), attemptCount: 1, lastError: null })
    expect(fixture.getTerminalProof()).toEqual(completedProof)
    expect(fixture.client.release).toHaveBeenLastCalledWith(true)
    expect(job.remove).not.toHaveBeenCalled()
    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()

    mockStage.mockResolvedValueOnce("duplicate")
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      _pool: unknown, _scope: unknown, _worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => validate(fixture.client))
    await expect(drain()).resolves.toBe(0)
    expect(mockStage.mock.calls).toEqual([[fixture.client, intent, terminalEventId], [fixture.client, intent, terminalEventId]])
    expect(job.remove).toHaveBeenCalledOnce()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.retry).not.toHaveBeenCalled()
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
  })

  it("binds a prepared capability to the verifying pool and forbids a custom drain override", async () => {
    const fixture = makeFixture(), other = makeFixture()
    const ownerScope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const customDrain = vi.fn()
    const badOptions = { ownerScope, drain: customDrain } as unknown as Parameters<typeof startApplicationSubmitOutboxPublisher>[2]
    expect(() => startApplicationSubmitOutboxPublisher(fixture.pool, fixture.queue as never, badOptions))
      .toThrow("application_submit_outbox_owner_scope_options_invalid")
    expect(() => startApplicationSubmitOutboxPublisher(other.pool, other.queue as never, { ownerScope }))
      .toThrow("application_submit_outbox_owner_scope_invalid")
    expect(customDrain).not.toHaveBeenCalled()
    expect(other.pool.connect).not.toHaveBeenCalled()
    expect(other.queue.isPaused).not.toHaveBeenCalled()
  })

  it.each([
    { name: "foreign envelope", data: { ...intent, userId: "foreign-owner", submitPayload: { ...payload, userId: "foreign-owner" } } },
    { name: "malformed envelope", data: { workerTaskId: "foreign-worker-task" } },
    { name: "changed locked envelope", lockedData: { ...intent, jobId: "other-job", submitPayload: { ...payload, jobId: "other-job" } } },
  ])("quiesces a $name before observing Redis identity or acknowledging", async options => {
    const fixture = makeFixture(options)
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.queue.getJob).not.toHaveBeenCalled()
    expect(fixture.redis.get).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(mockReconcileClaimedSubmissionUncertain).not.toHaveBeenCalled()
    expect(mockStage).not.toHaveBeenCalled()
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
  })

  it("keeps a superseded Worker task eligible without probing its Redis ID", async () => {
    const fixture = makeFixture()
    fixture.state.task.workerTaskId = "current-other-task"
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.queue.getJob).not.toHaveBeenCalled()
    expect(fixture.redis.get).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
  })

  it.each([
    { name: "active", jobState: "active" },
    { name: "locked", jobState: "completed", lock: "owned-lock" },
    { name: "retryable failed", jobState: "failed", attemptsMade: 2 },
    { name: "locked after the terminal read", jobState: "completed", lateLock: true },
  ])("keeps an exact $name delivery eligible after an owned validation denial", async ({ lateLock, ...options }) => {
    const fixture = makeFixture({ ...options, accountStatus: "inactive" })
    const job = fixture.makeJob(workerTaskId, payload)
    fixture.jobs.set(workerTaskId, job)
    if (lateLock) fixture.redis.get.mockResolvedValueOnce(null).mockResolvedValueOnce("owned-lock")
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(job.remove).not.toHaveBeenCalled()
  })

  it("keeps an uncertain Redis lookup retryable after an owned validation denial", async () => {
    const fixture = makeFixture({ accountStatus: "inactive" })
    fixture.redis.get.mockRejectedValueOnce(new Error("uncertain lock read"))
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).rejects.toThrow("uncertain lock read")
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 1, lastError: "queue_delivery_or_ack_failed" })
    expect(fixture.queue.getJob).not.toHaveBeenCalled()
  })

  it.each(["exact terminal job", "absent job"])("marks a validation denial only after an owned %s is quiescent", async delivery => {
    const fixture = makeFixture({ accountStatus: "inactive", jobState: "completed" })
    if (delivery === "exact terminal job") fixture.jobs.set(workerTaskId, fixture.makeJob(workerTaskId, payload))
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.queue.getJob).toHaveBeenCalledExactlyOnceWith(workerTaskId)
    expect(fixture.redis.get).toHaveBeenCalledTimes(2)
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 1, lastError: "terminal:application_account_inactive" })
  })

  it.each([
    { name: "fresh dispatch", locks: 0, task: {} },
    { name: "claimed delivery", locks: 1, task: { checkpoint: "browser_active", jobWorkflow: "submitting" } },
    { name: "expired approval", locks: 1, task: { approvalExpired: true } },
    { name: "ordinary validation denial", locks: 1, task: { accountStatus: "inactive" } },
  ])("stops inspecting a mismatched Redis payload during $name", async ({ locks, task }) => {
    const fixture = makeFixture(task)
    const foreign = fixture.makeJob(workerTaskId, { ...payload, userId: "foreign-owner" })
    fixture.jobs.set(workerTaskId, foreign)
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(fixture.queue.getJob).toHaveBeenCalledExactlyOnceWith(workerTaskId)
    expect(fixture.redis.get).toHaveBeenCalledTimes(locks)
    expect(foreign.getState).not.toHaveBeenCalled()
    expect(foreign.retry).not.toHaveBeenCalled()
    expect(foreign.remove).not.toHaveBeenCalled()
    expect(fixture.queue.add).not.toHaveBeenCalled()
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
  })

  it("keeps the published receipt eligible when the Redis payload changes after recovery proof", async () => {
    const fixture = makeFixture({
      taskStatus: "submitted", checkpoint: "submission_verified", jobStatus: "applied", jobWorkflow: "submitted",
      terminalProof: completedProof, jobState: "completed",
    })
    fixture.state.outbox.publishedAt = new Date()
    const exact = fixture.makeJob(workerTaskId, payload)
    const changed = fixture.makeJob(workerTaskId, { ...payload, userId: "foreign-owner" })
    fixture.jobs.set(workerTaskId, exact)
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      _pool: unknown, _scope: unknown, _worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => {
      const confirmed = await validate(fixture.client)
      fixture.jobs.set(workerTaskId, changed)
      return confirmed
    })
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    await expect(drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)).resolves.toBe(0)
    expect(mockStage).toHaveBeenCalledExactlyOnceWith(fixture.client, intent, terminalEventId)
    expect(fixture.queue.getJob).toHaveBeenCalledTimes(4)
    expect(fixture.redis.get).toHaveBeenCalledTimes(2)
    expect(changed.getState).not.toHaveBeenCalled()
    expect(exact.remove).not.toHaveBeenCalled()
    expect(changed.remove).not.toHaveBeenCalled()
    expect(fixture.state.outbox).toMatchObject({ publishedAt: expect.any(Date), attemptCount: 0, lastError: null })
  })

  it("binds the owner and exact envelope again for retry and publish ACK after Redis acceptance", async () => {
    const fixture = makeFixture({ failAckOnce: true })
    const scope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const drain = () => drainApplicationSubmitOutbox(fixture.pool, fixture.queue as never, 25, scope)
    await expect(drain()).rejects.toThrow("injected acknowledgement failure")
    expect(fixture.state.outbox).toMatchObject({ publishedAt: null, attemptCount: 1, lastError: "queue_delivery_or_ack_failed" })
    await expect(drain()).resolves.toBe(1)
    expect(fixture.state.outbox).toMatchObject({ publishedAt: expect.any(Date), attemptCount: 2, lastError: null })
    expect(fixture.queue.add).toHaveBeenCalledTimes(1)
    const exactWrites = fixture.client.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))
    expect(exactWrites).toHaveLength(3)
    for (const [sql, parameters] of exactWrites) {
      expect(sql).toContain("submit_session")
      expect(parameters?.slice(-3)).toEqual([identity.userId, fixture.state.outbox.idempotencyKey, JSON.stringify(intent)])
    }
  })

  it("continues a published recovery when the pending scan fails and reports a fixed diagnostic", async () => {
    const fixture = makeFixture({
      failPendingScanOnce: true, taskStatus: "submitted", checkpoint: "submission_verified",
      jobStatus: "applied", jobWorkflow: "submitted", terminalProof: completedProof,
    })
    fixture.state.outbox.publishedAt = new Date()
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      _pool: unknown, _scope: unknown, _worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => validate(fixture.client))
    const ownerScope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const publisher = startApplicationSubmitOutboxPublisher(fixture.pool, fixture.queue as never, { ownerScope, pollMs: 30_000 })
      await publisher.close()
      expect(mockStage).toHaveBeenCalledExactlyOnceWith(fixture.client, intent, terminalEventId)
      expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
      expect(log.mock.calls).toEqual([["[application-submit-outbox] owner-scoped drain failed"]])
    } finally { log.mockRestore() }
  })

  it("joins the exact attached terminal recovery before its scoped terminal ACK", async () => {
    const fixture = makeFixture({
      taskStatus: "submitted", checkpoint: "submission_verified", jobStatus: "applied", jobWorkflow: "submitted",
      terminalProof: completedProof,
    })
    fixture.state.outbox.publishedAt = new Date()
    mockReconcileClaimedSubmissionUncertain.mockImplementation(async (
      pool: unknown, scope: unknown, worker: unknown, validate: (client: unknown) => Promise<boolean>,
    ) => {
      expect(pool).toBe(fixture.pool)
      expect(scope).toMatchObject({ userId: identity.userId, sessionId: identity.sessionId, approvalId: identity.receiptId })
      expect(worker).toBe(workerTaskId)
      return validate(fixture.client)
    })
    let startAttachment!: () => void, finishAttachment!: () => void
    const entered = new Promise<void>(resolve => { startAttachment = resolve })
    const allow = new Promise<void>(resolve => { finishAttachment = resolve })
    mockStage.mockImplementation(async () => { startAttachment(); await allow; return "staged" })
    const ownerScope = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, [identity.userId])
    const publisher = startApplicationSubmitOutboxPublisher(fixture.pool, fixture.queue as never, { ownerScope, pollMs: 30_000 })
    const closed = vi.fn()
    const joined = publisher.close().then(closed)
    try {
      await Promise.race([entered, joined.then(() => { throw new Error("attachment failed to start") })])
      expect(mockStage).toHaveBeenCalledExactlyOnceWith(fixture.client, intent, terminalEventId)
      expect(closed).not.toHaveBeenCalled()
      expect(fixture.state.outbox.lastError).toBeNull()
    } finally { finishAttachment(); await joined }
    expect(fixture.state.outbox.lastError).toBe("terminal:attempt_already_claimed_or_terminal")
    const terminalWrite = fixture.client.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))
    expect(terminalWrite?.[0]).toContain("submit_session")
    expect(terminalWrite?.[1]?.slice(-3)).toEqual([identity.userId, fixture.state.outbox.idempotencyKey, JSON.stringify(intent)])
  })
})
