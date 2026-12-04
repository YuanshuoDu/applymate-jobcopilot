import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { REVIEWED_FILL_ACCOUNTING_SCHEMA, REVIEWED_FILL_ACCOUNTING_TOPIC, reviewedFillAccountingSignatureLocator, reviewedFillAccountingTerminalEventDigest, reviewedFillAccountingRecoveryChainDigest,
  signReviewedFillAccountingReceipt, verifyReviewedFillAccountingSignature } from './reviewed-fill-accounting-signature.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const wrongKey = generateKeyPairSync('ed25519')
const payload = { schemaVersion: REVIEWED_FILL_ACCOUNTING_SCHEMA, userId: 'owner', sessionId: 'session', turnId: 'turn',
  rootTaskId: 'root', sourceTurnId: 'source', applicationTaskId: 'application', jobId: 'job', workerTaskId: 'worker',
  approvalId: 'approval', constraintHash: 'a'.repeat(64), reservationId: 'reservation', artifactHash: 'b'.repeat(64), executionId: 'execution',
  submitOutboxId: 'submit-outbox', startEventId: 'start', settledEventId: 'settled', terminalEventId: 'terminal', settledProofHash: 'd'.repeat(64),
  reclaimOutboxId: 'reclaim', reclaimIdempotencyKey: 'reclaim-key', dispatchId: 'dispatch', dispatchKey: 'dispatch-key', dispatchGeneration: 3,
  claimOwnerId: 'claim-owner', claimLeaseVersion: 4, claimLeaseStartedAt: '2026-12-01T10:01:00.000Z',
  claimLeaseExpiresAt: '2026-12-01T10:02:00.000Z', stepOriginOutboxId: 'origin', stepOriginIdempotencyKey: 'origin-key',
  stepId: 'step', stepOrdinal: 7, stepAttempt: 1, inputThroughSequence: '32', originTurnLeaseVersion: 1,
  originTurnLeaseStartedAt: '2026-12-01T09:00:00.000Z', originTurnLeaseExpiresAt: '2026-12-01T09:01:00.000Z',
  originTurnRevision: 2, originRootAttemptCount: 1, originRootLeaseOwnerId: 'old-owner',
  originRootLeaseExpiresAt: '2026-12-01T09:01:00.000Z', originRecordedAt: '2026-12-01T09:00:30.000Z',
  accountingStatus: 'pending', errorCode: 'active_reviewed_fill_accounting_pending', recordedAt: '2026-12-01T10:01:30.000Z' }
