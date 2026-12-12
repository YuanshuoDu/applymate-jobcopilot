import { createHash, generateKeyPairSync } from "node:crypto"
import { canonicalJson } from "@jobcopilot/shared"
import { reviewedFillAccountingTerminalEventDigest, verifyReviewedFillAccountingSignature } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { signActiveReviewedFillAccountingWithClient } from "./active-reviewed-fill-accounting-signature.js"

const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const at = (value: string) => `2026-12-01T${value}.000Z`
const inert = <T>(id: string, topic: string, key: string, payload: T) => ({
  id, topic, aggregateId: "session", idempotencyKey: key, payload, publishedAt: null, attemptCount: 0, lastError: null,
})
const keys = generateKeyPairSync("ed25519")

function fixture() {
  const oldStart = at("09:00:00"), oldEnd = at("09:01:00"), reclaimed = at("10:00:00"), claimStart = at("10:01:00"), claimEnd = at("10:03:00")
  const reclaimKey = "active-reviewed-fill-reclaim:v1:turn:1:execution"
  const reclaimId = `agent-active-reviewed-fill-reclaim-${hash(reclaimKey)}`
  const ownerId = `active-reviewed-fill-recovery:${reclaimId}`, linkKey = `active-reviewed-fill-dispatch-link:v1:${reclaimId}`
  const originKey = `active-reviewed-fill-step-origin:v1:${hash("turn\0step")}`
  const pendingKey = "active-reviewed-fill-interrupted-accounting-pending:v1:turn:2"
  const proof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: "owner", sessionId: "session", fillTurnId: "turn", rootTaskId: "root", applicationTaskId: "application", jobId: "job",
    turnOwnerId: ownerId, turnLeaseVersion: 3, turnLeaseStartedAt: claimStart, turnLeaseExpiresAt: claimEnd, rootAttemptCount: 1,
    fillerTaskId: "filler", fillerAttemptCount: 1, sourceTurnId: "source", sourceGraphRevision: 1, sourceRootTaskId: "source-root",
    writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call", reviewHash: "a".repeat(64),
    reviewedArtifactId: "artifact", reviewedArtifactVersion: 1, reviewedContentHash: "b".repeat(64), sourceDigest: "c".repeat(64),
    artifactHash: "d".repeat(64), approvalId: "approval", approvalRevision: 1, approvalScopeHash: "e".repeat(64),
    approvalConsumedAt: oldStart, materialHash: "f".repeat(64), answersHash: "1".repeat(64), workerTaskId: "worker",
    outboxId: "submit-outbox", submissionAttemptId: "reservation", outboxPublishedAt: oldStart, queuedEventId: "queued",
    executionId: "execution", startedEventId: "evt_execution", settledEventId: "settled", terminalEventId: "terminal",
    terminalState: "completed", attemptsMade: 1, attempts: 2, submittedResponsePresent: true }
  const body = { schemaVersion: "agent-harness.v2.active-reviewed-fill-interrupted-accounting-pending.v1", userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", sourceTurnId: "source", applicationTaskId: "application", jobId: "job", workerTaskId: "worker", approvalId: "approval", constraintHash: proof.approvalScopeHash, reservationId: "reservation", artifactHash: proof.artifactHash, executionId: "execution", submitOutboxId: "submit-outbox", startEventId: "evt_execution", settledEventId: "settled", terminalEventId: "terminal", settledProofHash: hash(canonicalJson(proof)), reclaimOutboxId: reclaimId, reclaimIdempotencyKey: reclaimKey, dispatchId: "dispatch", dispatchKey: "turn-dispatch:turn", dispatchGeneration: 2, claimOwnerId: ownerId, claimLeaseVersion: 3, claimLeaseStartedAt: claimStart, claimLeaseExpiresAt: claimEnd, stepOriginOutboxId: `agent-reviewed-fill-step-origin-${hash(originKey)}`, stepOriginIdempotencyKey: originKey, stepId: "step", stepOrdinal: 1, stepAttempt: 1, inputThroughSequence: "12", originTurnLeaseVersion: 1, originTurnLeaseStartedAt: oldStart, originTurnLeaseExpiresAt: oldEnd, originTurnRevision: 2, originRootAttemptCount: 1, originRootLeaseOwnerId: "old-owner", originRootLeaseExpiresAt: oldEnd, originRecordedAt: at("09:00:30"), accountingStatus: "pending", errorCode: "active_reviewed_fill_accounting_pending", recordedAt: at("10:02:00") }
  const pending = inert(`agent-active-reviewed-fill-interrupted-accounting-pending-${hash(pendingKey)}`, "agent.reviewed-fill.interrupted-accounting-pending.v1", pendingKey, body)
  const origin = inert(body.stepOriginOutboxId, "agent.reviewed-fill.active-step-origin.v1", originKey, { schemaVersion: "agent-harness.v2.active-reviewed-fill-step-origin.v1", userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", turnOwnerId: "old-owner", turnLeaseVersion: 1, turnLeaseStartedAt: oldStart, turnLeaseExpiresAt: oldEnd, turnRevision: 2, rootAttemptCount: 1, rootLeaseOwnerId: "old-owner", rootLeaseExpiresAt: oldEnd, stepId: "step", stepOrdinal: 1, stepAttempt: 1, inputThroughSequence: "12", recordedAt: body.originRecordedAt })
  const common = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", turnOwnerId: "old-owner", queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null, queuedLeaseVersion: 2, queuedRevision: 3, priorDispatchId: "dispatch", priorDispatchKey: "turn-dispatch:turn", priorDispatchOwnerId: "old-owner", priorDispatchAttemptCount: 1, priorDispatchPublishedAt: oldStart }
  const reclaim = inert(reclaimId, "agent.reviewed-fill.active-reclaim.v1", reclaimKey, { ...common, schemaVersion: "agent-harness.v2.active-reviewed-fill-reclaim.v1", generationEventId: "evt_reviewed_submit_generation_execution", sourceTurnId: "source", rootAttemptCount: 1, rootLeaseOwnerId: "old-owner", rootLeaseExpiresAt: oldEnd, fillerTaskId: "filler", fillerAttemptCount: 1, fillTurnId: "turn", applicationTaskId: "application", jobId: "job", workerTaskId: "worker", approvalId: "approval", constraintHash: proof.approvalScopeHash, reservationId: "reservation", artifactHash: proof.artifactHash, consumedAt: oldStart, executionId: "execution", startEventId: "evt_execution", turnLeaseVersion: 1, turnLeaseStartedAt: oldStart, generationLeaseExpiresAt: oldEnd, turnRevision: 2, effectiveLeaseExpiresAt: oldEnd, effectiveRootLeaseExpiresAt: oldEnd, reclaimedAt: reclaimed })
  const link = inert(`agent-${linkKey}`, "agent.reviewed-fill.active-dispatch-link.v1", linkKey, { ...common, schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed", reclaimOutboxId: reclaimId, reclaimIdempotencyKey: reclaimKey, dispatchId: "dispatch", dispatchKey: "turn-dispatch:turn", dispatchOwnerId: ownerId, dispatchGeneration: 2 })
  const terminal = { id: "terminal", taskId: "application", type: "submission_terminal_observed", actor: "worker", body: "Worker observed a final terminal submit delivery", createdAt: new Date(oldEnd), data: { applicationTaskId: "application", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "turn", workerTaskId: "worker", approvalId: "approval", receiptId: "approval", constraintHash: proof.approvalScopeHash, terminalState: "completed", attemptsMade: 1, attempts: 2 } }
  const lease = { userId: "owner", sessionId: "session", turnId: "turn", ownerId, leaseVersion: 3, leaseStartedAt: new Date(claimStart), leaseExpiresAt: new Date(claimEnd) }
  const state = { pending: [pending], terminal: [terminal], sources: [reclaim, link, origin], signatures: [] as unknown[] }
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes('FROM "application_task_events"')) return { rows: state.terminal }
    if (sql.includes('id"=ANY')) return { rows: state.sources }
    if (sql.includes('starts_with')) return { rows: state.signatures }
    if (sql.includes('INSERT INTO "agent_outbox"')) { state.signatures.push({ id: values[0], topic: values[1], aggregateId: values[2], idempotencyKey: values[3], payload: JSON.parse(String(values[4])), publishedAt: null, attemptCount: 0, lastError: null }); return { rows: [] } }
    if (sql.includes('FROM "agent_outbox"')) return { rows: state.pending }
    throw new Error("unexpected query")
  })
  const client = { query } as unknown as Pick<PoolClient, "query">
  const input = { pending, proof, lease, firstTerminalEventDigest: reviewedFillAccountingTerminalEventDigest(terminal)!,
    signer: { keyId: "key-1", privateKey: keys.privateKey } }
  return { input, state, query, client }
}

describe("active reviewed Fill accounting signature", () => {
  it("signs exact independently read facts once and returns the same row on replay", async () => {
    const f = fixture(), signed = await signActiveReviewedFillAccountingWithClient(f.client, f.input)
    expect(signed).not.toBeNull()
    expect(verifyReviewedFillAccountingSignature(f.input.pending, signed, { "key-1": keys.publicKey })).toMatchObject({ submissionAttemptId: "reservation" })
    expect(await signActiveReviewedFillAccountingWithClient(f.client, f.input)).toEqual(signed)
    expect(f.state.signatures).toHaveLength(1)
    expect(f.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO'))).toHaveLength(1)
  })
  it("refuses absent or invalid signer and a wrong lease or proof before database access", async () => {
    const f = fixture()
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, signer: undefined })).toBeNull()
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, signer: { ...f.input.signer, privateKey: keys.publicKey } })).toBeNull()
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, lease: { ...f.input.lease, ownerId: "foreign" } })).toBeNull()
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, proof: { ...f.input.proof, submissionAttemptId: "other" } })).toBeNull()
    const wrongAttempt = { ...f.input.proof, submissionAttemptId: "other" }
    const mismatched = { ...f.input.pending, payload: { ...f.input.pending.payload, settledProofHash: hash(canonicalJson(wrongAttempt)) } }
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, pending: mismatched, proof: wrongAttempt })).toBeNull()
  })
  it("rejects mismatched terminal, reclaim, origin and ambiguous persisted rows", async () => {
    const event = fixture(); event.state.terminal[0]!.data.jobId = "foreign"
    expect(await signActiveReviewedFillAccountingWithClient(event.client, event.input)).toBeNull()
    const reclaim = fixture(); Object.assign(reclaim.state.sources[0]!.payload, { approvalId: "foreign" })
    expect(await signActiveReviewedFillAccountingWithClient(reclaim.client, reclaim.input)).toBeNull()
    const invalidGeneration = fixture(); Object.assign(invalidGeneration.state.sources[0]!.payload, { generationLeaseExpiresAt: at("09:00:00") })
    expect(await signActiveReviewedFillAccountingWithClient(invalidGeneration.client, invalidGeneration.input)).toBeNull()
    const origin = fixture(); Object.assign(origin.state.sources[2]!.payload, { stepId: "foreign" })
    expect(await signActiveReviewedFillAccountingWithClient(origin.client, origin.input)).toBeNull()
    const duplicate = fixture(); duplicate.state.terminal.push(duplicate.state.terminal[0]!)
    expect(await signActiveReviewedFillAccountingWithClient(duplicate.client, duplicate.input)).toBeNull()
    const pending = fixture(); pending.state.pending.push(pending.state.pending[0]!)
    expect(await signActiveReviewedFillAccountingWithClient(pending.client, pending.input)).toBeNull()
  })
  it("rejects a changed terminal observation even when its scope and attempt still match", async () => {
    const f = fixture()
    f.state.terminal[0]!.createdAt = new Date(at("09:00:59"))
    expect(await signActiveReviewedFillAccountingWithClient(f.client, f.input)).toBeNull()
    expect(f.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO'))).toBe(false)
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, firstTerminalEventDigest: "invalid" })).toBeNull()
  })
  it("does not add a second key or accept a modified stored signature", async () => {
    const f = fixture(), signed = await signActiveReviewedFillAccountingWithClient(f.client, f.input)
    expect(signed).not.toBeNull()
    expect(await signActiveReviewedFillAccountingWithClient(f.client, { ...f.input, signer: { keyId: "key-2", privateKey: keys.privateKey } })).toBeNull()
    f.state.signatures[0] = { ...signed!, lastError: "other" }
    expect(await signActiveReviewedFillAccountingWithClient(f.client, f.input)).toBeNull()
    expect(f.state.signatures).toHaveLength(1)
    f.state.signatures.push(signed)
    expect(await signActiveReviewedFillAccountingWithClient(f.client, f.input)).toBeNull()
  })
  it("throws for caller rollback if the post-insert read becomes ambiguous", async () => {
    const f = fixture(), original = f.query.getMockImplementation()!
    f.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const result = await original(sql, values)
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        f.state.signatures.push({ id: "conflicting" })
        return { rows: [{ id: values[0] }] }
      }
      return result
    })
    await expect(signActiveReviewedFillAccountingWithClient(f.client, f.input)).rejects.toThrow("reviewed_fill_accounting_signature_conflict")
  })
})
