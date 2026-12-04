import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA,
  ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC,
  type ActiveReviewedFillReclaimRecord,
  type ActiveReviewedFillReclaimReceipt,
} from "./active-reviewed-fill-reclaim-receipt.js"
import type { TurnLease } from "./lease.js"
import { rebindActiveReviewedFillReclaimedRoot } from "./active-reviewed-fill-reclaimed-root.js"

const now = new Date("2030-01-01T00:03:01.000Z")
const oldExpiry = "2030-01-01T00:02:00.000Z"
const receipt: ActiveReviewedFillReclaimReceipt = Object.freeze({
  schemaVersion: ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA,
  generationEventId: "evt_reviewed_submit_generation_execution-1", sourceTurnId: "source-1", rootTaskId: "root-1",
  rootAttemptCount: 1, rootLeaseOwnerId: "old-owner", rootLeaseExpiresAt: oldExpiry,
  fillerTaskId: "filler-1", fillerAttemptCount: 2, userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  fillTurnId: "turn-1", applicationTaskId: "application-1", jobId: "job-1", workerTaskId: "worker-task-1",
  approvalId: "approval-1", constraintHash: "a".repeat(64), reservationId: "reservation-1", artifactHash: "b".repeat(64),
  consumedAt: "2030-01-01T00:00:20.000Z", executionId: "execution-1", startEventId: "evt_execution-1",
  turnOwnerId: "old-owner", turnLeaseVersion: 4, turnLeaseStartedAt: "2030-01-01T00:00:00.000Z",
  generationLeaseExpiresAt: "2030-01-01T00:00:30.000Z", turnRevision: 7,
  effectiveLeaseExpiresAt: oldExpiry, effectiveRootLeaseExpiresAt: oldExpiry,
  priorDispatchId: "dispatch-1", priorDispatchKey: "turn-dispatch:turn-1", priorDispatchOwnerId: "old-owner",
  priorDispatchAttemptCount: 3, priorDispatchPublishedAt: "2030-01-01T00:00:15.000Z",
  queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
  queuedLeaseVersion: 5, queuedRevision: 8, reclaimedAt: "2030-01-01T00:02:05.000Z",
})
const idempotencyKey = `active-reviewed-fill-reclaim:v1:${receipt.turnId}:${receipt.turnLeaseVersion}:${receipt.executionId}`
const record: ActiveReviewedFillReclaimRecord = Object.freeze({
  outboxId: `agent-active-reviewed-fill-reclaim-${createHash("sha256").update(idempotencyKey).digest("hex")}`,
  idempotencyKey,
  receipt,
})
const outboxRow = Object.freeze({ id: record.outboxId, topic: ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC,
  aggregateId: receipt.sessionId, idempotencyKey, payload: receipt })
const lease: TurnLease = Object.freeze({ turnId: receipt.turnId, sessionId: receipt.sessionId, userId: receipt.userId,
  ownerId: "new-owner", leaseVersion: 6, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000) })

