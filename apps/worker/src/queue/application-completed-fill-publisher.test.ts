import { createHash } from "node:crypto"
import type { Job, Queue } from "bullmq"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplyTaskPayload } from "@jobcopilot/shared"
import { COMPLETED_FILL_DISPATCH_TOPIC, matchesCompletedFillPrivateOutbox } from "../db/completed-fill-dispatch-intent.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"

const mocks = vi.hoisted(() => ({
  readiness: vi.fn(), selection: vi.fn(), dispatchState: vi.fn(), acknowledge: vi.fn(),
}))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({
  inspectQueuedReviewedSubmissionReadiness: mocks.readiness,
}))
vi.mock("../db/reviewed-application-submit-material.js", () => ({
  readReviewedApplicationSubmitSelection: mocks.selection,
}))
vi.mock("../db/application-completed-fill-execution-ledger.js", () => ({
  readCompletedFillDispatchStateWithClient: mocks.dispatchState,
  publishCompletedFillDispatchWithClient: mocks.acknowledge,
}))
vi.mock("./application-submit-outbox-terminal-recovery.js", () => ({
  matchesSubmitJobPayload: (actual: unknown, intent: { submitPayload: unknown }) =>
    JSON.stringify(actual) === JSON.stringify(intent.submitPayload),
}))
import { publishCompletedFillDispatchBatch, startCompletedFillDispatchPublisher } from "./application-completed-fill-publisher.js"

const digest = createHash("sha256").update(JSON.stringify(["application", "fill", "approval"])).digest("hex")
const workerTaskId = "apply-submit-" + digest
const identity = {
  applicationTaskId: "application", userId: "user", jobId: "job", sessionId: "session",
  fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64), workerTaskId,
}
const submitPayload = {
  applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
  sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.receiptId,
  constraintHash: identity.constraintHash, operation: "submit" as const, applyUrl: "https://jobs.example/apply",
  personaId: "server-side", resumePath: "",
}
const target = { ...identity, submitPayload }
function sourceRow(published = false) {
  return {
    id: "application-submit-outbox-" + digest, topic: COMPLETED_FILL_DISPATCH_TOPIC, aggregateId: identity.sessionId,
    idempotencyKey: "application-submit:" + digest, payload: target,
    publishedAt: published ? new Date("2026-01-01T00:00:00.000Z") : null,
    attemptCount: published ? 1 : 0, lastError: null,
  }
}
function lockedSource(published = false, userId = identity.userId) {
  const row = sourceRow(published)
  return { id: row.id, topic: row.topic, aggregateId: row.aggregateId, idempotencyKey: row.idempotencyKey,
    userId, sessionId: identity.sessionId, fillTurnId: identity.fillTurnId,
    applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, receiptId: identity.receiptId,
    constraintHash: identity.constraintHash, workerTaskId: identity.workerTaskId,
    publishedAt: row.publishedAt, attemptCount: row.attemptCount }
}
function fixture(options: Readonly<{
  published?: boolean; jobState?: string; addFails?: boolean; commitFails?: boolean; rollbackFails?: boolean;
  promoteLeavesDelayed?: boolean; lockedUserId?: string; jobUrl?: string
}> = {}) {
  const row = sourceRow(options.published)
  const events: string[] = []
  let state = options.jobState ?? "delayed"
  const job = {
    id: workerTaskId, name: "apply", data: submitPayload,
    getState: vi.fn(async () => state),
    promote: vi.fn(async () => { events.push("promote"); if (!options.promoteLeavesDelayed) state = "waiting" }),
  } as unknown as Job<ApplyTaskPayload>
  const queueGetJob = vi.fn()
    .mockResolvedValueOnce(options.published ? job : null)
    .mockResolvedValue(job)
  const queueAdd = vi.fn(async (_name: string, _data: unknown, opts: { jobId: string }) => {
    events.push("add")
    if (options.addFails) throw new Error("queue outcome unknown")
    return { id: opts.jobId }
  })
  const queue = {
    name: COMPLETED_FILL_DISPATCH_QUEUE_NAME,
    isPaused: vi.fn(async () => false),
    getJob: queueGetJob,
    add: queueAdd,
  } as unknown as Queue<ApplyTaskPayload>
  let sourceLockReads = 0
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql === "BEGIN") { events.push("begin"); return { command: "BEGIN", rowCount: null, rows: [] } }
      if (sql === "COMMIT") {
        events.push("commit")
        if (options.commitFails) throw new Error("commit outcome unknown")
        return { command: "COMMIT", rowCount: null, rows: [] }
      }
      if (sql === "ROLLBACK") { events.push("rollback"); return { command: options.rollbackFails ? "COMMIT" : "ROLLBACK", rowCount: null, rows: [] } }
      if (sql.includes("completed_fill_execution_private_source_lock_v1")) {
        sourceLockReads++
        events.push(sourceLockReads === 1 ? "source-lock" : "source-revalidate")
        if (sourceLockReads > 1 && options.jobUrl) return { command: "SELECT", rowCount: 0, rows: [] }
        return { command: "SELECT", rowCount: 1, rows: [lockedSource(options.published, options.lockedUserId)] }
      }
      if (sql.includes("FROM \"Job\"")) {
        events.push("job-lock")
        return { command: "SELECT", rowCount: 1, rows: [{ url: options.jobUrl ?? submitPayload.applyUrl }] }
      }
      if (sql.includes("FROM \"agent_approvals\"")) return { command: "SELECT", rowCount: 1, rows: [{ resourceHash: "b".repeat(64) }] }
      if (sql.includes("completed_fill_execution_stage_v1")) return { command: "SELECT", rowCount: 1, rows: [{ applied: true }] }
      return { command: "SELECT", rowCount: 1, rows: [] }
    }),
    release: vi.fn(),
  }
  const poolQuery = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rowCount: 1, rows: matchesCompletedFillPrivateOutbox({ id: row.id, topic: row.topic,
      aggregateId: row.aggregateId, idempotencyKey: row.idempotencyKey, payload: row.payload }, identity, submitPayload.applyUrl)
      ? [{ id: row.id, userId: identity.userId }] : [] }))
  const pool = {
    query: poolQuery,
    connect: vi.fn(async () => client),
  } as unknown as Pool
  mocks.readiness.mockResolvedValue({ kind: "ready" })
  mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source-turn" })
  mocks.dispatchState.mockImplementation(async (_client, input) => ({
    executionState: "queued", dispatchState: options.published ? "published" : "pending",
    sourcePublished: options.published === true,
  }))
  mocks.acknowledge.mockImplementation(async () => { events.push("acknowledge"); return true })
  return { pool, poolQuery, queue, queueGetJob, queueAdd, client, job, row, events }
}

