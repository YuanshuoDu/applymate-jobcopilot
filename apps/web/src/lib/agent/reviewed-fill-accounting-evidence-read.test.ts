import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { REVIEWED_FILL_ACCOUNTING_SCHEMA, REVIEWED_FILL_ACCOUNTING_TOPIC, reviewedFillAccountingRecoveryChainDigest, reviewedFillAccountingTerminalEventDigest, signReviewedFillAccountingReceipt, type ReviewedFillAccountingPublicKeys } from '@jobcopilot/shared/reviewed-fill-accounting-signature'
import { readReviewedFillAccountingEvidence, readReviewedFillAccountingVerificationKeys } from './reviewed-fill-accounting-evidence-read'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const reclaimKey = 'active-reviewed-fill-reclaim:v1:turn:2:execution'
const reclaimId = `agent-active-reviewed-fill-reclaim-${createHash('sha256').update(reclaimKey).digest('hex')}`
const linkKey = `active-reviewed-fill-dispatch-link:v1:${reclaimId}`
const originKey = `active-reviewed-fill-step-origin:v1:${createHash('sha256').update('turn\0step').digest('hex')}`
const originId = `agent-reviewed-fill-step-origin-${createHash('sha256').update(originKey).digest('hex')}`
const p = { schemaVersion: REVIEWED_FILL_ACCOUNTING_SCHEMA, userId: 'owner', sessionId: 'session', turnId: 'turn', rootTaskId: 'root',
  sourceTurnId: 'source', applicationTaskId: 'application', jobId: 'job', workerTaskId: 'worker', approvalId: 'approval', constraintHash: 'a'.repeat(64),
  reservationId: 'reservation', artifactHash: 'b'.repeat(64), executionId: 'execution', submitOutboxId: 'submit-outbox', startEventId: 'evt_execution',
  settledEventId: 'settled', terminalEventId: 'terminal', settledProofHash: 'c'.repeat(64), reclaimOutboxId: reclaimId, reclaimIdempotencyKey: reclaimKey,
  dispatchId: 'dispatch', dispatchKey: 'turn-dispatch:turn', dispatchGeneration: 3, claimOwnerId: `active-reviewed-fill-recovery:${reclaimId}`, claimLeaseVersion: 4,
  claimLeaseStartedAt: '2026-12-01T10:01:00.000Z', claimLeaseExpiresAt: '2026-12-01T10:02:00.000Z', stepOriginOutboxId: originId,
  stepOriginIdempotencyKey: originKey, stepId: 'step', stepOrdinal: 7, stepAttempt: 1, inputThroughSequence: '32', originTurnLeaseVersion: 2,
  originTurnLeaseStartedAt: '2026-12-01T09:00:00.000Z', originTurnLeaseExpiresAt: '2026-12-01T09:01:00.000Z', originTurnRevision: 2,
  originRootAttemptCount: 1, originRootLeaseOwnerId: 'old', originRootLeaseExpiresAt: '2026-12-01T09:01:00.000Z',
  originRecordedAt: '2026-12-01T09:00:30.000Z', accountingStatus: 'pending', errorCode: 'active_reviewed_fill_accounting_pending',
  recordedAt: '2026-12-01T10:01:30.000Z' }
