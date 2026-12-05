import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ readiness: vi.fn(), lockSource: vi.fn() }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.readiness }))
vi.mock("../db/completed-fill-dispatch-intent.js", async importOriginal => ({
  ...await importOriginal<typeof import("../db/completed-fill-dispatch-intent.js")>(),
  lockCompletedFillPrivateSource: mocks.lockSource,
}))

import type { Pool, PoolClient } from "pg"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import { bindGuardedCompletedFillTarget } from "./application-task-full-loop.completed-fill-target.fixture.mjs"

const keys = ["CI", "APPLICATION_TASK_FULL_LOOP_USER_ID", "AGENT_RUNTIME_PG_TEST_DISPOSABLE", "AGENT_RUNTIME_PG_TEST_REQUIRED",
  "AGENT_RUNTIME_PG_TEST_URL", "DATABASE_URL", "AGENT_TURN_REDIS_TEST_DISPOSABLE", "AGENT_TURN_REDIS_TEST_URL",
  "REDIS_URL", "APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "CLOAK_PROXY_URL"]

function identity() {
  const value = { applicationTaskId: "task-1", constraintHash: "a".repeat(64), fillTurnId: "turn-fill", jobId: "job-1",
    receiptId: "approval-1", sessionId: "session-1", userId: "full-loop-user-1", workerTaskId: "" }
  const digest = createHash("sha256").update(JSON.stringify([value.applicationTaskId, value.fillTurnId, value.receiptId])).digest("hex")
  value.workerTaskId = `apply-submit-${digest}`
  return value
}

function fixture(overrides: Readonly<{ readiness?: unknown; lock?: boolean; publishedAt?: unknown; attemptCount?: number; url?: string;
  commit?: string; payload?: unknown; outboxCount?: number }> = {}) {
  const scope = identity(), digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.receiptId])).digest("hex")
  const payload = { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, receiptId: scope.receiptId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
    submitPayload: { applicationTaskId: scope.applicationTaskId, applyUrl: "https://boards.greenhouse.io/example-reviewed-submit/jobs/1",
      constraintHash: scope.constraintHash, fillTurnId: scope.fillTurnId, jobId: scope.jobId,
      operation: "submit", personaId: "server-side", receiptId: scope.receiptId,
      resumePath: "", sessionId: scope.sessionId, userId: scope.userId } }
  const row = { id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC,
    aggregateId: scope.sessionId, idempotencyKey: `application-submit:${digest}`, payload: overrides.payload ?? payload,
    publishedAt: overrides.publishedAt ?? new Date("2026-12-01T00:00:00Z"), attemptCount: overrides.attemptCount ?? 1 }
  const calls: string[] = []
  const query = vi.fn(async (sql: string) => {
    calls.push(sql)
    if (sql === "BEGIN") return { command: "BEGIN", rows: [], rowCount: 0 }
    if (sql.startsWith("SELECT set_config")) return { command: "SELECT", rows: [{ set_config: scope.userId }], rowCount: 1 }
    if (sql.includes('FROM "agent_outbox"')) return { command: "SELECT", rows: Array.from({ length: overrides.outboxCount ?? 1 }, () => row), rowCount: overrides.outboxCount ?? 1 }
    if (sql.includes('FROM "Job"')) return { command: "SELECT", rows: [{ url: overrides.url ?? "https://boards.greenhouse.io/example-reviewed-submit/jobs/1" }], rowCount: 1 }
    if (sql === "COMMIT") return { command: overrides.commit ?? "COMMIT", rows: [], rowCount: 0 }
    if (sql === "ROLLBACK") return { command: "ROLLBACK", rows: [], rowCount: 0 }
    throw new Error("target_fixture_query_unexpected")
  })
  const client = { query, release: vi.fn() } as unknown as PoolClient
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool
  return { scope, pool, client, query, calls, row, payload }
}

function enableGuard() {
  vi.stubEnv("CI", "true")
  vi.stubEnv("APPLICATION_TASK_FULL_LOOP_USER_ID", "full-loop-user-1")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_DISPOSABLE", "true")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_REQUIRED", "true")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_URL", "postgres://disposable")
  vi.stubEnv("DATABASE_URL", "postgres://disposable")
  vi.stubEnv("AGENT_TURN_REDIS_TEST_DISPOSABLE", "true")
  vi.stubEnv("AGENT_TURN_REDIS_TEST_URL", "redis://disposable")
  vi.stubEnv("REDIS_URL", "redis://disposable")
  vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
  vi.stubEnv("CLOAK_PROXY_URL", "http://127.0.0.1:9443")
}

