import { beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import type { PoolClient } from "pg"
import type { ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import type { TurnLease } from "./lease.js"
import {
  ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON,
  ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_SCHEMA,
  ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC,
  commitActiveReviewedFillInterruptedTerminalInTransaction,
  verifyActiveReviewedFillTerminalResult,
  type ActiveReviewedFillInterruptedTerminalResult,
} from "./active-reviewed-fill-interrupted-terminal.js"

const deps = vi.hoisted(() => ({ inspect: vi.fn(), step: vi.fn(), sign: vi.fn(), event: vi.fn(), witness: vi.fn(), projection: vi.fn() }))
vi.mock("./active-reviewed-fill-terminal-claim.js", () => ({ inspectActiveReviewedFillTerminalTransactionProof: deps.inspect }))
vi.mock("./active-reviewed-fill-interrupted-step-proof.js", () => ({ readActiveReviewedFillInterruptedStepProof: deps.step }))
vi.mock("./active-reviewed-fill-accounting-signature.js", () => ({ signActiveReviewedFillAccountingWithClient: deps.sign }))
vi.mock("../context/objective-history-projection.js", () => ({ updateRootObjectiveHistoryProjection: deps.projection }))
vi.mock("./turn-engine-terminal-transaction.js", async importOriginal => ({
  ...await importOriginal<typeof import("./turn-engine-terminal-transaction.js")>(), appendTerminalEvent: deps.event,
}))
vi.mock("../context/root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("../context/root-task-history-chronology-witness.js")>(), appendRootTaskHistoryChronologyWitness: deps.witness,
}))

const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1",
  leaseVersion: 4, leaseStartedAt: new Date("2030-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2030-01-01T00:01:00.000Z") }
const reclaim = { outboxId: "reclaim-1", idempotencyKey: "reclaim-key", receipt: { rootTaskId: "root-1" } } as unknown as ActiveReviewedFillReclaimRecord
const stepId = "step-1", recordedAt = "2030-01-01T00:00:05.000Z"
const stepEvent = { id: "step-event-1", type: "step.completed", itemId: null, correlationId: stepId, causationId: "model-event-1",
  payload: { stepId, status: "interrupted", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, taskId: "root-1" } }
const turnEvent = { id: "turn-event-1", type: "turn.interrupted", itemId: null, correlationId: lease.turnId, causationId: stepEvent.id,
  payload: { turnId: lease.turnId, taskId: "root-1", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON } }
const result: ActiveReviewedFillInterruptedTerminalResult = { status: "interrupted", stepId, receiptId: "pending-1",
  stepEventId: stepEvent.id, turnInterruptedEventId: turnEvent.id, recordedAt, events: [stepEvent, turnEvent] }

function clientWith(row: Record<string, unknown>): PoolClient {
  return { query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 }) } as unknown as PoolClient
}

function pendingRow(payload: Record<string, unknown>): Record<string, unknown> {
  return { turnStatus: "interrupted", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, completedAt: new Date(recordedAt),
    error: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, rootStatus: "interrupted", leaseOwner: null, rootLeaseExpiresAt: null,
    rootCompletedAt: new Date(recordedAt), failureReason: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, stepStatus: "interrupted",
    stepCompletedAt: new Date(recordedAt), receiptId: result.receiptId, topic: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_TOPIC,
    aggregateId: lease.sessionId, idempotencyKey: `active-reviewed-fill-interrupted-accounting-pending:v1:${lease.turnId}:3`,
    payload, publishedAt: null, attemptCount: 0, lastError: null }
}
const pendingFields = ["accountingStatus", "approvalId", "artifactHash", "applicationTaskId", "claimLeaseExpiresAt", "claimLeaseStartedAt",
  "claimLeaseVersion", "claimOwnerId", "constraintHash", "dispatchGeneration", "dispatchId", "dispatchKey", "errorCode", "executionId",
  "inputThroughSequence", "jobId", "originRecordedAt", "originRootAttemptCount", "originRootLeaseExpiresAt", "originRootLeaseOwnerId",
  "originTurnLeaseExpiresAt", "originTurnLeaseStartedAt", "originTurnLeaseVersion", "originTurnRevision", "reclaimIdempotencyKey",
  "reclaimOutboxId", "recordedAt", "reservationId", "rootTaskId", "schemaVersion", "sessionId", "sourceTurnId", "settledEventId",
  "settledProofHash", "startEventId", "stepAttempt", "stepId", "stepOrdinal", "stepOriginIdempotencyKey", "stepOriginOutboxId",
  "submitOutboxId", "terminalEventId", "turnId", "userId", "workerTaskId"]
function accountingPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...Object.fromEntries(pendingFields.map(field => [field, "placeholder"])), schemaVersion: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_SCHEMA,
    accountingStatus: "pending", errorCode: ACTIVE_REVIEWED_FILL_ACCOUNTING_PENDING_REASON, turnId: lease.turnId, sessionId: lease.sessionId,
    rootTaskId: "root-1", stepId, dispatchGeneration: 3, ...overrides }
}

describe("active reviewed Fill interrupted terminal readback", () => {
  it("accepts one exact Agent interruption and the closed accounting-pending ABI", async () => {
    const payload = accountingPayload()
    const client = clientWith(pendingRow(payload))
    await expect(verifyActiveReviewedFillTerminalResult(client, lease, reclaim, result)).resolves.toBe(true)
    expect(client.query).toHaveBeenCalledOnce()
  })

  it("rejects a receipt that tries to carry the Agent turn-interrupted event id", async () => {
    const payload = accountingPayload({ turnInterruptedEventId: turnEvent.id })
    await expect(verifyActiveReviewedFillTerminalResult(clientWith(pendingRow(payload)), lease, reclaim, result)).resolves.toBe(false)
  })

  it("rejects a non-canonical turn interruption payload", async () => {
    const client = clientWith(pendingRow(accountingPayload()))
    const altered = { ...result, events: [stepEvent, { ...turnEvent, payload: { ...turnEvent.payload, recordedAt } }] }
    await expect(verifyActiveReviewedFillTerminalResult(client, lease, reclaim, altered)).resolves.toBe(false)
  })
})

