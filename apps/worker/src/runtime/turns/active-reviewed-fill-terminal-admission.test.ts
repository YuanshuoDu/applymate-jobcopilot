import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { executionOwnerFence, type TurnExecutionOwnerFence } from "../execution-owner.js"
import { createSettledApprovedFillTerminalAdmission } from "./settled-approved-fill-terminal-admission.js"
import { assertActiveReviewedFillTerminalAdmission, assertActiveReviewedFillTerminalReplayAdmission, bindActiveReviewedFillTerminalAdmission,
  hasActiveReviewedFillTerminalAdmission } from "./active-reviewed-fill-terminal-admission.js"

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), read: vi.fn() }))
vi.mock("./active-reviewed-fill-terminal-claim.js", () => ({ inspectActiveReviewedFillTerminalTransactionProof: mocks.inspect }))
vi.mock("./approved-fill-settled-terminal-proof.js", () => ({ readApprovedFillSettledTerminalProof: mocks.read }))

const lease = { turnId: "fill-turn-1", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-01T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z") }
const nomination = { schemaVersion: "agent-harness.v2.approved-fill-terminal-nomination.v1" as const,
  applicationTaskId: "application-1", jobId: "job-1", fillerTaskId: "filler-1", fillerAttemptCount: 1,
  sourceTurnId: "source-turn-1", sourceGraphRevision: 3, sourceRootTaskId: "source-root-1", writerTaskId: "writer-1",
  reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1", reviewHash: `sha256:${"a".repeat(64)}`,
  reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 2, reviewedContentHash: `sha256:${"b".repeat(64)}`,
  sourceDigest: `sha256:${"c".repeat(64)}`, artifactHash: "d".repeat(64), approvalId: "approval-1", approvalRevision: 5,
  approvalScopeHash: "e".repeat(64), approvalConsumedAt: "2026-12-01T10:00:10.000Z", materialHash: "f".repeat(64),
  answersHash: "0".repeat(64), workerTaskId: "worker-task-1", outboxId: "outbox-1", outboxPublishedAt: "2026-12-01T10:00:11.000Z",
  queuedEventId: "queued-1", submissionAttemptId: "attempt-1", executionId: "execution-1", startedEventId: "started-1",
  settledEventId: "settled-1", terminalEventId: "terminal-1", terminalState: "completed" as const, attemptsMade: 1, attempts: 2 }
const proof = { ...nomination, schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1" as const,
  userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1",
  turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
  turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), rootAttemptCount: 1, submittedResponsePresent: true as const }
const capability = Object.freeze({})
const trustedApprovals = Object.freeze({ inspectSubmissionInTransaction: vi.fn() })
const descriptorApprovals = Object.freeze({ inspectSubmissionInTransaction: vi.fn() })
const lock = { userId: lease.userId, xid8: "123" } as unknown as RootTaskHistoryChronologyLock
const candidateOwner = executionOwnerFence({ kind: "turn", taskId: "root-1", lease })
if (candidateOwner.kind !== "turn") throw new Error("expected turn")
const owner: TurnExecutionOwnerFence = candidateOwner
const step = { id: "old-step", taskId: "root-1", ordinal: 0, attempt: 1, status: "completed", finishReason: "stop",
  errorCode: null as string | null, inputThroughSequence: "4", consumedInputIds: [], inputTokens: 7, outputTokens: 3,
  estimatedCostUsd: "0.125", completedAt: new Date("2026-12-01T09:59:00Z") as Date | null }
function descriptor(ordinal = 1, stepCount = 1) {
  return createSettledApprovedFillTerminalAdmission({ nomination, lease, rootTaskId: "root-1",
    approvals: descriptorApprovals, ordinal, inputThroughSequence: 4n,
    stepCount, toolCallCount: 0, usage: { inputTokens: 7, outputTokens: 3, estimatedCostUsd: 0.125 } })
}
function fixture() {
  const state = { allowed: true, deadlineExpired: false, pendingInput: false, pendingChild: false, pendingOtherWait: false, originalWaitOpen: false, unconsumedWait: false,
    xid8: "123", tenant: lease.userId,
    steps: [step], items: [] as object[], events: [] as object[], maxOrdinal: 0 }
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql.startsWith("SELECT pg_current_xact_id_if_assigned()")) return { rows: [{ xid8: state.xid8, userId: state.tenant }] }
    if (sql.includes('SELECT root."id" FROM "agent_sessions"')) return { rows: state.allowed && !state.deadlineExpired && !state.pendingInput
      && !state.pendingChild && !state.pendingOtherWait && !state.originalWaitOpen && !state.unconsumedWait ? [{ id: "root-1" }] : [] }
    if (sql.includes('SELECT "id","taskId","ordinal"')) return { rows: state.steps }
    if (sql.includes('SELECT "id","stepId","taskId"')) return { rows: state.items }
    if (sql.includes('SELECT event."id",event."type"')) return { rows: state.events }
    if (sql.includes('SELECT MAX("ordinal")')) return { rows: [{ maxOrdinal: state.maxOrdinal }] }
    throw new Error("unexpected query")
  })
  const client = { query } as unknown as PoolClient
  let live = true
  mocks.inspect.mockImplementation((token, actual, actualLock) =>
    live && token === capability && actual === client && actualLock === lock ? { lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals } : undefined)
  mocks.read.mockResolvedValue(proof)
  return { client, query, state, revoke: () => { live = false } }
}