const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${p.turnId}:${p.dispatchGeneration}`
const pending = { id: `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash('sha256').update(key).digest('hex')}`,
  topic: REVIEWED_FILL_ACCOUNTING_TOPIC, aggregateId: p.sessionId, idempotencyKey: key, payload: p, publishedAt: null, attemptCount: 0, lastError: null }
const task = { id: p.applicationTaskId, userId: p.userId, jobId: p.jobId, sessionId: p.sessionId, fillTurnId: p.turnId,
  fillTurnSessionId: p.sessionId, fillTurnUserId: p.userId, workerTaskId: p.workerTaskId, status: 'submitted', checkpoint: 'submission_verified', updatedAt: new Date() }
const evidence = new Map([[task.id, { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified' } as const]])
const terminal = { id: 'terminal', taskId: 'application', type: 'submission_terminal_observed', actor: 'worker',
  body: 'Worker observed a final terminal submit delivery', createdAt: new Date('2026-12-01T10:01:00.000Z'), data: { userId: p.userId, sessionId: p.sessionId,
  fillTurnId: p.turnId, applicationTaskId: p.applicationTaskId, jobId: p.jobId, workerTaskId: p.workerTaskId, approvalId: p.approvalId,
  constraintHash: p.constraintHash, receiptId: p.approvalId, attempts: 5, attemptsMade: 1, terminalState: 'completed' } }
const data = { userId: p.userId, sessionId: p.sessionId, fillTurnId: p.turnId, applicationTaskId: p.applicationTaskId, jobId: p.jobId,
  workerTaskId: p.workerTaskId, approvalId: p.approvalId, constraintHash: p.constraintHash, executionId: p.executionId, attemptId: p.reservationId, artifactHash: p.artifactHash }
const exactRecords = [{ id: 'evidence', taskId: 'application', type: 'submission_evidence_recorded', actor: 'worker', data },
  { id: 'evt_execution', taskId: 'application', type: 'submission_execution_started', actor: 'worker', data },
  { id: 'settled', taskId: 'application', type: 'submission_execution_settled', actor: 'worker', data }, terminal]
function fixture() {
  const origin = {
    id: originId, topic: 'agent.reviewed-fill.active-step-origin.v1', aggregateId: 'session', idempotencyKey: originKey,
    payload: { schemaVersion: 'agent-harness.v2.active-reviewed-fill-step-origin.v1', turnOwnerId: 'old', userId: p.userId, sessionId: p.sessionId, turnId: p.turnId, rootTaskId: p.rootTaskId, stepId: p.stepId,
      stepOrdinal: p.stepOrdinal, stepAttempt: p.stepAttempt, inputThroughSequence: p.inputThroughSequence, turnLeaseVersion: p.originTurnLeaseVersion,
      turnLeaseStartedAt: p.originTurnLeaseStartedAt, turnLeaseExpiresAt: p.originTurnLeaseExpiresAt, turnRevision: p.originTurnRevision,
      rootAttemptCount: p.originRootAttemptCount, rootLeaseOwnerId: p.originRootLeaseOwnerId, rootLeaseExpiresAt: p.originRootLeaseExpiresAt,
      recordedAt: p.originRecordedAt }, publishedAt: null, attemptCount: 0, lastError: null }
  const dispatch = { id: p.dispatchId, topic: 'agent.turn.dispatch', aggregateId: p.sessionId, idempotencyKey: p.dispatchKey,
      payload: { sessionId: p.sessionId, turnId: p.turnId, ownerId: p.claimOwnerId }, publishedAt: new Date(), attemptCount: 4, lastError: null }
  const reclaim = { id: p.reclaimOutboxId, topic: 'agent.reviewed-fill.active-reclaim.v1', aggregateId: p.sessionId, idempotencyKey: p.reclaimIdempotencyKey,
      payload: { schemaVersion: 'agent-harness.v2.active-reviewed-fill-reclaim.v1', generationEventId: `evt_reviewed_submit_generation_${p.executionId}`, sourceTurnId: p.sourceTurnId,
        rootTaskId: p.rootTaskId, rootAttemptCount: 1, rootLeaseOwnerId: p.originRootLeaseOwnerId, rootLeaseExpiresAt: p.originRootLeaseExpiresAt,
        fillerTaskId: 'filler', fillerAttemptCount: 1, userId: p.userId, sessionId: p.sessionId, turnId: p.turnId, fillTurnId: p.turnId,
        applicationTaskId: p.applicationTaskId, jobId: p.jobId, workerTaskId: p.workerTaskId, approvalId: p.approvalId, constraintHash: p.constraintHash,
        reservationId: p.reservationId, artifactHash: p.artifactHash, consumedAt: p.originRecordedAt, executionId: p.executionId, startEventId: p.startEventId,
        turnOwnerId: p.originRootLeaseOwnerId, turnLeaseVersion: p.originTurnLeaseVersion, turnLeaseStartedAt: p.originTurnLeaseStartedAt,
        generationLeaseExpiresAt: p.originTurnLeaseExpiresAt, turnRevision: p.originTurnRevision, effectiveLeaseExpiresAt: p.originTurnLeaseExpiresAt,
        effectiveRootLeaseExpiresAt: p.originRootLeaseExpiresAt, priorDispatchId: p.dispatchId, priorDispatchKey: p.dispatchKey,
        priorDispatchOwnerId: p.originRootLeaseOwnerId, priorDispatchAttemptCount: 2, priorDispatchPublishedAt: p.originRecordedAt,
        queuedStatus: 'queued', queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null, queuedLeaseVersion: 3,
        queuedRevision: 3, reclaimedAt: p.claimLeaseStartedAt }, publishedAt: null, attemptCount: 0, lastError: null }
  const link = { id: `agent-${linkKey}`, topic: 'agent.reviewed-fill.active-dispatch-link.v1',
    aggregateId: p.sessionId, idempotencyKey: linkKey, publishedAt: null, attemptCount: 0, lastError: null,
    payload: { schemaVersion: 'agent-harness.v2.active-reviewed-fill-dispatch-link.v1', state: 'armed', reclaimOutboxId: p.reclaimOutboxId, reclaimIdempotencyKey: p.reclaimIdempotencyKey, userId: p.userId,
      sessionId: p.sessionId, turnId: p.turnId, rootTaskId: p.rootTaskId, dispatchId: p.dispatchId, dispatchKey: p.dispatchKey,
      dispatchOwnerId: p.claimOwnerId, dispatchGeneration: p.dispatchGeneration, queuedLeaseVersion: 3,
      turnOwnerId: p.originRootLeaseOwnerId, queuedStatus: 'queued', queuedLeaseOwnerId: null, queuedLeaseStartedAt: null,
      queuedLeaseExpiresAt: null, queuedRevision: 3, priorDispatchId: p.dispatchId, priorDispatchKey: p.dispatchKey,
      priorDispatchOwnerId: p.originRootLeaseOwnerId, priorDispatchAttemptCount: 2, priorDispatchPublishedAt: p.originRecordedAt } }
  const signed = signReviewedFillAccountingReceipt(pending, p.reservationId, reviewedFillAccountingTerminalEventDigest(terminal)!,
    reviewedFillAccountingRecoveryChainDigest(reclaim, link)!, 'key', privateKey)!
  const outbox = vi.fn().mockResolvedValueOnce([pending]).mockResolvedValueOnce([signed]).mockResolvedValueOnce([origin])
    .mockResolvedValueOnce([dispatch, reclaim]).mockResolvedValueOnce([link])
  const turn = vi.fn().mockResolvedValue([{ id: p.turnId, rootTaskId: p.rootTaskId, source: 'user', executionMode: 'canonical_task_graph', status: 'interrupted', error: p.errorCode, leaseVersion: p.claimLeaseVersion, leaseOwnerId: null, leaseExpiresAt: null, completedAt: new Date(p.recordedAt), terminalEventSequence: BigInt(4) }])
  const root = vi.fn().mockResolvedValue([{ id: p.rootTaskId, rootTaskId: p.rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'interrupted', failureReason: p.errorCode, attemptCount: p.originRootAttemptCount, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, completedAt: new Date(p.recordedAt) }])
  const step = vi.fn().mockResolvedValue([{ id: p.stepId, status: 'interrupted', errorCode: p.errorCode, ordinal: p.stepOrdinal, attempt: p.stepAttempt, inputThroughSequence: BigInt(32), completedAt: new Date(p.recordedAt) }])
  const event = vi.fn().mockResolvedValue([{ type: 'turn.interrupted', actor: 'orchestrator', itemId: null, taskId: p.rootTaskId,
    correlationId: p.turnId, idempotencyKey: `turn:${p.turnId}:event:turn-interrupted`, sequence: BigInt(4), payload: { turnId: p.turnId, taskId: p.rootTaskId, errorCode: p.errorCode } }])
  const records = vi.fn().mockResolvedValue(exactRecords)
  const client = { agentSession: { findMany: vi.fn().mockResolvedValue([{ id: 'session', userId: 'owner' }]) }, agentOutbox: { findMany: outbox }, agentTurn: { findMany: turn }, subAgentTask: { findMany: root },
    agentStep: { findMany: step }, agentEvent: { findMany: event }, applicationTaskEvent: { findMany: records } }
  const run = (keys: ReviewedFillAccountingPublicKeys = { key: publicKey }) => readReviewedFillAccountingEvidence(client as never, 'owner', 'session', [task], evidence, keys)
  return { run, outbox, turn, root, step, event, records }
}
describe('owned reviewed Fill accounting evidence', () => {
  it('accepts a signed exact pending receipt and matching durable facts', async () => { expect(await fixture().run()).toEqual(new Set(['application'])) })
  it('does not query without a trusted key', async () => { const f = fixture(); expect(await f.run({})).toEqual(new Set()); expect(f.outbox).not.toHaveBeenCalled() })
  it('fails closed for missing evidence or a foreign tenant', async () => {
    const f = fixture()
    const noEvidence = await readReviewedFillAccountingEvidence({} as never, 'owner', 'session', [task], new Map(), { key: publicKey })
    expect(noEvidence).toEqual(new Set())
    const foreign = await readReviewedFillAccountingEvidence({ agentOutbox: { findMany: f.outbox } } as never, 'other', 'session', [task], evidence, { key: publicKey })
    expect(foreign).toEqual(new Set()); expect(f.outbox).not.toHaveBeenCalled()
  })
  it('does not accept an invalid signature or ambiguous source rows', async () => {
    const wrongKey = fixture(); expect(await wrongKey.run({ key: generateKeyPairSync('ed25519').publicKey })).toEqual(new Set())
    const duplicate = fixture(); duplicate.outbox.mockReset().mockResolvedValueOnce([pending, pending]).mockResolvedValueOnce([]); expect(await duplicate.run()).toEqual(new Set())
  })
  it('requires the signed attempt and unique current terminal event', async () => {
    const wrongAttempt = fixture(); wrongAttempt.records.mockResolvedValueOnce([{ ...exactRecords[0], data: { ...data, attemptId: 'other' } }, ...exactRecords.slice(1)])
    expect(await wrongAttempt.run()).toEqual(new Set())
    const wrongTurn = fixture(); wrongTurn.turn.mockResolvedValueOnce([{ rootTaskId: 'root', status: 'interrupted', error: p.errorCode, leaseVersion: 5, terminalEventSequence: BigInt(4) }])
    expect(await wrongTurn.run()).toEqual(new Set())
    const wrongStep = fixture(); wrongStep.step.mockResolvedValueOnce([{ id: 'step', status: 'interrupted', errorCode: p.errorCode, ordinal: 7, attempt: 2, inputThroughSequence: BigInt(32) }])
    expect(await wrongStep.run()).toEqual(new Set())
    const duplicate = fixture(); duplicate.event.mockResolvedValueOnce([{}, {}]); expect(await duplicate.run()).toEqual(new Set())
  })
  it('rejects a changed terminal outcome even when the row identity remains the same', async () => {
    const f = fixture(); f.records.mockResolvedValueOnce([...exactRecords.slice(0, 3), { ...terminal, data: { ...terminal.data, attemptsMade: 2 } }])
    expect(await f.run()).toEqual(new Set())
    const extra = fixture(); extra.records.mockResolvedValueOnce([...exactRecords.slice(0, 3), { ...terminal, data: { ...terminal.data, extra: true } }])
    expect(await extra.run()).toEqual(new Set())
  })
  it('rejects a changed dispatch generation, stale reclaim or malformed origin', async () => {
    const baseline = fixture(); expect(await baseline.run()).toEqual(new Set(['application']))
    const source = await Promise.all(baseline.outbox.mock.results.map(result => result.value))
    for (const [index, changed] of [[3, [{ ...source[3][0], attemptCount: p.dispatchGeneration + 2 }, source[3][1]]],
      [3, [source[3][0], { ...source[3][1], payload: { ...source[3][1].payload, queuedLeaseVersion: '3' } }]],
      [3, [source[3][0], { ...source[3][1], payload: { ...source[3][1].payload, reclaimedAt: 'not-a-date' } }]],
      [3, [source[3][0], { ...source[3][1], payload: { ...source[3][1].payload, fillerAttemptCount: '1' } }]],
      [3, [source[3][0], { ...source[3][1], payload: { ...source[3][1].payload, fillerTaskId: 'other-valid-id' } }]],
      [3, [source[3][0], { ...source[3][1], payload: { ...source[3][1].payload, extra: true } }]],
      [4, [{ ...source[4][0], payload: { ...source[4][0].payload, priorDispatchId: 'other' } }]],
      [2, [{ ...source[2][0], payload: { ...source[2][0].payload, extra: true } }]]] as const) {
      const f = fixture(); f.outbox.mockReset()
      source.forEach((value, i) => f.outbox.mockResolvedValueOnce(i === index ? changed : value))
      expect(await f.run()).toEqual(new Set())
    }
  })
  it('propagates database failures for the owning transaction to roll back', async () => {
    const f = fixture(); f.outbox.mockReset().mockRejectedValueOnce(new Error('db failure'))
    await expect(f.run()).rejects.toThrow('db failure')
  })
  it('rejects private or malformed verification key configuration', () => {
    expect(readReviewedFillAccountingVerificationKeys({})).toEqual({})
    expect(readReviewedFillAccountingVerificationKeys({ REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID: 'key', REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })).toEqual({})
    expect(Object.keys(readReviewedFillAccountingVerificationKeys({ REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID: 'key', REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString() }))).toEqual(['key'])
  })
})