describe("guarded completed Fill target selection", () => {
  beforeEach(() => {
    enableGuard()
    mocks.readiness.mockReset().mockResolvedValue({ kind: "ready" })
    mocks.lockSource.mockReset().mockResolvedValue(true)
  })
  afterEach(() => vi.unstubAllEnvs())

  it("returns only the exact persisted, published target after the read transaction commits", async () => {
    const f = fixture()
    const target = await bindGuardedCompletedFillTarget(f.pool, f.scope)
    expect(target).toMatchObject({ ...f.payload, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC })
    expect(Object.isFrozen(target)).toBe(true)
    expect(Object.isFrozen(target?.submitPayload)).toBe(true)
    expect(mocks.readiness).toHaveBeenCalledOnce()
    expect(mocks.readiness).toHaveBeenCalledWith(f.pool, f.client,
      expect.objectContaining({ ...f.scope, turnId: f.scope.fillTurnId, executionId: "full-loop-target-selection" }), { privateDispatch: true })
    expect(mocks.lockSource).toHaveBeenCalledOnce()
    expect(mocks.lockSource).toHaveBeenCalledWith(f.client,
      expect.objectContaining({ userId: f.scope.userId, sessionId: f.scope.sessionId, workerTaskId: f.scope.workerTaskId }))
    expect(f.calls.map(sql => sql === "BEGIN" ? "BEGIN" : sql === "COMMIT" ? "COMMIT"
      : sql.startsWith("SELECT") ? "SELECT" : "OTHER")).toEqual(["BEGIN", "SELECT", "SELECT", "SELECT", "COMMIT"])
    expect((f.client.release as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(undefined)
  })

  it("does not connect unless the exact disposable PG, Redis, user and egress guards hold", async () => {
    const f = fixture()
    vi.stubEnv("REDIS_URL", "redis://other")
    await expect(bindGuardedCompletedFillTarget(f.pool, f.scope)).resolves.toBeNull()
    expect(f.pool.connect).not.toHaveBeenCalled()
  })

  it("rolls back before reading an outbox when the real owner/approval readiness is not exact", async () => {
    const f = fixture()
    mocks.readiness.mockResolvedValue({ kind: "unavailable" })
    await expect(bindGuardedCompletedFillTarget(f.pool, f.scope)).resolves.toBeNull()
    expect(f.calls.map(sql => sql === "BEGIN" ? "BEGIN" : sql === "ROLLBACK" ? "ROLLBACK" : "SELECT")).toEqual(["BEGIN", "SELECT", "ROLLBACK"])
  })

  it("rejects a nonmatching source lock, payload, or current Job destination", async () => {
    const lockFailure = fixture()
    mocks.lockSource.mockResolvedValueOnce(false)
    await expect(bindGuardedCompletedFillTarget(lockFailure.pool, lockFailure.scope)).resolves.toBeNull()
    expect(lockFailure.calls.includes("COMMIT")).toBe(false)

    const urlDrift = fixture({ url: "https://boards.greenhouse.io/example/jobs/1" })
    await expect(bindGuardedCompletedFillTarget(urlDrift.pool, urlDrift.scope)).resolves.toBeNull()
    expect(urlDrift.calls.at(-1)).toBe("ROLLBACK")
  })

  it("rejects an unpublished, ambiguous, or malformed source row", async () => {
    const unpublished = fixture({ publishedAt: null, attemptCount: 0 })
    await expect(bindGuardedCompletedFillTarget(unpublished.pool, unpublished.scope)).resolves.toBeNull()
    expect(unpublished.calls.at(-1)).toBe("ROLLBACK")

    const ambiguous = fixture({ outboxCount: 2 })
    await expect(bindGuardedCompletedFillTarget(ambiguous.pool, ambiguous.scope)).resolves.toBeNull()
    expect(ambiguous.calls.at(-1)).toBe("ROLLBACK")

    const malformed = fixture({ payload: { unexpected: true } })
    await expect(bindGuardedCompletedFillTarget(malformed.pool, malformed.scope)).resolves.toBeNull()
    expect(malformed.calls.at(-1)).toBe("ROLLBACK")
  })

  it("never returns a target when COMMIT outcome cannot be confirmed", async () => {
    const f = fixture({ commit: "SELECT" })
    await expect(bindGuardedCompletedFillTarget(f.pool, f.scope)).resolves.toBeNull()
    expect(f.calls.at(-1)).toBe("COMMIT")
    expect((f.client.release as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(true)
  })

  it("rejects extra identity fields before opening a database connection", async () => {
    const f = fixture()
    await expect(bindGuardedCompletedFillTarget(f.pool, { ...f.scope, extra: "untrusted" })).resolves.toBeNull()
    expect(f.pool.connect).not.toHaveBeenCalled()
  })
})