function client(overrides: { receiptRows?: unknown[]; updateRows?: readonly { id: string }[] } = {}) {
  const calls: Array<{ sql: string; args: readonly unknown[] | undefined }> = []
  const query = vi.fn(async (sql: string, args?: readonly unknown[]) => {
    calls.push({ sql, args })
    if (sql.includes('FROM "agent_outbox" WHERE left("idempotencyKey"')) {
      const rows = overrides.receiptRows ?? [outboxRow]
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('UPDATE "sub_agent_tasks" AS root')) {
      const rows = overrides.updateRows ?? [{ id: receipt.rootTaskId }]
      return { rows, rowCount: rows.length }
    }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as PoolClient, calls, query }
}

describe("active reviewed Fill reclaimed Root rebind", () => {
  it("rereads the exact receipt and atomically transfers the expired Root to the live Turn lease", async () => {
    const fake = client()

    await expect(rebindActiveReviewedFillReclaimedRoot(fake.client, record, lease, now)).resolves.toBe(true)

    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]?.args).toEqual([`active-reviewed-fill-reclaim:v1:${receipt.turnId}:`])
    expect(fake.calls[1]?.sql).toContain('root."leaseOwner"=$10')
    expect(fake.calls[1]?.sql).toContain('root."leaseExpiresAt"=$11 AND root."leaseExpiresAt"<=clock_timestamp()')
    expect(fake.calls[1]?.sql).toContain('turn."leaseVersion"=$6 AND turn."leaseStartedAt"=$7')
    expect(fake.calls[1]?.sql).toContain('turn."leaseExpiresAt">clock_timestamp() AND turn."revision"=$9')
    expect(fake.calls[1]?.sql).toContain('root."absoluteDeadlineAt" IS NULL OR root."absoluteDeadlineAt">clock_timestamp()')
    expect(fake.calls[1]?.sql).toContain("'turn.interrupted'")
    expect(fake.calls[1]?.sql).toContain("'session.pause_requested'")
    expect(fake.calls[1]?.sql).toContain("'session.resume_requested'")
    expect(fake.calls[1]?.sql).toContain('root."attemptCount"=1')
    expect(fake.calls[1]?.args).toEqual([
      receipt.rootTaskId, lease.userId, lease.sessionId, lease.turnId, lease.ownerId, lease.leaseVersion,
      lease.leaseStartedAt, lease.leaseExpiresAt, receipt.queuedRevision + 1, receipt.rootLeaseOwnerId,
      new Date(receipt.effectiveRootLeaseExpiresAt), `agent-task-graph-stop:${lease.sessionId}:${lease.turnId}`,
    ])
  })

  it("does not update when the nominated record differs from the durable receipt", async () => {
    const fake = client()
    const drifted = { ...record, receipt: { ...receipt, queuedRevision: receipt.queuedRevision + 1 } }

    await expect(rebindActiveReviewedFillReclaimedRoot(fake.client, drifted, lease, now)).resolves.toBe(false)
    expect(fake.calls).toHaveLength(1)
  })

  it("requires a nominated receipt and rejects replay after the old Root tuple is gone", async () => {
    const missing = client()
    await expect(rebindActiveReviewedFillReclaimedRoot(missing.client, null, lease, now)).resolves.toBe(false)
    expect(missing.calls).toHaveLength(0)

    const replay = client({ updateRows: [] })
    await expect(rebindActiveReviewedFillReclaimedRoot(replay.client, record, lease, now)).resolves.toBe(false)
    expect(replay.calls[1]?.sql).toContain('root."leaseOwner"=$10')
    expect(replay.calls[1]?.args?.[9]).toBe(receipt.rootLeaseOwnerId)
  })

  it.each([
    ["missing", []], ["ambiguous", [outboxRow, outboxRow]],
    ["malformed", [{ ...outboxRow, payload: { ...receipt, unknown: true } }]],
    ["foreign owner", [{ ...outboxRow, aggregateId: "foreign-session" }]],
  ])("fails closed for %s durable receipt rows", async (_label, receiptRows) => {
    const fake = client({ receiptRows })

    await expect(rebindActiveReviewedFillReclaimedRoot(fake.client, record, lease, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
  })

  it.each([
    ["stale root owner", { updateRows: [] }],
    ["root expiry drift", { updateRows: [] }],
    ["foreign current Turn lease", { updateRows: [] }],
    ["stopped or paused Turn", { updateRows: [] }],
    ["interrupted or deadlined Root", { updateRows: [] }],
  ])("does not rebind after %s", async (_label, options) => {
    const fake = client(options)

    await expect(rebindActiveReviewedFillReclaimedRoot(fake.client, record, lease, now)).resolves.toBe(false)
    expect(fake.calls[1]?.sql).toContain('root."parentTaskId" IS NULL')
    expect(fake.calls[1]?.sql).toContain('root."leaseExpiresAt"=$11 AND root."leaseExpiresAt"<=clock_timestamp()')
  })

  it("rejects an expired, malformed, or overlong new lease before reading the receipt", async () => {
    const expired = { ...lease, leaseExpiresAt: new Date(now.getTime() - 1) }
    const overlong = { ...lease, leaseExpiresAt: new Date(lease.leaseStartedAt.getTime() + 5 * 60_000 + 1) }
    const invalidVersion = { ...lease, leaseVersion: 1 }

    for (const candidate of [expired, overlong, invalidVersion]) {
      const fake = client()
      await expect(rebindActiveReviewedFillReclaimedRoot(fake.client, record, candidate, now)).resolves.toBe(false)
      expect(fake.calls).toHaveLength(0)
    }
  })
})