const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${payload.turnId}:${payload.dispatchGeneration}`
const pending = { id: `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash('sha256').update(key).digest('hex')}`,
  topic: REVIEWED_FILL_ACCOUNTING_TOPIC, aggregateId: payload.sessionId, idempotencyKey: key, payload,
  publishedAt: null, attemptCount: 0, lastError: null }
const terminal = { id: 'terminal', taskId: 'application', type: 'submission_terminal_observed', actor: 'worker',
  body: 'Worker observed a final terminal submit delivery', createdAt: new Date('2026-12-01T10:00:00.000Z'), data: {
  applicationTaskId: 'application', userId: 'owner', jobId: 'job', sessionId: 'session', fillTurnId: 'turn',
  workerTaskId: 'worker', approvalId: 'approval', receiptId: 'approval', constraintHash: 'a'.repeat(64),
  terminalState: 'completed', attemptsMade: 1, attempts: 2 } }
const terminalDigest = reviewedFillAccountingTerminalEventDigest(terminal)!
const recoveryDigest = 'c'.repeat(64)
const signFixture = () => signReviewedFillAccountingReceipt(pending, 'reservation', terminalDigest, recoveryDigest, 'key-1', privateKey)!

describe('reviewed Fill accounting signature', () => {
  it('signs the complete closed receipt for verify-only public keys', () => {
    const receipt = signFixture()
    expect(receipt).toMatchObject({ ...reviewedFillAccountingSignatureLocator(pending, 'key-1'),
      payload: { keyId: 'key-1', algorithm: 'Ed25519', submissionAttemptId: 'reservation' } })
    expect(verifyReviewedFillAccountingSignature(pending, receipt, { 'key-1': publicKey }))
      .toEqual({ pending: payload, submissionAttemptId: 'reservation', terminalEventDigest: terminalDigest, recoveryChainDigest: recoveryDigest })
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    expect(verifyReviewedFillAccountingSignature(pending, receipt, { 'key-1': pem })).toBeDefined()
    expect(verifyReviewedFillAccountingSignature(pending, receipt, { 'key-1': privateKey })).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature(pending, receipt, { 'key-1': privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })).toBeUndefined()
  })
  it('binds every pending field, locator, attempt and key', () => {
    const receipt = signFixture()
    for (const field of Object.keys(payload)) {
      const current = payload[field as keyof typeof payload]
      const changed = typeof current === 'number' ? current + 1 : current + 'x'
      expect(verifyReviewedFillAccountingSignature({ ...pending, payload: { ...payload, [field]: changed } }, receipt, { 'key-1': publicKey }), field).toBeUndefined()
    }
    for (const field of ['id', 'topic', 'aggregateId', 'idempotencyKey'] as const) {
      expect(verifyReviewedFillAccountingSignature(pending, { ...receipt, [field]: receipt[field] + 'x' }, { 'key-1': publicKey })).toBeUndefined()
    }
    expect(verifyReviewedFillAccountingSignature(pending, { ...receipt, payload: { ...receipt.payload, submissionAttemptId: 'other' } }, { 'key-1': publicKey })).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature(pending, { ...receipt, payload: { ...receipt.payload, terminalEventDigest: 'f'.repeat(64) } }, { 'key-1': publicKey })).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature(pending, { ...receipt, payload: { ...receipt.payload, recoveryChainDigest: 'f'.repeat(64) } }, { 'key-1': publicKey })).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature(pending, receipt, { 'key-1': wrongKey.publicKey })).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature(pending, receipt, {})).toBeUndefined()
  })
  it('rejects malformed, ambiguous, mutable and noncanonical records', () => {
    const receipt = signFixture()
    expect(signReviewedFillAccountingReceipt(pending, 'other-attempt', terminalDigest, recoveryDigest, 'key-1', privateKey)).toBeUndefined()
    expect(signReviewedFillAccountingReceipt({ ...pending, payload: { ...payload, settledProofHash: 'invalid' } }, 'reservation', terminalDigest, recoveryDigest, 'key-1', privateKey)).toBeUndefined()
    expect(verifyReviewedFillAccountingSignature({ ...pending, payload: { ...payload, settledProofHash: 'invalid' } }, receipt, { 'key-1': publicKey })).toBeUndefined()
    for (const row of [{ ...pending, extra: true }, { ...pending, attemptCount: 1 }, { ...pending, payload: { ...payload, extra: true } },
      { ...pending, payload: { ...payload, inputThroughSequence: '032' } }, { ...pending, payload: { ...payload, stepAttempt: -1 } },
      { ...pending, payload: { ...payload, claimLeaseExpiresAt: payload.claimLeaseStartedAt } },
      { ...pending, payload: { ...payload, recordedAt: payload.claimLeaseExpiresAt } },
      { ...pending, payload: { ...payload, originRecordedAt: payload.originTurnLeaseExpiresAt } },
      { ...pending, payload: { ...payload, originRootAttemptCount: 2 } },
      { ...pending, payload: { ...payload, originRootLeaseExpiresAt: '2026-12-01T09:02:00.000Z' } },
      { ...pending, payload: { ...payload, constraintHash: 'not-a-hash' } }, { ...pending, payload: { ...payload, artifactHash: 'not-a-hash' } },
      { ...pending, payload: { ...payload, recordedAt: '2026-12-01T10:01:30Z' } }]) {
      expect(signReviewedFillAccountingReceipt(row, 'reservation', terminalDigest, recoveryDigest, 'key-1', privateKey)).toBeUndefined()
    }
    for (const invalid of [{ ...receipt, payload: { ...receipt.payload, extra: true } },
      { ...receipt, payload: { ...receipt.payload, signature: receipt.payload.signature + '=' } },
      { ...receipt, payload: { ...receipt.payload, algorithm: 'other' } }, { ...receipt, publishedAt: new Date() }]) {
      expect(verifyReviewedFillAccountingSignature(pending, invalid, { 'key-1': publicKey })).toBeUndefined()
    }
    expect(signReviewedFillAccountingReceipt(pending, '', terminalDigest, recoveryDigest, 'key-1', privateKey)).toBeUndefined()
    expect(signReviewedFillAccountingReceipt(pending, 'reservation', 'bad-digest', recoveryDigest, 'key-1', privateKey)).toBeUndefined()
    expect(signReviewedFillAccountingReceipt(pending, 'reservation', terminalDigest, 'bad-digest', 'key-1', privateKey)).toBeUndefined()
    expect(signReviewedFillAccountingReceipt(pending, 'reservation', terminalDigest, recoveryDigest, '../key', privateKey)).toBeUndefined()
    expect(signReviewedFillAccountingReceipt(pending, 'reservation', terminalDigest, recoveryDigest, 'key-1', publicKey)).toBeUndefined()
  })
  it('hashes the exact Worker terminal event independently of JSONB key order', () => {
    const reordered = { ...terminal, data: Object.fromEntries(Object.entries(terminal.data).reverse()) }
    expect(reviewedFillAccountingTerminalEventDigest(reordered)).toBe(terminalDigest)
    expect(reviewedFillAccountingTerminalEventDigest({ ...terminal, createdAt: terminal.createdAt.toISOString() })).toBe(terminalDigest)
    expect(reviewedFillAccountingTerminalEventDigest({ ...terminal, createdAt: new Date('2026-12-01T10:00:01.000Z') })).not.toBe(terminalDigest)
    expect(terminalDigest).toMatch(/^[a-f0-9]{64}$/)
    for (const [field, value] of Object.entries(terminal.data)) {
      const changed = typeof value === 'number' ? value + 1 : value + 'x'
      expect(reviewedFillAccountingTerminalEventDigest({ ...terminal, data: { ...terminal.data, [field]: changed } })).not.toBe(terminalDigest)
    }
    for (const event of [{ ...terminal, actor: 'user' }, { ...terminal, body: 'different' }, { ...terminal, createdAt: new Date('invalid') },
      { ...terminal, createdAt: '2026-12-01T10:00:00Z' }, { ...terminal, extra: true },
      { ...terminal, data: { ...terminal.data, extra: true } }, { ...terminal, data: { ...terminal.data, attempts: 0 } },
      { ...terminal, data: { ...terminal.data, attemptsMade: -1 } }]) {
      expect(reviewedFillAccountingTerminalEventDigest(event)).toBeUndefined()
    }
  })
  it('hashes the exact inert reclaim and link with closed payloads', () => {
    const time = '2026-12-01T10:00:00.000Z'
    const common = { userId: 'owner', sessionId: 'session', turnId: 'turn', rootTaskId: 'root', turnOwnerId: 'old',
      queuedStatus: 'queued', queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
      queuedLeaseVersion: 2, queuedRevision: 4, priorDispatchId: 'dispatch', priorDispatchKey: 'dispatch-key',
      priorDispatchOwnerId: 'old', priorDispatchAttemptCount: 1, priorDispatchPublishedAt: time }
    const reclaim = { id: 'reclaim', topic: 'agent.reviewed-fill.active-reclaim.v1', aggregateId: 'session', idempotencyKey: 'reclaim-key',
      publishedAt: null, attemptCount: 0, lastError: null, payload: { ...common, schemaVersion: 'agent-harness.v2.active-reviewed-fill-reclaim.v1',
        generationEventId: 'gen', sourceTurnId: 'source', rootAttemptCount: 1, rootLeaseOwnerId: 'old', rootLeaseExpiresAt: time,
        fillerTaskId: 'filler', fillerAttemptCount: 1, fillTurnId: 'turn', applicationTaskId: 'application', jobId: 'job',
        workerTaskId: 'worker', approvalId: 'approval', constraintHash: 'a'.repeat(64), reservationId: 'reservation',
        artifactHash: 'b'.repeat(64), consumedAt: time, executionId: 'execution', startEventId: 'start', turnLeaseVersion: 1,
        turnLeaseStartedAt: time, generationLeaseExpiresAt: time, turnRevision: 3, effectiveLeaseExpiresAt: time,
        effectiveRootLeaseExpiresAt: time, reclaimedAt: time } }
    const link = { id: 'link', topic: 'agent.reviewed-fill.active-dispatch-link.v1', aggregateId: 'session', idempotencyKey: 'link-key',
      publishedAt: null, attemptCount: 0, lastError: null, payload: { ...common, schemaVersion: 'agent-harness.v2.active-reviewed-fill-dispatch-link.v1',
        state: 'armed', reclaimOutboxId: 'reclaim', reclaimIdempotencyKey: 'reclaim-key', dispatchId: 'dispatch',
        dispatchKey: 'dispatch-key', dispatchOwnerId: 'recovery-owner', dispatchGeneration: 2 } }
    const digest = reviewedFillAccountingRecoveryChainDigest(reclaim, link)
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(reviewedFillAccountingRecoveryChainDigest({ ...reclaim, payload: Object.fromEntries(Object.entries(reclaim.payload).reverse()) }, link)).toBe(digest)
    expect(reviewedFillAccountingRecoveryChainDigest({ ...reclaim, payload: { ...reclaim.payload, executionId: 'changed' } }, link)).not.toBe(digest)
    expect(reviewedFillAccountingRecoveryChainDigest({ ...reclaim, payload: { ...reclaim.payload, extra: true } }, link)).toBeUndefined()
    expect(reviewedFillAccountingRecoveryChainDigest(reclaim, { ...link, attemptCount: 1 })).toBeUndefined()
    expect(reviewedFillAccountingRecoveryChainDigest(reclaim, { ...link, payload: { ...link.payload, reclaimOutboxId: 'foreign' } })).toBeUndefined()
  })
})
