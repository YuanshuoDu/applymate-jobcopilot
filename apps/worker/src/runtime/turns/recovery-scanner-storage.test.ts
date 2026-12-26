import { createHmac } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { ActiveReviewedFillReclaimCas } from "./active-reviewed-fill-reclaim-receipt.js"
import { hashAgentReceiptValue } from "@jobcopilot/shared"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"

import type { LeasePool, TurnJobPayload } from "./lease.js"
import { persistTurnDispatch, persistTurnDispatchInTransaction, reclaimExpiredTurns } from "./recovery-scanner-storage.js"
import * as recoveryCursorStore from "./recovery-scanner-cursor-store.js"

const reclaimControl = vi.hoisted(() => ({ successfulReviewedTurnId: null as string | null }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./active-reviewed-fill-reclaim-receipt.js")>()
  return { ...actual, recordActiveReviewedFillReclaimReceipt: (client: pg.PoolClient, row: ActiveReviewedFillReclaimCas, now: Date) => {
    if (row.id === reclaimControl.successfulReviewedTurnId) return Promise.resolve(true)
    return actual.recordActiveReviewedFillReclaimReceipt(client, row, now)
  } }
})

function fakePool(handler: (sql: string, params?: unknown[]) => { rows?: unknown[]; rowCount?: number }) {
  const calls: Array<[string, unknown[]?]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      return { rows: [], rowCount: 1, ...handler(sql, params) }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool, calls, client }
}

const payload: TurnJobPayload = { turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1" }

const recoveryNow = new Date("2026-10-20T12:00:00.000Z")
const gateOwner = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", rootAttemptCount: 4,
  turnLeaseOwnerId: "owner-old", turnLeaseVersion: 7, executionId: "execution-1", executionAttemptCount: 2,
}
const recoverySecret = "focused-gate-recovery-test-secret"
let receiptCounter = 0

type GateReceiptOptions = {
  status?: string; projected?: boolean; expiresAt?: Date; signingOwner?: typeof gateOwner
  approvalOverrides?: Record<string, unknown>; itemOverrides?: Record<string, unknown>; contentOverrides?: Record<string, unknown>
}

async function gateReceipt(options: GateReceiptOptions = {}): Promise<Record<string, unknown>> {
  const jobId = `job-${++receiptCounter}`, status = options.status ?? "pending"
  const expiresAt = options.expiresAt ?? new Date("2026-10-20T13:00:00.000Z")
  const resourceHash = await hashAgentReceiptValue("resource", { jobId })
  const materialHash = await hashAgentReceiptValue("material", { jobId, resume: "resume-1" })
  const answersHash = await hashAgentReceiptValue("answers", null)
  const signer = options.signingOwner ?? gateOwner
  const identity = JSON.stringify([1, gateOwner.userId, gateOwner.sessionId, gateOwner.turnId, signer.executionId, signer.executionAttemptCount,
    [signer.rootTaskId, signer.rootAttemptCount, signer.executionId, signer.executionAttemptCount], jobId, "review_application", resourceHash, materialHash, answersHash])
  const derive = (label: string) => createHmac("sha256", recoverySecret).update(`applymate.gate-review-replay.v1:${label}\0${identity}`).digest("hex")
  const approvalId = `gate_review_${derive("approval-id")}`, toolCallId = `application-review:${derive("tool-call-id")}`
  const nonceHash = await hashApprovalNonce(derive("receipt-nonce")), revision = 3
  const scopeHash = await hashApprovalScope({ userId: gateOwner.userId, sessionId: gateOwner.sessionId, turnId: gateOwner.turnId,
    jobId, toolCallId, action: "review_application", resourceHash, materialHash, answersHash, revision, nonceHash, expiresAt: expiresAt.toISOString() })
  const title = "Review application: Example", body = "Review the job and materials.", impact = { externalSubmission: false, jobId }
  const decidedAt = ["approved", "rejected", "consumed"].includes(status) ? new Date("2026-10-20T11:50:00.000Z") : null
  const completed = status !== "pending"
  const row: Record<string, unknown> = {
    ...gateOwner, approvalId, approvalUserId: gateOwner.userId, approvalSessionId: gateOwner.sessionId, approvalTurnId: gateOwner.turnId,
    approvalJobId: jobId, approvalAction: "review_application", approvalStatus: status, approvalToolCallId: toolCallId,
    approvalTitle: title, approvalBody: body, approvalImpact: impact, approvalPayloadJobId: jobId,
    resourceHash, materialHash, answersHash, scopeHash, nonceHash, approvalRevision: revision,
    approvalExpiresAt: expiresAt, approvalExpiresAtUtc: expiresAt.toISOString(), decidedAt,
    consumedAt: status === "consumed" ? decidedAt : null,
  }
  const itemContent: Record<string, unknown> = {
    waitKind: "approval", approvalId, toolCallId, action: "review_application", scopeHash, receiptRevision: revision,
    title, body, impact,
    expiresAt: expiresAt.toISOString(), decision: status === "approved" ? "approved" : status === "rejected" ? "rejected" : null,
    responseAvailable: completed, ...(completed ? { respondedAt: decidedAt?.toISOString() } : {}),
    ...options.contentOverrides,
  }
  const item: Record<string, unknown> = {
    waitItemId: `agent-wait:approval:${approvalId}`, waitSessionId: gateOwner.sessionId, waitTurnId: gateOwner.turnId,
    waitType: "approval_request", waitStatus: completed ? "completed" : "started", waitRevision: completed ? 1 : 0,
    waitStartedAt: new Date("2026-10-20T11:40:00.000Z"), waitContent: itemContent,
    waitCompletedAt: completed ? decidedAt : null,
    ...options.itemOverrides,
  }
  if (options.projected === false) Object.assign(item, {
    waitItemId: null, waitSessionId: null, waitTurnId: null, waitType: null, waitStatus: null,
    waitRevision: null, waitStartedAt: null, waitContent: null, waitCompletedAt: null,
  })
  return { ...row, ...item, ...options.approvalOverrides }
}