beforeEach(() => vi.resetAllMocks())

describe("private completed Fill outbox publisher", () => {
  it("keeps the poller dormant unless explicitly enabled", async () => {
    const f = fixture()
    const publisher = startCompletedFillDispatchPublisher(f.pool, f.queue, { enabled: false })
    await publisher.close()
    expect(f.queue.isPaused).not.toHaveBeenCalled()
    expect(f.pool.query).not.toHaveBeenCalled()
  })

  it("runs one bounded private batch and joins it on close", async () => {
    const f = fixture()
    const publisher = startCompletedFillDispatchPublisher(f.pool, f.queue, { enabled: true, pollMs: 30_000 })
    await vi.waitFor(() => expect(f.queue.isPaused).toHaveBeenCalledOnce())
    await publisher.close()
    expect(f.pool.query).toHaveBeenCalledOnce()
  })

  it("recognizes the exact synthetic private outbox intent", () => {
    const row = sourceRow()
    expect(matchesCompletedFillPrivateOutbox({
      id: row.id, topic: row.topic, aggregateId: row.aggregateId, idempotencyKey: row.idempotencyKey, payload: row.payload,
    }, { ...identity }, submitPayload.applyUrl)).toBe(true)
  })

  it("rejects an open private envelope before opening a database transaction", async () => {
    const f = fixture()
    f.row.payload = Object.assign({}, target, { unexpected: true })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.pool.connect).not.toHaveBeenCalled()
    expect(mocks.readiness).not.toHaveBeenCalled()
    expect(f.queueAdd).not.toHaveBeenCalled()
  })

  it("is dormant by default and does not read or touch either resource", async () => {
    const f = fixture()
    await expect(publishCompletedFillDispatchBatch({ enabled: false, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.pool.query).not.toHaveBeenCalled()
    expect(f.pool.connect).not.toHaveBeenCalled()
    expect(f.queueAdd).not.toHaveBeenCalled()
  })

  it("refuses an ordinary queue handle before reading or publishing private work", async () => {
    const f = fixture()
    Object.defineProperty(f.queue, "name", { value: "apply-tasks" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.pool.query).not.toHaveBeenCalled()
    expect(f.pool.connect).not.toHaveBeenCalled()
    expect(f.queue.add).not.toHaveBeenCalled()
  })

  it("rechecks the candidate owner while locking the exact private source", async () => {
    const f = fixture({ lockedUserId: "another-user" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("private_source_lock_v1"), [f.row.id, identity.userId])
    expect(mocks.readiness).not.toHaveBeenCalled()
    expect(f.queueAdd).not.toHaveBeenCalled()
  })

  it("rejects a Job URL changed between candidate discovery and the locked source recheck", async () => {
    const f = fixture({ jobUrl: "https://jobs.example/changed" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.events.indexOf("job-lock")).toBeLessThan(f.events.indexOf("source-revalidate"))
    expect(f.client.query.mock.calls.filter(([sql]) => sql.includes("private_source_lock_v1"))).toHaveLength(2)
    expect(f.queueAdd).not.toHaveBeenCalled()
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.events).toContain("rollback")
  })

  it("holds the exact original stable job, atomically acknowledges both outboxes, then promotes", async () => {
    const f = fixture()
    const result = await publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })
    expect(mocks.readiness).toHaveBeenCalledOnce()
    expect(mocks.selection).toHaveBeenCalledOnce()
    expect(mocks.dispatchState).toHaveBeenCalledOnce()
    expect(f.queueAdd).toHaveBeenCalledOnce()
    expect(result).toBe(1)
    const [name, data, opts] = f.queueAdd.mock.calls[0] as unknown as [string, unknown, Record<string, unknown>]
    expect(name).toBe("apply")
    expect(data).toEqual(submitPayload)
    expect(opts).toMatchObject({ jobId: workerTaskId, delay: 2_147_000_000, attempts: 1, removeOnComplete: false, removeOnFail: false })
    expect(f.events.indexOf("commit")).toBeLessThan(f.events.indexOf("promote"))
    expect(f.events.indexOf("add")).toBeLessThan(f.events.indexOf("acknowledge"))
    expect(f.client.release).toHaveBeenCalledOnce()
    expect(f.pool.query).toHaveBeenCalledWith(expect.stringContaining("completed_fill_execution_private_source_page_v1"), [null, 25])
    expect(f.poolQuery.mock.calls[0]?.[0]).not.toContain('FROM "agent_outbox"')
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("completed_fill_execution_private_source_lock_v1"), [f.row.id, identity.userId])
    expect(f.client.query.mock.calls.find(([sql]) => sql.includes("private_source_lock_v1"))?.[0]).not.toContain('FROM "agent_outbox"')
  })

  it("reconciles an already-published generation by promoting only its exact existing delayed job", async () => {
    const f = fixture({ published: true })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(1)
    expect(f.queueAdd).not.toHaveBeenCalled()
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.job.promote).toHaveBeenCalledOnce()
  })

  it("does not recreate a published job that is absent or mismatched", async () => {
    const f = fixture({ published: true })
    f.queueGetJob.mockReset().mockResolvedValue(null)
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.queueAdd).not.toHaveBeenCalled()
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.events).toContain("rollback")
  })

  it("keeps a queue-add uncertainty unpublished and reports only a fixed error", async () => {
    const f = fixture({ addFails: true })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.events).toContain("rollback")
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.job.promote).not.toHaveBeenCalled()
  })

  it("discards a commit-uncertain connection and leaves the held job for exact durable reconciliation", async () => {
    const f = fixture({ commitFails: true })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.events).toContain("add")
    expect(f.events).toContain("acknowledge")
    expect(f.events).not.toContain("rollback")
    expect(f.client.release).toHaveBeenCalledWith(true)
    expect(f.job.promote).not.toHaveBeenCalled()
  })

  it("does not requeue a published terminal job", async () => {
    const f = fixture({ published: true, jobState: "completed" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.queueAdd).not.toHaveBeenCalled()
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.job.promote).not.toHaveBeenCalled()
    expect(f.events).toContain("rollback")
  })

  it("rolls back when the atomic publication acknowledgement is not confirmed", async () => {
    const f = fixture()
    mocks.acknowledge.mockResolvedValue(false)
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.events).toContain("rollback")
    expect(f.events).not.toContain("commit")
    expect(f.job.promote).not.toHaveBeenCalled()
  })

  it("does not report promotion until the exact job is runnable", async () => {
    const f = fixture({ promoteLeavesDelayed: true })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.events.indexOf("commit")).toBeLessThan(f.events.indexOf("promote"))
    expect(f.job.promote).toHaveBeenCalledOnce()
    expect(f.queueAdd).toHaveBeenCalledOnce()
  })

  it("leaves a not-ready source untouched without staging or queue activity", async () => {
    const f = fixture()
    mocks.readiness.mockResolvedValue({ kind: "not_ready" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue })).resolves.toBe(0)
    expect(f.queueAdd).not.toHaveBeenCalled()
    expect(mocks.dispatchState).not.toHaveBeenCalled()
    expect(mocks.acknowledge).not.toHaveBeenCalled()
    expect(f.events).toContain("rollback")
  })

  it("discards the connection when an early-return rollback is unconfirmed", async () => {
    const f = fixture({ rollbackFails: true })
    mocks.readiness.mockResolvedValue({ kind: "not_ready" })
    await expect(publishCompletedFillDispatchBatch({ enabled: true, pool: f.pool, queue: f.queue }))
      .rejects.toThrow("completed_fill_dispatch_unavailable")
    expect(f.events).toContain("rollback")
    expect(f.client.release).toHaveBeenCalledWith(true)
    expect(f.queueAdd).not.toHaveBeenCalled()
  })
})
