import { describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import { reviewedFillAccountingTerminalEventDigest } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import type { Pool, PoolClient } from "pg"
import type { TurnJobPayload, TurnLease } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId } from "./recovery-scanner-common.js"
import { activeReviewedFillDispatchLinkKey, activeReviewedFillRecoveryOwner, ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA,
  ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC, type ActiveReviewedFillDispatchLink } from "./active-reviewed-fill-dispatch-link.js"
import { ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA, ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC,
  type ActiveReviewedFillReclaimRecord, type ActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { inspectActiveReviewedFillTerminalTransactionProof, withActiveReviewedFillTerminalClaim,
  type ActiveReviewedFillTerminalStage } from "./active-reviewed-fill-terminal-claim.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { AtomicTurnCompletionResult } from "./turn-engine-types.js"

const deps = vi.hoisted(() => ({ reclaim: vi.fn(), settled: vi.fn(), approvalStore: vi.fn() }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./active-reviewed-fill-reclaim-receipt.js")>()
  return { ...actual, readActiveReviewedFillReclaimReceipt: deps.reclaim }
})
vi.mock("./approved-fill-settled-terminal-proof.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./approved-fill-settled-terminal-proof.js")>()
  return { ...actual, readApprovedFillSettledTerminalProof: deps.settled }
})
vi.mock("../approval/pg-store.js", () => ({ createPgApprovalStore: deps.approvalStore }))

const now = new Date("2030-01-01T00:03:01.000Z")
const terminalObservation = { id: "terminal-1", taskId: "application-1", type: "submission_terminal_observed", actor: "worker",
  body: "Worker observed a final terminal submit delivery", createdAt: new Date("2030-01-01T00:02:00.000Z"), data: {
    applicationTaskId: "application-1", userId: "user-1", jobId: "job-1", sessionId: "session-1", fillTurnId: "turn-1",
    workerTaskId: "worker-task-1", approvalId: "approval-1", receiptId: "approval-1", constraintHash: "a".repeat(64),
    terminalState: "completed", attemptsMade: 0, attempts: 5 } }