function assertAdmission(client: PoolClient, currentOwner: typeof owner, value: ReturnType<typeof descriptor>, currentLock: RootTaskHistoryChronologyLock, mint: () => void = () => undefined) {
  return assertActiveReviewedFillTerminalAdmission(client, currentOwner, value, currentLock, mint)
}

describe("active reviewed Fill terminal admission", () => {
  beforeEach(() => { vi.clearAllMocks() })
  it("permits only a live, same-client and same-transaction replay capability", async () => {
    const f = fixture(), value = descriptor()
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).rejects.toThrow()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).resolves.toBeUndefined()
    expect(f.query.mock.calls.every(([sql]) => !String(sql).match(/^\s*(INSERT|UPDATE|DELETE)/i))).toBe(true)
    await expect(assertActiveReviewedFillTerminalReplayAdmission({ query: f.query } as unknown as PoolClient, owner, value, lock)).rejects.toThrow()
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, { ...owner, ownerId: "foreign" }, value, lock)).rejects.toThrow()
    f.state.xid8 = "124"
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.xid8 = "123"; f.state.tenant = "foreign"
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.tenant = lease.userId; f.revoke()
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("rejects revocation while the replay transaction is being checked", async () => {
    const f = fixture(), value = descriptor()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    f.query.mockImplementationOnce(async () => { f.revoke(); return { rows: [{ xid8: "123", userId: lease.userId }] } })
    await expect(assertActiveReviewedFillTerminalReplayAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("revalidates the live same-transaction proof and full nonzero durable accounting", async () => {
    const f = fixture(), value = descriptor()
    expect(hasActiveReviewedFillTerminalAdmission(value)).toBe(false)
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    await expect(assertAdmission(f.client, owner, value, lock)).resolves.toBeUndefined()
    expect(mocks.inspect).toHaveBeenCalledTimes(3)
    expect(mocks.read).toHaveBeenCalledTimes(1)
    expect(mocks.read.mock.calls[0]?.[1]?.approvals).toBe(trustedApprovals)
    expect(mocks.read.mock.calls[0]?.[1]?.approvals).not.toBe(descriptorApprovals)
    expect(descriptorApprovals.inspectSubmissionInTransaction).not.toHaveBeenCalled()
    const sql = String(f.query.mock.calls[0]?.[0])
    expect(sql).toContain("turn.interrupt.requested")
    expect(sql).toContain("turn.interrupted")
    expect(sql).toContain("session.pause_requested")
    expect(sql).toContain('"agent_outbox" stopped')
    expect(sql).toContain("pg_current_xact_id_if_assigned()")
    expect(sql).toContain('FROM "agent_inputs" pending')
    expect(sql).toContain("pending.\"delivery\"='follow_up'")
    expect(sql).toContain('pending."consumedByStepId" IS NULL')
    expect(sql).toContain('waiting."userId"=$2 AND waiting."sessionId"=$1')
    expect(sql).toContain('waiting."consumedAt" IS NULL')
    expect(sql).toContain('root."absoluteDeadlineAt">clock_timestamp()')
    expect(sql).toContain('child."rootTaskId"=$4 AND child."id"<>$4')
    expect(sql).toContain("child.\"status\" NOT IN ('completed','failed','interrupted','cancelled')")
    expect(sql).toContain('other."sessionId"=$1 AND other."turnId"=$3')
    expect(sql).not.toContain('other."id"<>')
    expect(sql).toContain("other.\"type\" IN ('approval_request','question') AND other.\"status\" IN ('started','streaming')")
    expect(f.query.mock.calls[0]?.[1]).toHaveLength(10)
  })
  it("counts a closed historical failure without treating it as the current Turn failure", async () => {
    const f = fixture(), value = descriptor(2, 2)
    f.state.steps = [
      { ...step, status: "failed", errorCode: "turn_execution_failed" },
      { ...step, id: "current-step", ordinal: 1, inputTokens: 0, outputTokens: 0, estimatedCostUsd: "0" },
    ]
    f.state.maxOrdinal = 1
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    await expect(assertAdmission(f.client, owner, value, lock)).resolves.toBeUndefined()
    f.state.steps[0] = { ...f.state.steps[0]!, status: "interrupted" }
    await expect(assertAdmission(f.client, owner, value, lock)).resolves.toBeUndefined()
    f.state.steps[0] = { ...f.state.steps[0]!, completedAt: null }
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("rejects forged, foreign, repeated and revoked capabilities without parked fallback", async () => {
    const f = fixture(), value = descriptor(), foreign = { query: f.query } as unknown as PoolClient
    await expect(bindActiveReviewedFillTerminalAdmission({} as never, capability, f.client, lock)).rejects.toThrow()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    await expect(bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)).rejects.toThrow()
    await expect(assertAdmission(foreign, owner, value, lock)).rejects.toThrow()
    f.revoke()
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    expect(hasActiveReviewedFillTerminalAdmission(value)).toBe(true)
    expect(hasActiveReviewedFillTerminalAdmission(JSON.parse(JSON.stringify(value)))).toBe(false)
  })
  it("keeps a failed bind classified active and rejects changed identity or source proof", async () => {
    const f = fixture(), bad = descriptor()
    await expect(bindActiveReviewedFillTerminalAdmission(bad, {}, f.client, lock)).rejects.toThrow()
    expect(hasActiveReviewedFillTerminalAdmission(bad)).toBe(true)
    const value = descriptor()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    await expect(assertAdmission(f.client, { ...owner, ownerId: "foreign" }, value, lock)).rejects.toThrow()
    mocks.read.mockResolvedValue({ ...proof, submittedResponsePresent: false })
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("rejects a capability without its own approval inspector", async () => {
    const f = fixture(), value = descriptor()
    mocks.inspect.mockReturnValueOnce({ lease, proof, reclaim: {}, link: {} })
    await expect(bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)).rejects.toThrow()
    expect(hasActiveReviewedFillTerminalAdmission(value)).toBe(true)
    expect(descriptorApprovals.inspectSubmissionInTransaction).not.toHaveBeenCalled()
  })
  it("rejects a mutable capability-owned approval inspector", async () => {
    const f = fixture(), value = descriptor()
    mocks.inspect.mockReturnValueOnce({ lease, proof, reclaim: {}, link: {}, approvals: { inspectSubmissionInTransaction: vi.fn() } })
    await expect(bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)).rejects.toThrow()
    expect(hasActiveReviewedFillTerminalAdmission(value)).toBe(true)
  })
  it("rejects replacement of the capability-owned inspector before mint", async () => {
    const f = fixture(), value = descriptor(), mint = vi.fn()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    mocks.inspect.mockReturnValueOnce({ lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals })
      .mockReturnValueOnce({ lease, proof, reclaim: {}, link: {}, approvals: descriptorApprovals })
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
  })
  it("rejects a stopped scope, an open Step and changed persisted usage", async () => {
    const f = fixture(), value = descriptor()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    f.state.allowed = false
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.allowed = true
    f.state.deadlineExpired = true
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.deadlineExpired = false
    f.state.steps = [{ ...step, status: "streaming", completedAt: null }]
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.steps = [{ ...step, inputTokens: 8 }]
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.steps = [{ ...step, inputThroughSequence: "5" }]
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
    f.state.steps = [step]
    f.state.maxOrdinal = 1
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("rejects revocation during the durable proof reread", async () => {
    const f = fixture(), value = descriptor()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    mocks.read.mockImplementation(async () => { f.revoke(); return proof })
    await expect(assertAdmission(f.client, owner, value, lock)).rejects.toThrow()
  })
  it("rejects a pending follow-up rather than discarding it", async () => {
    const f = fixture(), value = descriptor(), mint = vi.fn()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    f.state.pendingInput = true
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
  })
  it("rejects an open sibling child or any unresolved question/approval, including the original Wait", async () => {
    const f = fixture(), value = descriptor(), mint = vi.fn()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    f.state.pendingChild = true
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    f.state.pendingChild = false
    f.state.pendingOtherWait = true
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
    f.state.pendingOtherWait = false
    f.state.originalWaitOpen = true
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
    f.state.originalWaitOpen = false
    f.state.unconsumedWait = true
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
    f.state.unconsumedWait = false
    await expect(assertAdmission(f.client, owner, value, lock, mint)).resolves.toBeUndefined()
    expect(mint).toHaveBeenCalledTimes(1)
  })
  it("mints synchronously after the last live inspection and rejects revocation at that boundary", async () => {
    const f = fixture(), value = descriptor(), mint = vi.fn()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    mocks.inspect.mockImplementationOnce(() => ({ lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals }))
      .mockImplementationOnce(() => { f.revoke(); return undefined })
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
    const g = fixture(), good = descriptor(), order: string[] = []
    await bindActiveReviewedFillTerminalAdmission(good, capability, g.client, lock)
    mocks.inspect.mockImplementation(() => { order.push("inspect"); return { lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals } })
    await assertAdmission(g.client, owner, good, lock, () => { order.push("mint") })
    expect(order.slice(-2)).toEqual(["inspect", "mint"])
  })
  it("rejects an asynchronous inspector and never mints", async () => {
    const f = fixture(), value = descriptor(), mint = vi.fn()
    await bindActiveReviewedFillTerminalAdmission(value, capability, f.client, lock)
    mocks.inspect.mockImplementationOnce(() => ({ lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals }))
      .mockImplementationOnce(async () => ({ lease, proof, reclaim: {}, link: {}, approvals: trustedApprovals }))
    await expect(assertAdmission(f.client, owner, value, lock, mint)).rejects.toThrow()
    expect(mint).not.toHaveBeenCalled()
  })
})