describe("interrupted terminal signature handoff", () => {
  const signer = { keyId: "test-key", privateKey: generateKeyPairSync("ed25519").privateKey }
  const digest = "a".repeat(64)
  const lock = { userId: lease.userId, xid8: "1" }
  const capability = {}
  const proof = { sourceTurnId: "source-1", applicationTaskId: "application-1", jobId: "job-1", workerTaskId: "worker-1",
    approvalId: "approval-1", approvalScopeHash: "b".repeat(64), submissionAttemptId: "attempt-1", artifactHash: "c".repeat(64),
    executionId: "execution-1", outboxId: "submit-1", startedEventId: "start-1", settledEventId: "settled-1", terminalEventId: "terminal-1" }
  const scoped = { lease, proof, reclaim, link: { dispatchId: "dispatch-1", dispatchKey: "dispatch-key", dispatchGeneration: 3 } }
  const step = { stepId, stepOrdinal: 1, stepAttempt: 1, inputThroughSequence: "2", modelStartedEventId: "model-event-1",
    origin: { outboxId: "origin-1", idempotencyKey: "origin-key", origin: { turnLeaseVersion: 2,
      turnLeaseStartedAt: recordedAt, turnLeaseExpiresAt: recordedAt, turnRevision: 1, rootAttemptCount: 1,
      rootLeaseOwnerId: "old-owner", rootLeaseExpiresAt: recordedAt, recordedAt } } }

  function writerClient() {
    let saved: Record<string, unknown> | undefined
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes("clock_timestamp()")) return { rows: [{ recordedAt: new Date(recordedAt) }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_steps"') || sql.startsWith('UPDATE "agent_turns"') || sql.startsWith('UPDATE "sub_agent_tasks"')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) {
        saved = { id: args[0], topic: args[1], aggregateId: args[2], idempotencyKey: args[3], payload: JSON.parse(String(args[4])), publishedAt: null, attemptCount: 0, lastError: null }
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_outbox" WHERE "idempotencyKey"')) return { rows: [saved], rowCount: 1 }
      if (sql.includes('FROM "agent_turns" turn JOIN')) return { rows: [{ ...pendingRow(saved!.payload as Record<string, unknown>), receiptId: saved!.id }], rowCount: 1 }
      throw new Error("unexpected query in writer test")
    })
    return { client: { query } as unknown as PoolClient, query, saved: () => saved }
  }
  beforeEach(() => {
    vi.clearAllMocks()
    deps.step.mockResolvedValue(step)
    deps.event.mockImplementation(async (_client, event) => event)
    deps.witness.mockResolvedValue(undefined)
    deps.projection.mockResolvedValue(true)
    deps.sign.mockResolvedValue({ id: "signed-1" })
  })
  it("passes the locked persisted pending row, original proof, lease and observation to the signer on the same client", async () => {
    const { client, saved } = writerClient()
    deps.inspect.mockImplementation((actual, actualClient, actualLock) => actual === capability && actualClient === client && actualLock === lock
      ? { ...scoped, firstTerminalEventDigest: digest, accountingSigner: signer } : undefined)
    const result = await commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })
    expect(result.status).toBe("interrupted")
    expect(deps.sign).toHaveBeenCalledOnce()
    expect(deps.sign).toHaveBeenCalledWith(client, { pending: saved(), proof, lease, firstTerminalEventDigest: digest, signer })
    expect(deps.projection).toHaveBeenCalledExactlyOnceWith(client, { userId: lease.userId, sessionId: lease.sessionId,
      turnId: lease.turnId, rootTaskId: "root-1" }, { terminalEventId: `turn:${lease.turnId}:event:turn-interrupted` })
    expect(deps.witness).toHaveBeenCalledOnce()
  })
  it.each(["unavailable", "throws"])("does not return success when signing %s", async mode => {
    const { client } = writerClient()
    deps.inspect.mockReturnValue({ ...scoped, firstTerminalEventDigest: digest, accountingSigner: signer })
    if (mode === "unavailable") deps.sign.mockResolvedValueOnce(null)
    else deps.sign.mockRejectedValueOnce(new Error("signing failed"))
    await expect(commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })).rejects.toThrow()
    expect(deps.witness).not.toHaveBeenCalled()
  })
  it("rejects a selected signer when the first observation is absent", async () => {
    const { client } = writerClient()
    deps.inspect.mockReturnValue({ ...scoped, accountingSigner: signer })
    await expect(commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })).rejects.toThrow()
    expect(deps.sign).not.toHaveBeenCalled()
    expect(deps.witness).not.toHaveBeenCalled()
  })
  it("rejects an unavailable transaction capability before any write", async () => {
    const { client, query } = writerClient()
    deps.inspect.mockReturnValue(undefined)
    await expect(commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })).rejects.toThrow()
    expect(query).not.toHaveBeenCalled()
  })
  it("rejects an unconfirmed terminal projection before receipt or signature", async () => {
    const { client, saved } = writerClient()
    deps.inspect.mockReturnValue({ ...scoped, firstTerminalEventDigest: digest, accountingSigner: signer })
    deps.projection.mockResolvedValueOnce(false)
    await expect(commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })).rejects.toThrow()
    expect(saved()).toBeUndefined()
    expect(deps.sign).not.toHaveBeenCalled()
  })
  it("retains the original writer behavior when no signer is configured", async () => {
    const { client } = writerClient()
    deps.inspect.mockReturnValue(scoped)
    await expect(commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock: lock as never, capability: capability as never })).resolves.toMatchObject({ status: "interrupted" })
    expect(deps.sign).not.toHaveBeenCalled()
  })
})