function gatePool(rows: Record<string, unknown>[], checkpoint = "gate", nextStage = "gate") {
  return fakePool(sql => {
    if (sql.includes("JOIN LATERAL")) return { rows: checkpoint === "gate" && nextStage === "gate" ? rows : [] }
    if (sql.startsWith('UPDATE "agent_turns"')) return { rows: [{ id: gateOwner.turnId, sessionId: gateOwner.sessionId, leaseVersion: 8 }] }
    return {}
  })
}

describe("recovery scanner persistence helpers", () => {
  afterEach(() => { reclaimControl.successfulReviewedTurnId = null })
  it("falls back to the legacy scan when the durable cursor helper is unavailable", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const durable = vi.spyOn(recoveryCursorStore, "reclaimExpiredTurnsWithDurableCursor").mockResolvedValue(null)
    const fake = fakePool(() => ({ rows: [], rowCount: 0 }))
    const now = new Date("2030-01-01T00:00:00.000Z")
    try {
      await expect(reclaimExpiredTurns(fake.pool, now, 3)).resolves.toEqual([])
      expect(durable).toHaveBeenCalledOnce()
      expect(durable).toHaveBeenCalledWith(fake.pool, now, 3)
      expect(fake.calls.some(([sql]) => sql.includes("WITH stale"))).toBe(true)
    } finally {
      durable.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it("returns an authorized durable result without running the legacy scan", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const candidate = { turnId: "durable-turn", sessionId: "durable-session", previousLeaseVersion: 4 }
    const durable = vi.spyOn(recoveryCursorStore, "reclaimExpiredTurnsWithDurableCursor").mockResolvedValue([candidate])
    const fake = fakePool(() => ({ rows: [], rowCount: 0 }))
    const now = new Date("2030-01-01T00:00:00.000Z")
    try {
      await expect(reclaimExpiredTurns(fake.pool, now, 3)).resolves.toEqual([candidate])
      expect(durable).toHaveBeenCalledOnce()
      expect(durable).toHaveBeenCalledWith(fake.pool, now, 3)
      expect(fake.calls.some(([sql]) => sql.includes("WITH stale"))).toBe(false)
      expect(fake.pool.connect).not.toHaveBeenCalled()
    } finally {
      durable.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it("propagates durable authorization errors without running the legacy scan", async () => {
    vi.stubEnv("APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED", "true")
    const failure = new Error("recovery_scan_authorization_denied")
    const durable = vi.spyOn(recoveryCursorStore, "reclaimExpiredTurnsWithDurableCursor").mockRejectedValue(failure)
    const fake = fakePool(() => ({ rows: [], rowCount: 0 }))
    try {
      await expect(reclaimExpiredTurns(fake.pool, new Date("2030-01-01T00:00:00.000Z"), 3)).rejects.toBe(failure)
      expect(durable).toHaveBeenCalledOnce()
      expect(fake.calls.some(([sql]) => sql.includes("WITH stale"))).toBe(false)
      expect(fake.pool.connect).not.toHaveBeenCalled()
    } finally {
      durable.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it("locks an open session and verifies Turn lineage before persisting a reset dispatch", async () => {
    const fake = fakePool(sql => sql.includes('active_app."fillTurnId"=turn."id"')
      ? { rows: [], rowCount: 0 }
      : sql.startsWith('SELECT "id","topic"') && sql.includes('"idempotencyKey"=$1')
      ? { rows: [] } : { rows: [{ id: "turn-1" }], rowCount: 1 })
    await persistTurnDispatch(fake.pool, payload, true)

    const sql = fake.calls.map(([text]) => text)
    expect(sql[0]).toBe("BEGIN")
    const sessionLock = sql.findIndex(text => text.includes('session."status" NOT IN'))
    const turnLineage = sql.findIndex(text => text.includes('session."userId" = turn."userId"'))
    const dispatchWrite = sql.findIndex(text => text.includes('WHERE "agent_outbox"."topic" = EXCLUDED."topic"'))
    expect(sessionLock).toBeGreaterThan(0)
    expect(turnLineage).toBeGreaterThan(sessionLock)
    expect(dispatchWrite).toBeGreaterThan(turnLineage)
    expect(sql.some(text => text.includes('active_app."fillTurnId"=turn."id"'))).toBe(true)
    expect(fake.calls[dispatchWrite]?.[1]).toEqual(expect.arrayContaining(["session-1", "turn-dispatch:turn-1"]))
    expect(sql.at(-1)).toBe("COMMIT")
  })

  it("rejects mismatched lineage before writing a dispatch", async () => {
    const fake = fakePool(() => ({ rows: [], rowCount: 0 }))
    await expect(persistTurnDispatchInTransaction(fake.client as unknown as Pick<pg.PoolClient, "query">, payload)).rejects.toThrow("turn_dispatch_lineage_mismatch")
    expect(fake.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("locks the session before checking Turn lineage on an ordinary dispatch", async () => {
    const fake = fakePool(sql => sql.includes('FROM "agent_turns" AS turn')
      ? { rows: [{ id: "turn-1" }], rowCount: 1 }
      : { rows: [{ id: "session-1" }], rowCount: 1 })
    await persistTurnDispatch(fake.pool, payload)

    const sessionLock = fake.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE"))
    const turnLineage = fake.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" AS turn'))
    expect(sessionLock).toBeGreaterThan(-1)
    expect(sessionLock).toBeLessThan(turnLineage)
    expect(fake.calls[sessionLock]?.[0]).not.toContain("status")
  })

  it("keeps a non-runnable reset session as a quiet skip", async () => {
    const fake = fakePool(sql => sql.startsWith('SELECT "id","topic"') && sql.includes('"idempotencyKey"=$1')
      ? { rows: [] } : sql.includes('FROM "agent_sessions" AS session')
      ? { rows: [], rowCount: 0 }
      : { rows: [{ id: "turn-1" }], rowCount: 1 })

    await expect(persistTurnDispatch(fake.pool, payload, true)).resolves.toBeUndefined()
    expect(fake.calls.some(([sql]) => sql.includes('FROM "agent_sessions" AS session'))).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('FROM "agent_turns" AS turn'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  it("maps reclaimed leases to their prior fencing version", async () => {
    const fake = fakePool(sql => sql.includes("JOIN LATERAL") ? { rows: [] } : sql.includes("WITH stale")
      ? { rows: [{ id: "turn-1", userId: "user-1", sessionId: "session-1", sessionUserId: "user-1", sessionStatus: "running",
        rootTaskId: null, source: "user", executionMode: null, leaseOwnerId: "worker-1", leaseVersion: 7,
        leaseStartedAt: new Date("2026-09-23T11:00:00Z"), leaseExpiresAt: new Date("2026-09-23T11:59:00Z"), revision: 3,
        updatedAt: new Date("2026-09-23T11:00:00Z"), scanUpdatedAt: "2026-09-23T11:00:00.000", hasReviewedGenerationCandidate: false, ordinaryTurnId: "turn-1",
        ordinarySessionId: "session-1", queuedLeaseVersion: 8, queuedRevision: 4 }], rowCount: 1 }
      : {})
    await expect(reclaimExpiredTurns(fake.pool, new Date("2026-09-23T12:00:00Z"), 10)).resolves.toEqual([
      { turnId: "turn-1", sessionId: "session-1", previousLeaseVersion: 7 },
    ])
    const stale = fake.calls.find(([sql]) => sql.includes("WITH stale"))?.[0] ?? ""
    expect(stale).toContain("SKIP LOCKED")
    expect(stale).toContain('(turn."source" <> \'automation\' OR turn."executionMode" = \'canonical_task_graph\')')
    expect(stale).toContain('private_receipt."idempotencyKey" IN (\'reviewed-fill-terminal-only:\' || turn."id"')
    expect(stale).toContain('reviewed-fill-terminal-only-recovery:\' || turn."id"')
    expect(stale).not.toContain('private_receipt."topic"')
    expect(fake.calls.some(([sql]) => sql.includes('WHERE turn."id" = stale."id"'))).toBe(true)
    expect(stale).toContain('"leaseVersion" = turn."leaseVersion" + 1')
    expect(stale).toContain('"revision" = turn."revision" + 1')
    expect(stale).toContain('generation."type"=\'reviewed_fill_submit_generation_captured\'')
    expect(fake.calls.some(([sql]) => sql.includes('SELECT app."id" AS "applicationTaskId"'))).toBe(false)
  })

  it("keeps a false reviewed-fill proof from becoming a generic reclaim", async () => {
    const now = new Date("2030-01-01T00:02:05.000Z")
    const candidate = {
      id: "turn-active", userId: "user-1", sessionId: "session-1", sessionUserId: "user-1", sessionStatus: "running",
      rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph", leaseOwnerId: "worker-1",
      leaseVersion: 4, leaseStartedAt: new Date("2030-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2030-01-01T00:01:00.000Z"),
      revision: 7, updatedAt: new Date("2030-01-01T00:00:00.000Z"), scanUpdatedAt: "2030-01-01T00:00:00.000", queuedLeaseVersion: null, queuedRevision: null,
      hasReviewedGenerationCandidate: true, ordinaryTurnId: null, ordinarySessionId: null,
    }
    const fake = fakePool(sql => sql.includes('SELECT turn."id" AS "turnId"') ? { rows: [] }
      : sql.includes("WITH stale") ? { rows: [candidate] }
      : sql.startsWith('UPDATE "agent_turns" AS turn')
        ? { rows: [{ id: candidate.id, sessionId: candidate.sessionId, queuedLeaseVersion: 5, queuedRevision: 8 }] }
        : sql.includes('SELECT app."id" AS "applicationTaskId"') ? { rows: [] } : {})
    await expect(reclaimExpiredTurns(fake.pool, now, 1)).resolves.toEqual([])
    expect(fake.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(2)
    expect(fake.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(0)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate")).toBe(true)
    expect(fake.calls.some(([sql]) => sql === "RELEASE SAVEPOINT active_reviewed_fill_reclaim_candidate")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    const scheduledScan = fake.calls.find(([sql]) => sql.includes("JOIN LATERAL"))
    expect(scheduledScan?.[1]).toEqual([now, 1, null, null, null, null])
  })

  it("advances past multiple ineligible pages, reclaims later lanes, wraps, and holds its cursor on uncertain commit", async () => {
    const now = new Date("2030-01-01T00:02:05.000Z")
    const stale = (id: string, scanUpdatedAt: string, reviewed: boolean, validReviewed = false) => ({
      id, userId: "user-1", sessionId: `session-${id}`, sessionUserId: "user-1", sessionStatus: "running",
      rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph",
      leaseOwnerId: validReviewed ? "worker-1" : null, leaseVersion: 4,
      leaseStartedAt: validReviewed ? new Date("2030-01-01T00:00:00.000Z") : null,
      leaseExpiresAt: validReviewed ? new Date("2030-01-01T00:01:00.000Z") : null,
      revision: 7, updatedAt: new Date("2030-01-01T00:00:00.000Z"), scanUpdatedAt,
      hasReviewedGenerationCandidate: reviewed,
      ordinaryTurnId: reviewed ? null : id, ordinarySessionId: reviewed ? null : `session-${id}`,
      queuedLeaseVersion: reviewed ? null : 5, queuedRevision: reviewed ? null : 8,
    })
    const candidates = [
      stale("invalid-a", "2030-01-01T00:00:00.000", true),
      stale("invalid-b", "2030-01-01T00:00:00.000", true),
      stale("invalid-c", "2030-01-01T00:00:00.001", true),
      stale("invalid-d", "2030-01-01T00:00:00.001", true),
      stale("ordinary-later", "2030-01-01T00:00:00.002", false),
      stale("reviewed-later", "2030-01-01T00:00:00.003", true, true),
    ]
    const committed = new Set<string>(), pending = new Set<string>(), scanParams: unknown[][] = []
    let scanTransaction = false, failNextScanCommit = false
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql === "BEGIN") { pending.clear(); scanTransaction = false; return { rows: [], rowCount: 0 } }
        if (sql === "COMMIT") {
          if (scanTransaction && failNextScanCommit) { failNextScanCommit = false; pending.clear(); scanTransaction = false; throw new Error("commit uncertain") }
          if (scanTransaction) for (const id of pending) committed.add(id)
          pending.clear(); scanTransaction = false
          return { rows: [], rowCount: 0 }
        }
        if (sql === "ROLLBACK") { pending.clear(); scanTransaction = false; return { rows: [], rowCount: 0 } }
        if (sql.includes("JOIN LATERAL")) return { rows: [], rowCount: 0 }
        if (sql.includes('SELECT turn."id" AS "turnId"')) return { rows: [], rowCount: 0 }
        if (sql.includes("WITH stale")) {
          scanTransaction = true
          if (!params) throw new Error("scan parameters missing")
          scanParams.push([...params])
          const cursorTime = params[2], cursorId = params[3], wrap = params[4] === true
          const compare = (left: typeof candidates[number], right: typeof candidates[number]) =>
            left.scanUpdatedAt.localeCompare(right.scanUpdatedAt) || left.id.localeCompare(right.id)
          let available = candidates.filter(row => !committed.has(row.id) && !pending.has(row.id))
          if (typeof cursorTime === "string" && typeof cursorId === "string") {
            const cursorRow = { ...candidates[0]!, scanUpdatedAt: cursorTime, id: cursorId }
            available = available.filter(row => wrap ? compare(row, cursorRow) <= 0 : compare(row, cursorRow) > 0)
          }
          available.sort(compare)
          const limit = Number(params[1])
          const selected = available.slice(0, limit)
          for (const row of selected) if (!row.hasReviewedGenerationCandidate || row.id === "reviewed-later") pending.add(row.id)
          return { rows: selected, rowCount: selected.length }
        }
        if (sql.startsWith('UPDATE "agent_turns" AS turn')) {
          const row = candidates.find(candidate => candidate.id === params?.[0])
          return { rows: row ? [{ id: row.id, sessionId: row.sessionId, queuedLeaseVersion: 5, queuedRevision: 8 }] : [], rowCount: row ? 1 : 0 }
        }
        if (sql.startsWith("SAVEPOINT ") || sql.startsWith("ROLLBACK TO SAVEPOINT ") || sql.startsWith("RELEASE SAVEPOINT ")) return { rows: [], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    reclaimControl.successfulReviewedTurnId = "reviewed-later"

    await expect(reclaimExpiredTurns(pool, now, 2)).resolves.toEqual([])
    expect(scanParams.at(-1)).toEqual([now, 2, null, null, false])
    failNextScanCommit = true
    await expect(reclaimExpiredTurns(pool, now, 2)).rejects.toThrow("commit uncertain")
    const retryParams = scanParams.at(-1)
    expect(retryParams).toEqual([now, 2, "2030-01-01T00:00:00.000", "invalid-b", false])
    await expect(reclaimExpiredTurns(pool, now, 2)).resolves.toEqual([])
    expect(scanParams.at(-1)).toEqual(retryParams)
    await expect(reclaimExpiredTurns(pool, now, 2)).resolves.toEqual([
      { turnId: "ordinary-later", sessionId: "session-ordinary-later", previousLeaseVersion: 4 },
      { turnId: "reviewed-later", sessionId: "session-reviewed-later", previousLeaseVersion: 4, dispatchLane: "active_reviewed_fill" },
    ])
    expect(scanParams.at(-1)).toEqual([now, 2, "2030-01-01T00:00:00.001", "invalid-d", false])
    await expect(reclaimExpiredTurns(pool, now, 2)).resolves.toEqual([])
    expect(scanParams.slice(-2)).toEqual([
      [now, 2, "2030-01-01T00:00:00.003", "reviewed-later", false],
      [now, 2, "2030-01-01T00:00:00.003", "reviewed-later", true],
    ])
    expect(client.query.mock.calls.filter(([sql]) => sql === "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate")).toHaveLength(8)
  })

  it("rolls back only a reviewed candidate when its first-link record is not persisted", async () => {
    const now = new Date("2030-01-01T00:02:05.000Z"), start = new Date("2030-01-01T00:00:00.000Z")
    const expiry = new Date("2030-01-01T00:02:00.000Z")
    const generation = {
      schemaVersion: "agent-harness.v2.active-reviewed-fill-submit-generation.v1", sourceTurnId: "source-1", rootTaskId: "root-1",
      turnOwnerId: "worker-1", turnLeaseVersion: 4, turnLeaseStartedAt: start.toISOString(),
      turnLeaseExpiresAt: expiry.toISOString(), turnRevision: 7, rootAttemptCount: 1,
      rootLeaseOwnerId: "worker-1", rootLeaseExpiresAt: expiry.toISOString(), fillerTaskId: "filler-1", fillerAttemptCount: 2,
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1", applicationTaskId: "application-1",
      jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1", constraintHash: "a".repeat(64),
      reservationId: "reservation-1", artifactHash: "b".repeat(64), consumedAt: start.toISOString(), executionId: "execution-1", startEventId: "evt_execution-1",
    }
    const app = { applicationTaskId: "application-1", userId: "user-1", sessionId: "session-1", jobId: "job-1", fillTurnId: "turn-1",
      fillTurnSessionId: "session-1", fillTurnUserId: "user-1", workerTaskId: "worker-task-1", data: generation }
    const event = { id: "evt_reviewed_submit_generation_execution-1", actor: "worker", body: "Active reviewed Fill submit generation captured", data: generation }
    const stale = {
      id: "turn-1", userId: "user-1", sessionId: "session-1", sessionUserId: "user-1", sessionStatus: "running", rootTaskId: "root-1",
      source: "user", executionMode: "canonical_task_graph", leaseOwnerId: "worker-1", leaseVersion: 4, leaseStartedAt: start,
      leaseExpiresAt: expiry, revision: 7, updatedAt: start, scanUpdatedAt: "2030-01-01T00:00:00.000", queuedLeaseVersion: null, queuedRevision: null,
      hasReviewedGenerationCandidate: true, ordinaryTurnId: null, ordinarySessionId: null,
    }
    const fake = fakePool((sql, params) => {
      if (sql.includes("JOIN LATERAL")) return { rows: [] }
      if (sql.includes('SELECT turn."id" AS "turnId"')) return { rows: [] }
      if (sql.includes("WITH stale")) return { rows: [stale] }
      if (sql.startsWith('UPDATE "agent_turns" AS turn')) return {
        rows: [{ id: "turn-1", sessionId: "session-1", queuedLeaseVersion: 5, queuedRevision: 8 }], rowCount: 1,
      }
      if (sql.startsWith('SELECT "input" FROM "agent_turns"')) return { rows: [{
        input: { reviewedApplicationMaterialSource: {
          schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source-1",
        } },
      }] }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [{ transaction_id: "123", lock_acquired: null }] }
      if (sql === "SELECT pg_current_xact_id()::text AS transaction_id") return { rows: [{ transaction_id: "123" }] }
      if (sql.includes('SELECT app."id" AS "applicationTaskId"')) return { rows: [app] }
      if (sql.includes('SELECT "id","actor","body","data" FROM "application_task_events"')) return { rows: [event] }
      if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("application_filler")) return { rows: [{
        id: "filler-1", status: "completed", attemptCount: 2, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
      }] }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{
        id: "root-1", status: "running", role: "orchestrator", taskType: "root", attemptCount: 1, leaseOwner: "worker-1",
        leaseExpiresAt: expiry, interruptRequestedAt: null, failureReason: null, completedAt: null, closedAt: null,
        nextAttemptAt: null, result: null,
      }] }
      if (sql.includes("turn.interrupted") || sql.includes("session.pause_requested")) return { rows: [] }
      if (sql.startsWith('SELECT 1 FROM "agent_outbox"')) return { rows: [] }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('"publishedAt","lastError"')) return { rows: [{
        id: "dispatch-1", topic: "agent.turn.dispatch", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-1",
        payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1" }, attemptCount: 3,
        publishedAt: new Date("2030-01-01T00:00:15.000Z"), lastError: null,
      }] }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 0 }
      return {}
    })

    const reclaimed = await reclaimExpiredTurns(fake.pool, now, 1)
    expect(fake.calls.filter(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toHaveLength(1)
    expect(reclaimed).toEqual([])
    expect(fake.calls.filter(([sql]) => sql === "BEGIN")).toHaveLength(2)
    expect(fake.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(2)
    expect(fake.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(0)
    const selection = fake.calls.findIndex(([sql]) => sql.includes("WITH stale"))
    const savepoint = fake.calls.findIndex(([sql]) => sql === "SAVEPOINT active_reviewed_fill_reclaim_candidate")
    const turnCas = fake.calls.findIndex(([sql]) => sql.startsWith('UPDATE "agent_turns" AS turn'))
    const dispatchLock = fake.calls.findIndex(([sql]) => sql.includes('FROM "agent_outbox"') && sql.includes('"publishedAt","lastError"'))
    const privateInsert = fake.calls.findIndex(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))
    const rollbackCandidate = fake.calls.findIndex(([sql]) => sql === "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate")
    const releaseCandidate = fake.calls.findIndex(([sql]) => sql === "RELEASE SAVEPOINT active_reviewed_fill_reclaim_candidate")
    expect(selection).toBeGreaterThan(-1)
    expect(savepoint).toBeGreaterThan(selection)
    expect(turnCas).toBeGreaterThan(savepoint)
    expect(dispatchLock).toBeGreaterThan(turnCas)
    expect(privateInsert).toBeGreaterThan(dispatchLock)
    expect(rollbackCandidate).toBeGreaterThan(privateInsert)
    expect(releaseCandidate).toBeGreaterThan(rollbackCandidate)
    const scheduledScan = fake.calls.find(([sql]) => sql.includes("JOIN LATERAL"))
    expect(scheduledScan?.[1]).toEqual([now, 1, null, null, null, null])
    expect(fake.calls[turnCas]?.[1]).toEqual(["turn-1", "user-1", "root-1", "worker-1", start, expiry, 4, 7, now])
  })
  it("leaves unresolved and legacy automation Turns to their AgentRun retry", async () => {
    const fake = fakePool(sql => sql.includes("WITH stale") ? { rows: [], rowCount: 0 } : {})

    await expect(reclaimExpiredTurns(fake.pool, new Date("2026-09-23T12:00:00Z"), 10)).resolves.toEqual([])

    const stale = fake.calls.find(([sql]) => sql.includes("WITH stale"))?.[0] ?? ""
    expect(stale).toContain('turn."executionMode" = \'canonical_task_graph\'')
  })

  it("keeps ordinary reclaim running when the bounded private scan sees a malformed receipt", async () => {
    const now = new Date("2026-09-23T12:00:00Z")
    const fake = fakePool((sql, params) => {
      if (sql.includes("JOIN LATERAL")) return { rows: [] }
      if (sql.includes('SELECT turn."id" AS "turnId"')) return { rows: [{ turnId: "private-fill", sessionId: "private-session", userId: "private-user" }] }
      if (sql.startsWith('SELECT "id","topic"') && params?.[0] === "reviewed-fill-terminal-only:private-fill") return {
        rows: [{ id: "malformed-private-receipt", topic: "agent.public", aggregateId: "private-session",
          idempotencyKey: "reviewed-fill-terminal-only:private-fill", payload: {}, publishedAt: null, attemptCount: 0, lastError: null }],
      }
      if (sql.includes("WITH stale")) return { rows: [{ id: "ordinary-turn", userId: "ordinary-user", sessionId: "ordinary-session",
        sessionUserId: "ordinary-user", sessionStatus: "running", rootTaskId: null, source: "user", executionMode: null,
        leaseOwnerId: "ordinary-worker", leaseVersion: 7, leaseStartedAt: new Date("2026-09-23T11:00:00Z"),
        leaseExpiresAt: new Date("2026-09-23T11:59:00Z"), revision: 2, updatedAt: new Date("2026-09-23T11:00:00Z"),
        scanUpdatedAt: "2026-09-23T11:00:00.000", hasReviewedGenerationCandidate: false, ordinaryTurnId: "ordinary-turn", ordinarySessionId: "ordinary-session",
        queuedLeaseVersion: 8, queuedRevision: 3 }], rowCount: 1 }
      return { rows: [] }
    })

    await expect(reclaimExpiredTurns(fake.pool, now, 1)).resolves.toEqual([
      { turnId: "ordinary-turn", sessionId: "ordinary-session", previousLeaseVersion: 7 },
    ])
    const ordinary = fake.calls.find(([sql]) => sql.includes("WITH stale"))?.[0] ?? ""
    expect(ordinary).toContain('private_receipt."idempotencyKey" IN')
    expect(ordinary).not.toContain('private_receipt."topic"')
    expect(fake.calls.filter(([sql]) => sql === "BEGIN")).toHaveLength(3)
  })

  describe("stale scheduled Gate recovery", () => {
    const previousSecret = process.env.AGENT_WORKER_SECRET
    beforeEach(() => { process.env.AGENT_WORKER_SECRET = recoverySecret; receiptCounter = 0 })
    afterEach(() => {
      if (previousSecret === undefined) delete process.env.AGENT_WORKER_SECRET
      else process.env.AGENT_WORKER_SECRET = previousSecret
    })

    it("requeues the same Turn for an exact pending receipt and allows other untouched pending receipts", async () => {
      const fake = gatePool([await gateReceipt(), await gateReceipt({ projected: false })])
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([
        { turnId: gateOwner.turnId, sessionId: gateOwner.sessionId, previousLeaseVersion: gateOwner.turnLeaseVersion },
      ])
      const gateSql = fake.calls.find(([sql]) => sql.includes("JOIN LATERAL"))?.[0] ?? ""
      expect(gateSql).toContain('execution."checkpoint" = \'gate\'')
      expect(gateSql).toContain('execution."state"->>\'nextStage\' = \'gate\'')
      expect(gateSql).toContain('LEFT JOIN "agent_approvals" AS approval ON approval."turnId" = stale."turnId"')
      expect(gateSql).toContain('LEFT JOIN "agent_items" AS item ON item."id" = \'agent-wait:approval:\' || approval."id"')
      expect(gateSql).not.toContain('approval."status" IN')
      expect(gateSql).not.toContain('approval."type" =')
      expect(gateSql).not.toContain('item."sessionId" =')
      const update = fake.calls.find(([sql]) => sql.startsWith('UPDATE "agent_turns"'))
      expect(update?.[0]).toContain('"status" = \'queued\'')
      expect(update?.[0]).toContain('"leaseOwnerId" = NULL')
      expect(update?.[0]).toContain('"leaseExpiresAt" = NULL')
      expect(update?.[0]).toContain('"leaseVersion" = "leaseVersion" + 1')
      expect(update?.[0]).toContain('"revision" = "revision" + 1')
      expect(update?.[1]).toEqual([gateOwner.turnId, gateOwner.turnLeaseOwnerId, gateOwner.turnLeaseVersion, recoveryNow])
      expect(fake.calls.filter(([sql]) => sql.startsWith("UPDATE ")).map(([sql]) => sql)).toEqual([update?.[0]])
    })

    it("replays an approved receipt only with its explicit approved canonical wait decision", async () => {
      const fake = gatePool([await gateReceipt({ status: "approved" })])
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toHaveLength(1)
    })

    for (const [name, approvalOverrides] of [
      ["approvalId", { approvalId: "tampered-approval-id" }],
      ["toolCallId", { approvalToolCallId: "tampered-tool-call-id" }],
    ] as const) {
      it(`rejects a receipt when only ${name} is altered`, async () => {
        const fake = gatePool([await gateReceipt(), await gateReceipt({ approvalOverrides })])
        await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([])
        expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
      })
    }

    for (const [name, makeInvalid] of [
      ["rejected current receipt", () => gateReceipt({ status: "rejected" })],
      ["expired current receipt", () => gateReceipt({ expiresAt: new Date("2026-10-20T11:59:59.999Z") })],
      ["consumed current receipt", () => gateReceipt({ status: "consumed" })],
      ["approval subject mismatch", () => gateReceipt({ approvalOverrides: { approvalUserId: "other-user" } })],
      ["approval payload job mismatch", () => gateReceipt({ approvalOverrides: { approvalPayloadJobId: "other-job" } })],
      ["receipt scope mismatch", () => gateReceipt({ approvalOverrides: { scopeHash: "f".repeat(64) } })],
      ["wait title mismatch", () => gateReceipt({ contentOverrides: { title: "Other title" } })],
      ["wait body mismatch", () => gateReceipt({ contentOverrides: { body: "Other body" } })],
      ["wait impact mismatch", () => gateReceipt({ contentOverrides: { impact: { externalSubmission: true } } })],
      ["wait item binding mismatch", () => gateReceipt({ contentOverrides: { toolCallId: "other-tool-call" } })],
    ] as const) {
      it(`rejects a valid receipt set when it also contains a ${name}`, async () => {
        const fake = gatePool([await gateReceipt(), await makeInvalid()])
        await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([])
        expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
      })
    }

    it("requires at least one projected canonical wait item", async () => {
      const fake = gatePool([await gateReceipt({ projected: false })])
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([])
      expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    })

    it("ignores a rejected receipt only when its HMAC is for a prior root attempt", async () => {
      const prior = { ...gateOwner, rootAttemptCount: gateOwner.rootAttemptCount - 1 }
      const fake = gatePool([await gateReceipt(), await gateReceipt({ status: "rejected", signingOwner: prior })])
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toHaveLength(1)
    })

    it("does not authorize recovery with a receipt HMACed for another execution attempt", async () => {
      const prior = { ...gateOwner, executionAttemptCount: gateOwner.executionAttemptCount - 1 }
      const fake = gatePool([await gateReceipt({ signingOwner: prior })])
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([])
    })

    it("does not treat an ordinary approval at a later checkpoint as a stale Gate", async () => {
      const fake = gatePool([await gateReceipt()], "execute", "execute")
      await expect(reclaimExpiredTurns(fake.pool, recoveryNow, 5)).resolves.toEqual([])
      const gateSql = fake.calls.find(([sql]) => sql.includes("JOIN LATERAL"))?.[0] ?? ""
      expect(gateSql).toContain('execution."checkpoint" = \'gate\'')
      expect(gateSql).toContain('execution."state"->>\'nextStage\' = \'gate\'')
      expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    })
  })
})