const firstDigest = reviewedFillAccountingTerminalEventDigest(terminalObservation)!
const signer = { keyId: "test-key", privateKey: generateKeyPairSync("ed25519").privateKey }
const oldExpiry = "2030-01-01T00:02:00.000Z"
const payload: TurnJobPayload = { turnId: "turn-1", sessionId: "session-1", ownerId: "active-reviewed-fill-recovery:agent-reclaim-1" }
const reclaimReceipt: ActiveReviewedFillReclaimReceipt = Object.freeze({
  schemaVersion: ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA, generationEventId: "evt_reviewed_submit_generation_execution-1",
  sourceTurnId: "source-1", rootTaskId: "root-1", rootAttemptCount: 1, rootLeaseOwnerId: "worker-old", rootLeaseExpiresAt: oldExpiry,
  fillerTaskId: "filler-1", fillerAttemptCount: 2, userId: "user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1",
  applicationTaskId: "application-1", jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1",
  constraintHash: "a".repeat(64), reservationId: "reservation-1", artifactHash: "b".repeat(64), consumedAt: "2030-01-01T00:00:20.000Z",
  executionId: "execution-1", startEventId: "evt_execution-1", turnOwnerId: "worker-old", turnLeaseVersion: 4,
  turnLeaseStartedAt: "2030-01-01T00:00:00.000Z", generationLeaseExpiresAt: "2030-01-01T00:00:30.000Z", turnRevision: 7,
  effectiveLeaseExpiresAt: oldExpiry, effectiveRootLeaseExpiresAt: oldExpiry, priorDispatchId: "dispatch-1",
  priorDispatchKey: turnDispatchKey("turn-1"), priorDispatchOwnerId: "worker-old", priorDispatchAttemptCount: 11,
  priorDispatchPublishedAt: "2030-01-01T00:00:15.000Z", queuedStatus: "queued", queuedLeaseOwnerId: null,
  queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null, queuedLeaseVersion: 6, queuedRevision: 20,
  reclaimedAt: "2030-01-01T00:02:05.000Z",
})
const reclaimKey = `active-reviewed-fill-reclaim:v1:${reclaimReceipt.turnId}:${reclaimReceipt.turnLeaseVersion}:${reclaimReceipt.executionId}`
const reclaim: ActiveReviewedFillReclaimRecord = Object.freeze({
  outboxId: "agent-reclaim-1", idempotencyKey: reclaimKey, receipt: reclaimReceipt,
})
const generation = 12
const linkKey = activeReviewedFillDispatchLinkKey(reclaim.outboxId)
const link: ActiveReviewedFillDispatchLink = Object.freeze({
  schemaVersion: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA, state: "armed", reclaimOutboxId: reclaim.outboxId,
  reclaimIdempotencyKey: reclaim.idempotencyKey, userId: reclaimReceipt.userId, sessionId: reclaimReceipt.sessionId,
  turnId: reclaimReceipt.turnId, rootTaskId: reclaimReceipt.rootTaskId, turnOwnerId: reclaimReceipt.turnOwnerId,
  queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
  queuedLeaseVersion: reclaimReceipt.queuedLeaseVersion, queuedRevision: reclaimReceipt.queuedRevision,
  priorDispatchId: reclaimReceipt.priorDispatchId, priorDispatchKey: reclaimReceipt.priorDispatchKey,
  priorDispatchOwnerId: reclaimReceipt.priorDispatchOwnerId, priorDispatchAttemptCount: reclaimReceipt.priorDispatchAttemptCount,
  priorDispatchPublishedAt: reclaimReceipt.priorDispatchPublishedAt, dispatchId: reclaimReceipt.priorDispatchId,
  dispatchKey: reclaimReceipt.priorDispatchKey, dispatchOwnerId: activeReviewedFillRecoveryOwner(reclaim.outboxId), dispatchGeneration: generation,
})
const proof: ApprovedFillSettledTerminalProof = Object.freeze({
  schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: "user-1", sessionId: "session-1",
  fillTurnId: "turn-1", rootTaskId: "root-1", applicationTaskId: "application-1", jobId: "job-1",
  turnOwnerId: payload.ownerId, turnLeaseVersion: 7, turnLeaseStartedAt: now.toISOString(),
  turnLeaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(), rootAttemptCount: 1, fillerTaskId: "filler-1",
  fillerAttemptCount: 2, sourceTurnId: "source-1", sourceGraphRevision: 9, sourceRootTaskId: "source-root-1",
  writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1", reviewHash: "review-hash",
  reviewedArtifactId: "artifact-1", reviewedArtifactVersion: 2, reviewedContentHash: "content-hash", sourceDigest: "source-digest",
  artifactHash: "b".repeat(64), approvalId: "approval-1", approvalRevision: 3, approvalScopeHash: "a".repeat(64),
  approvalConsumedAt: reclaimReceipt.consumedAt, materialHash: "material-hash", answersHash: "answers-hash",
  workerTaskId: "worker-task-1", outboxId: "submit-outbox-1", submissionAttemptId: reclaimReceipt.reservationId,
  outboxPublishedAt: "2030-01-01T00:00:25.000Z", queuedEventId: "queued-1", executionId: "execution-1",
  startedEventId: reclaimReceipt.startEventId, settledEventId: "settled-1", terminalEventId: "terminal-1",
  terminalState: "completed", attemptsMade: 0, attempts: 5, submittedResponsePresent: true,
})
let capturedLease: TurnLease | null = null
let capturedCapability: unknown
let capturedChronologyLock: RootTaskHistoryChronologyLock | null = null
let capturedScope: ReturnType<typeof inspectActiveReviewedFillTerminalTransactionProof>
type ApprovalStore = ReturnType<typeof import("../approval/pg-store.js").createPgApprovalStore>
let capturedApprovals: ApprovalStore | undefined
let capturedSettledApprovals: ApprovalStore | undefined
const completionResult: AtomicTurnCompletionResult = { status: "completed", finalItemId: "final-1", events: [
  { id: "terminal-event-1", type: "turn.completed", itemId: "final-1", correlationId: "step-1", causationId: "item-completed-event-1",
    payload: { turnId: "turn-1", taskId: "root-1", finalItemId: "final-1" } },
] }

type Options = Readonly<{ pause?: boolean; stop?: boolean; turnUpdateFails?: boolean; rootUpdateFails?: boolean; dispatchCount?: number;
  dispatchPublished?: Date | null; ackFails?: boolean; settled?: ApprovedFillSettledTerminalProof | null; ownerRows?: Row[]; loseCommitAck?: boolean;
  observation?: "missing" | "invalid"; duplicateObservation?: boolean; withSigner?: boolean }>
type Row = Record<string, unknown>
type State = { session: Row; turn: Row; root: Row; dispatch: Row; finalItem: Row | null; terminalEvent: Row | null; itemCompletedEvent: Row | null;
  rootRebound: boolean; terminalCompleted: boolean; committed: boolean; trace: string[] }
type Harness = { client: PoolClient; state: State; query: ReturnType<typeof vi.fn>; options: Options }

function makeHarness(options: Options = {}): Harness {
  const dispatchPayload = payload
  const state: State = {
    session: { id: "session-1", userId: "user-1", status: "running" },
    turn: { id: "turn-1", sessionId: "session-1", userId: "user-1", rootTaskId: "root-1", source: "user",
      executionMode: "canonical_task_graph", status: "queued", leaseOwnerId: null, leaseVersion: 6, leaseStartedAt: null,
      leaseExpiresAt: null, revision: 20, completedAt: null, error: null },
    root: { id: "root-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", attemptCount: 1,
      leaseOwner: "worker-old", leaseExpiresAt: new Date(oldExpiry), status: "running", result: null, completedAt: null },
    dispatch: { id: link.dispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: link.sessionId, idempotencyKey: link.dispatchKey,
      payload: dispatchPayload, publishedAt: options.dispatchPublished ?? null, attemptCount: options.dispatchCount ?? generation, lastError: null },
    finalItem: null, terminalEvent: null, itemCompletedEvent: null, rootRebound: false, terminalCompleted: false, committed: false, trace: [],
  }
  let snapshot: State | null = null
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (sql.startsWith("BEGIN")) { snapshot = structuredClone(state); return { rows: [], rowCount: 0, command: "BEGIN" } }
    if (sql === "COMMIT") {
      state.committed = true
      if (options.loseCommitAck) throw new Error("commit_ack_unavailable")
      return { rows: [], rowCount: 0, command: "COMMIT" }
    }
    if (sql === "ROLLBACK") {
      if (!state.committed && snapshot) Object.assign(state, snapshot)
      return { rows: [], rowCount: 0, command: "ROLLBACK" }
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [{ transaction_id: "77" }], rowCount: 1 }
    if (sql.includes("SELECT pg_current_xact_id()::text AS transaction_id")) return { rows: [{ transaction_id: "77" }], rowCount: 1 }
    if (sql.includes('SELECT pg_current_xact_id()::text AS "xid8"')) return { rows: [{ xid8: "77" }], rowCount: 1 }
    if (sql.startsWith("SELECT set_config")) return { rows: [{ set_config: args[1] }], rowCount: 1 }
    if (sql.includes('SELECT session."id" AS "sessionId",turn."id" AS "turnId"')) return {
      rows: options.ownerRows ?? [{ sessionId: "session-1", turnId: "turn-1", userId: "user-1", rootTaskId: "root-1" }], rowCount: 1,
    }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
      const owned = state.session.id === args[0] && state.session.userId === args[1] && state.session.status === "running"
      if (owned) state.trace.push("session-lock")
      return { rows: owned ? [state.session] : [], rowCount: owned ? 1 : 0 }
    }
    if (sql.startsWith('SELECT session."id" FROM "agent_sessions"') && sql.includes("NOT EXISTS")) {
      return { rows: options.pause ? [] : [{ id: "session-1" }], rowCount: options.pause ? 0 : 1 }
    }
    if (sql.includes('FROM "agent_turns" WHERE') && sql.includes("FOR UPDATE")) {
      const owned = state.turn.id === args[0] && state.turn.sessionId === args[1] && state.turn.userId === args[2]
      if (owned) state.trace.push("turn-lock")
      return { rows: owned ? [state.turn] : [], rowCount: owned ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE') && args[0] === linkKey) {
      return { rows: [{ id: `agent-${linkKey}`, topic: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC, aggregateId: link.sessionId,
        idempotencyKey: linkKey, payload: link, publishedAt: null, attemptCount: 0, lastError: null }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "agent_turns" AS turn')) {
      if (options.turnUpdateFails || options.stop || state.turn.status !== "queued" || state.turn.revision !== link.queuedRevision) return { rows: [], rowCount: 0 }
      const start = args[4] as Date, leaseMs = Number(args[5])
      state.turn = { ...state.turn, status: "in_progress", leaseOwnerId: payload.ownerId, leaseStartedAt: start,
        leaseExpiresAt: new Date(start.getTime() + leaseMs), leaseVersion: Number(state.turn.leaseVersion) + 1,
        revision: Number(state.turn.revision) + 1 }
      return { rows: [state.turn], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "sub_agent_tasks" AS root')) {
      if (options.rootUpdateFails) return { rows: [], rowCount: 0 }
      state.root = { ...state.root, leaseOwner: payload.ownerId, leaseExpiresAt: state.turn.leaseExpiresAt }
      state.rootRebound = true
      return { rows: [{ id: "root-1" }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2')) return { rows: [state.dispatch], rowCount: 1 }
    if (sql.startsWith('UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp()')) {
      state.trace.push("ack")
      if (options.ackFails) return { rows: [], rowCount: 0 }
      const at = new Date("2030-01-01T00:03:02.000Z")
      state.dispatch = { ...state.dispatch, publishedAt: at, attemptCount: generation + 1 }
      return { rows: [{ id: state.dispatch.id, attemptCount: generation + 1, publishedAt: at }], rowCount: 1 }
    }
    if (sql.includes('SELECT 1 AS "verified" FROM "agent_turns" AS turn')) {
      const terminalArgsMatch = state.terminalEvent?.id === args[3] && state.terminalEvent?.correlationId === args[7]
        && state.terminalEvent?.idempotencyKey === args[4]
        && state.terminalEvent?.causationId === args[10] && state.itemCompletedEvent?.id === args[10]
        && state.finalItem?.id === args[5] && state.root.id === args[6] && state.root.attemptCount === args[8]
        && state.turn.leaseVersion === args[9]
      const complete = state.terminalCompleted && terminalArgsMatch && state.turn.status === "completed"
        && state.turn.leaseOwnerId === null && state.turn.leaseStartedAt === null && state.turn.leaseExpiresAt === null
        && state.root.status === "completed" && state.root.leaseOwner === null && state.root.leaseExpiresAt === null
        && state.finalItem?.status === "completed" && state.itemCompletedEvent?.status === "completed"
        && state.itemCompletedEvent?.idempotencyKey === `turn:${state.turn.id}:event:final-completed:${state.finalItem?.id}:1`
      state.trace.push("terminal-proof")
      return { rows: complete ? [{ verified: 1 }] : [], rowCount: complete ? 1 : 0 }
    }
    throw new Error(`unexpected query: ${sql.slice(0, 100)}`)
  })
  const client = { query, release: vi.fn() } as unknown as PoolClient
  return { client, state, query, options }
}

function run(fake: Harness, request: TurnJobPayload = payload, jobId = turnJobId(payload.turnId, generation),
  complete?: Parameters<typeof withActiveReviewedFillTerminalClaim>[1], onStage?: (stage: ActiveReviewedFillTerminalStage) => void) {
  capturedLease = null
  capturedCapability = undefined
  capturedChronologyLock = null
  capturedScope = undefined
  capturedApprovals = undefined
  capturedSettledApprovals = undefined
  deps.approvalStore.mockClear()
  deps.reclaim.mockImplementation(async () => reclaim)
  deps.settled.mockImplementation(async (_client, input) => {
    capturedLease = input.lease as TurnLease
    capturedSettledApprovals = input.approvals
    const result = fake.options.settled === undefined ? proof : fake.options.settled
    if (result && fake.options.observation !== "missing") {
      input.onTerminalObservation?.(fake.options.observation === "invalid" ? { ...terminalObservation, actor: "user" } : terminalObservation)
      if (fake.options.duplicateObservation) input.onTerminalObservation?.(terminalObservation)
    }
    return result
  })
  const approvals = { inspectSubmissionInTransaction: vi.fn() } as unknown as ApprovalStore
  deps.approvalStore.mockImplementation(() => { fake.state.trace.push("approval-store"); capturedApprovals = approvals; return approvals })
  const pool = { connect: async () => fake.client } as unknown as Pool
  return withActiveReviewedFillTerminalClaim({ pool, payload: request, jobId, now, leaseMs: 60_000,
    ...(onStage ? { onStage } : {}),
    ...(fake.options.withSigner ? { accountingSigner: signer } : {}) }, complete ?? (async (client, lock, capability) => {
      capturedCapability = capability
      capturedChronologyLock = lock
      capturedScope = inspectActiveReviewedFillTerminalTransactionProof(capability, client, lock)
      if (capturedScope) persistCanonicalCompletion(fake)
      fake.state.trace.push("complete")
      return completionResult
    }))
}

function persistCanonicalCompletion(fake: Harness): void {
  const event = completionResult.events[0]!
  fake.state.terminalCompleted = true
  fake.state.turn = { ...fake.state.turn, status: "completed", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null,
    completedAt: now, revision: 22 }
  fake.state.root = { ...fake.state.root, status: "completed", leaseOwner: null, leaseExpiresAt: null, completedAt: now,
    result: { status: "completed", finalItemId: completionResult.finalItemId } }
  fake.state.finalItem = { id: completionResult.finalItemId, status: "completed", type: "agent_message", phase: "final_answer", revision: 1 }
  fake.state.itemCompletedEvent = { id: "item-completed-event-1", type: "item.completed", actor: "orchestrator", status: "completed",
    idempotencyKey: `turn:turn-1:event:final-completed:${completionResult.finalItemId}:1` }
  fake.state.terminalEvent = { id: event.id, correlationId: event.correlationId, causationId: fake.state.itemCompletedEvent.id,
    idempotencyKey: "turn:turn-1:event:turn-completed" }
}

describe("active reviewed Fill terminal claim", () => {
  it("reports only a fixed owner-lookup stage while preserving safe denial", async () => {
    const stages: ActiveReviewedFillTerminalStage[] = []
    await expect(run(makeHarness({ ownerRows: [] }), payload, turnJobId(payload.turnId, generation), undefined,
      stage => { stages.push(stage) })).resolves.toBeNull()
    expect(stages).toEqual(["input", "owner_lookup"])
  })
  it("keeps observer failures outside the claim transaction result", async () => {
    await expect(run(makeHarness(), payload, turnJobId(payload.turnId, generation), undefined, () => { throw new Error("ignored") }))
      .resolves.toEqual(completionResult)
  })
  it("preserves the unconfigured path without demanding a terminal observation", async () => {
    const fake = makeHarness({ observation: "missing" })
    await expect(run(fake)).resolves.toEqual(completionResult)
    expect(capturedScope?.firstTerminalEventDigest).toBeUndefined()
    expect(capturedScope?.accountingSigner).toBeUndefined()
    expect(fake.state.trace).toContain("ack")
  })
  it.each([{ observation: "missing" as const }, { observation: "invalid" as const }, { duplicateObservation: true }])(
    "rolls back before completion or ACK when the first observation is absent or ambiguous: %o", async options => {
      const fake = makeHarness({ ...options, withSigner: true })
      await expect(run(fake)).resolves.toBeNull()
      expect(fake.state.committed).toBe(false)
      expect(fake.state.turn.status).toBe("queued")
      expect(fake.state.trace).not.toContain("complete")
      expect(fake.state.trace).not.toContain("ack")
    },
  )
  it.each(["terminal_observation_changed", "terminal_projection_unavailable"])("rolls back without ACK when the terminal writer fails: %s", async failure => {
    const fake = makeHarness({ withSigner: true })
    await expect(run(fake, payload, turnJobId(payload.turnId, generation), async (client, lock, capability) => {
      const scoped = inspectActiveReviewedFillTerminalTransactionProof(capability, client, lock)
      expect(scoped?.firstTerminalEventDigest).toBe(firstDigest)
      fake.state.terminalCompleted = true
      throw new Error(failure)
    })).rejects.toThrow(failure)
    expect(fake.state.turn.status).toBe("queued")
    expect(fake.state.terminalCompleted).toBe(false)
    expect(fake.state.trace).not.toContain("ack")
    expect(fake.state.committed).toBe(false)
  })
  it("completes from the exact claim proof, then ACKs before the same canonical commit", async () => {
    const fake = makeHarness({ withSigner: true })
    await expect(run(fake)).resolves.toEqual(completionResult)

    expect(capturedScope).toMatchObject({ lease: { turnId: "turn-1", ownerId: payload.ownerId, leaseVersion: 7 }, proof,
      firstTerminalEventDigest: firstDigest })
    expect(fake.state.turn).toMatchObject({ status: "completed", revision: 22, leaseVersion: 7, leaseOwnerId: null, leaseExpiresAt: null })
    expect(fake.state.rootRebound).toBe(true)
    expect(fake.state.terminalCompleted).toBe(true)
    expect(fake.state.dispatch).toMatchObject({ attemptCount: generation + 1, publishedAt: expect.any(Date) })
    expect(fake.state.trace).toEqual(["session-lock", "turn-lock", "approval-store", "complete", "terminal-proof", "ack"])
    expect(deps.approvalStore).toHaveBeenCalledTimes(1)
    expect(deps.approvalStore.mock.calls[0]?.[1]).toEqual({ userId: "user-1" })
    expect(capturedScope?.approvals).toBe(capturedApprovals)
    expect(Object.isFrozen(capturedScope?.approvals)).toBe(true)
    expect(capturedSettledApprovals).toBe(capturedApprovals)
    expect(inspectActiveReviewedFillTerminalTransactionProof(capturedCapability, fake.client, capturedChronologyLock!)).toBeUndefined()
    const sourceFence = fake.query.mock.calls.findIndex(([sql]) => String(sql).includes("pg_advisory_xact_lock(hashtextextended($1::text, 0))"))
    const chronologyLock = fake.query.mock.calls.findIndex(([sql]) => String(sql).includes("pg_advisory_xact_lock(hashtextextended($1::text || $2::text, 0))"))
    const sessionLock = fake.query.mock.calls.findIndex(([sql]) => String(sql).includes('FROM "agent_sessions"') && String(sql).includes("FOR UPDATE"))
    const turnLock = fake.query.mock.calls.findIndex(([sql]) => String(sql).includes('FROM "agent_turns" WHERE') && String(sql).includes("FOR UPDATE"))
    const turnUpdate = fake.query.mock.calls.findIndex(([sql]) => String(sql).startsWith('UPDATE "agent_turns" AS turn'))
    const rootUpdate = fake.query.mock.calls.findIndex(([sql]) => String(sql).startsWith('UPDATE "sub_agent_tasks" AS root'))
    const dispatchAck = fake.query.mock.calls.findIndex(([sql]) => String(sql).startsWith('UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp()'))
    expect(sourceFence).toBeLessThan(sessionLock)
    expect(sourceFence).toBeLessThan(chronologyLock)
    expect(chronologyLock).toBeLessThan(sessionLock)
    expect(sessionLock).toBeLessThan(turnLock)
    expect(turnLock).toBeLessThan(turnUpdate)
    expect(turnUpdate).toBeLessThan(rootUpdate)
    expect(rootUpdate).toBeLessThan(dispatchAck)
  })

  it("reveals the scoped proof only for the exact client and chronology brand, then revokes it", async () => {
    const fake = makeHarness()
    await run(fake, payload, turnJobId(payload.turnId, generation), async (client, lock, capability) => {
      expect(inspectActiveReviewedFillTerminalTransactionProof(capability, client, { ...lock } as RootTaskHistoryChronologyLock)).toBeUndefined()
      expect(inspectActiveReviewedFillTerminalTransactionProof(capability, { query: vi.fn() } as unknown as PoolClient, lock)).toBeUndefined()
      expect(inspectActiveReviewedFillTerminalTransactionProof(capability, client, lock)).toMatchObject({ proof, reclaim, link })
      persistCanonicalCompletion(fake)
      return completionResult
    })
    expect(inspectActiveReviewedFillTerminalTransactionProof(capturedCapability, fake.client, capturedChronologyLock!)).toBeUndefined()
  })

  it("rolls back if canonical completion does not inspect its transaction proof", async () => {
    const fake = makeHarness()
    await expect(run(fake, payload, turnJobId(payload.turnId, generation), async () => completionResult)).resolves.toBeNull()
    expect(fake.state.turn).toMatchObject({ status: "queued", revision: 20, leaseVersion: 6 })
    expect(fake.state.rootRebound).toBe(false)
    expect(fake.state.terminalCompleted).toBe(false)
    expect(fake.state.dispatch.attemptCount).toBe(generation)
  })

  it("does not ACK a fabricated completed result without the persisted Turn, Root, final item, and event", async () => {
    const fake = makeHarness()
    await expect(run(fake, payload, turnJobId(payload.turnId, generation), async (client, lock, capability) => {
      expect(inspectActiveReviewedFillTerminalTransactionProof(capability, client, lock)).toBeDefined()
      return completionResult
    })).resolves.toBeNull()
    expect(fake.state.turn).toMatchObject({ status: "queued", revision: 20, leaseVersion: 6 })
    expect(fake.state.root).toMatchObject({ status: "running", leaseOwner: "worker-old" })
    expect(fake.state.dispatch.attemptCount).toBe(generation)
    expect(fake.state.trace).not.toContain("ack")
  })

  it("accepts only the already-published generation plus its single ACK increment", async () => {
    const fake = makeHarness({ dispatchCount: generation + 1, dispatchPublished: new Date("2030-01-01T00:03:00.000Z") })
    await expect(run(fake)).resolves.toEqual(completionResult)
    expect(fake.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp()'))).toBe(false)
  })

  it.each([
    ["previous acknowledged count", { dispatchCount: reclaimReceipt.priorDispatchAttemptCount, dispatchPublished: null }],
    ["extra count increment", { dispatchCount: generation + 2, dispatchPublished: new Date("2030-01-01T00:03:00.000Z") }],
  ])("rolls back after a dispatch row at the wrong %s", async (_label, options) => {
    const fake = makeHarness(options)
    await expect(run(fake)).resolves.toBeNull()
    expect(fake.state.turn.status).toBe("queued")
    expect(fake.state.rootRebound).toBe(false)
    expect(fake.state.dispatch.attemptCount).toBe(options.dispatchCount)
  })

  it("rolls back Turn and Root mutations when current settled evidence drifts", async () => {
    const fake = makeHarness({ settled: { ...proof, approvalId: "foreign-approval" } })
    await expect(run(fake)).resolves.toBeNull()
    expect(fake.state.turn).toMatchObject({ status: "queued", revision: 20, leaseVersion: 6 })
    expect(fake.state.root).toMatchObject({ leaseOwner: "worker-old", leaseExpiresAt: new Date(oldExpiry) })
    expect(fake.state.dispatch.attemptCount).toBe(generation)
    expect(fake.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp()'))).toBe(false)
  })

  it("requires the settled attempt to match the reservation in the immutable reclaim proof", async () => {
    const fake = makeHarness({ settled: { ...proof, submissionAttemptId: "other-attempt" } })
    await expect(run(fake)).resolves.toBeNull()
    expect(fake.state.turn).toMatchObject({ status: "queued", revision: 20, leaseVersion: 6 })
    expect(fake.state.rootRebound).toBe(false)
    expect(fake.state.dispatch.attemptCount).toBe(generation)
  })

  it.each([
    ["wrong active job id", turnJobId(payload.turnId, generation + 1), payload],
    ["foreign dispatch owner", turnJobId(payload.turnId, generation), { ...payload, ownerId: "foreign-owner" }],
  ])("rejects %s before claiming", async (_label, jobId, request) => {
    const fake = makeHarness()
    await expect(run(fake, request, jobId)).resolves.toBeNull()
    expect(fake.state.turn.status).toBe("queued")
    expect(fake.state.rootRebound).toBe(false)
  })

  it("rejects stale queued revision, pause, and Stop before granting a lease", async () => {
    const stale = makeHarness()
    stale.state.turn.revision = link.queuedRevision + 1
    await expect(run(stale)).resolves.toBeNull()
    expect(stale.state.turn.status).toBe("queued")

    const paused = makeHarness({ pause: true })
    await expect(run(paused)).resolves.toBeNull()
    expect(paused.state.turn.status).toBe("queued")

    const stopped = makeHarness({ stop: true })
    await expect(run(stopped)).resolves.toBeNull()
    expect(stopped.state.turn.status).toBe("queued")
  })

  it("does not grant a claim after commit acknowledgement loss or duplicate delivery", async () => {
    const uncertain = makeHarness({ loseCommitAck: true })
    await expect(run(uncertain)).rejects.toThrow("commit_ack_unavailable")
    expect(capturedLease).not.toBeNull()
    expect(inspectActiveReviewedFillTerminalTransactionProof(capturedCapability, uncertain.client, capturedChronologyLock!)).toBeUndefined()
    expect(uncertain.state.turn.status).toBe("completed")
    await expect(run(uncertain)).resolves.toBeNull()

    const duplicate = makeHarness()
    await expect(run(duplicate)).resolves.toEqual(completionResult)
    await expect(run(duplicate)).resolves.toBeNull()
  })

  it("requires one owned tenant and rolls back when the exact root or ACK cannot commit", async () => {
    const foreign = makeHarness({ ownerRows: [{ sessionId: "session-1", turnId: "turn-1", userId: "user-1", rootTaskId: "other-root" }] })
    await expect(run(foreign)).resolves.toBeNull()
    expect(foreign.state.turn.status).toBe("queued")
    expect(deps.approvalStore).not.toHaveBeenCalled()

    const mismatchedOwner = makeHarness({ ownerRows: [{ sessionId: "session-1", turnId: "turn-1", userId: "user-2", rootTaskId: "root-1" }] })
    await expect(run(mismatchedOwner)).resolves.toBeNull()
    expect(deps.approvalStore).not.toHaveBeenCalled()

    const root = makeHarness({ rootUpdateFails: true })
    await expect(run(root)).resolves.toBeNull()
    expect(root.state.turn.status).toBe("queued")

    const ack = makeHarness({ ackFails: true })
    await expect(run(ack)).resolves.toBeNull()
    expect(ack.state.turn.status).toBe("queued")
    expect(ack.state.rootRebound).toBe(false)
    expect(ack.state.terminalCompleted).toBe(false)
  })

  it("rolls back claim and Root rebind if canonical completion fails before ACK", async () => {
    const fake = makeHarness()
    await expect(run(fake, payload, turnJobId(payload.turnId, generation), async (client, lock, capability) => {
      expect(inspectActiveReviewedFillTerminalTransactionProof(capability, client, lock)).toBeDefined()
      fake.state.terminalCompleted = true
      throw new Error("terminal_writer_failed")
    })).rejects.toThrow("terminal_writer_failed")
    expect(fake.state.turn).toMatchObject({ status: "queued", revision: 20, leaseVersion: 6 })
    expect(fake.state.rootRebound).toBe(false)
    expect(fake.state.terminalCompleted).toBe(false)
    expect(fake.state.dispatch.attemptCount).toBe(generation)
    expect(fake.query.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp()'))).toBe(false)
    expect(inspectActiveReviewedFillTerminalTransactionProof(capturedCapability, fake.client, capturedChronologyLock!)).toBeUndefined()
  })
})
