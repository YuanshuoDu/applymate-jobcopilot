/** Server-only: a Worker signs with a dedicated private key; readers use only public keys. */
import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto'

export const REVIEWED_FILL_ACCOUNTING_TOPIC = 'agent.reviewed-fill.interrupted-accounting-pending.v1' as const
export const REVIEWED_FILL_ACCOUNTING_SCHEMA = 'agent-harness.v2.active-reviewed-fill-interrupted-accounting-pending.v1' as const
export const REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC = 'agent.reviewed-fill.interrupted-accounting-signature.v1' as const
export const REVIEWED_FILL_ACCOUNTING_SIGNATURE_SCHEMA = 'agent-harness.v2.active-reviewed-fill-interrupted-accounting-signature.v1' as const
const DOMAIN = 'applymate.reviewed-fill.interrupted-accounting-signature.v1'
const FIELDS = ['schemaVersion', 'userId', 'sessionId', 'turnId', 'rootTaskId', 'sourceTurnId', 'applicationTaskId',
  'jobId', 'workerTaskId', 'approvalId', 'constraintHash', 'reservationId', 'artifactHash', 'executionId', 'submitOutboxId',
  'startEventId', 'settledEventId', 'terminalEventId', 'settledProofHash', 'reclaimOutboxId', 'reclaimIdempotencyKey',
  'dispatchId', 'dispatchKey', 'dispatchGeneration', 'claimOwnerId', 'claimLeaseVersion', 'claimLeaseStartedAt',
  'claimLeaseExpiresAt', 'stepOriginOutboxId', 'stepOriginIdempotencyKey', 'stepId', 'stepOrdinal', 'stepAttempt',
  'inputThroughSequence', 'originTurnLeaseVersion', 'originTurnLeaseStartedAt', 'originTurnLeaseExpiresAt',
  'originTurnRevision', 'originRootAttemptCount', 'originRootLeaseOwnerId', 'originRootLeaseExpiresAt', 'originRecordedAt',
  'accountingStatus', 'errorCode', 'recordedAt'] as const
const NUMBERS = ['dispatchGeneration', 'claimLeaseVersion', 'stepOrdinal', 'stepAttempt', 'originTurnLeaseVersion',
  'originTurnRevision', 'originRootAttemptCount'] as const
const DATES = ['claimLeaseStartedAt', 'claimLeaseExpiresAt', 'originTurnLeaseStartedAt', 'originTurnLeaseExpiresAt',
  'originRootLeaseExpiresAt', 'originRecordedAt', 'recordedAt'] as const
type Field = typeof FIELDS[number]
type NumberField = typeof NUMBERS[number]
export type ReviewedFillAccountingPayload = Readonly<Record<Exclude<Field, NumberField>, string> & Record<NumberField, number>>
export type ReviewedFillAccountingRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string;
  payload: ReviewedFillAccountingPayload; publishedAt: null; attemptCount: 0; lastError: null }>
export type ReviewedFillAccountingSignatureRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string;
  payload: Readonly<{ schemaVersion: string; keyId: string; algorithm: 'Ed25519'; submissionAttemptId: string; terminalEventDigest: string; recoveryChainDigest: string; signature: string }>;
  publishedAt: null; attemptCount: 0; lastError: null }>
export type ReviewedFillAccountingPublicKeys = Readonly<Record<string, KeyObject | string>>
const ROW_KEYS = ['id', 'topic', 'aggregateId', 'idempotencyKey', 'payload', 'publishedAt', 'attemptCount', 'lastError']
const SIGNATURE_KEYS = ['schemaVersion', 'keyId', 'algorithm', 'submissionAttemptId', 'terminalEventDigest', 'recoveryChainDigest', 'signature']
const TERMINAL_EVENT_KEYS = ['id', 'taskId', 'type', 'actor', 'body', 'data', 'createdAt']
const TERMINAL_DATA_KEYS = ['applicationTaskId', 'userId', 'jobId', 'sessionId', 'fillTurnId', 'workerTaskId',
  'approvalId', 'receiptId', 'constraintHash', 'terminalState', 'attemptsMade', 'attempts'] as const
const RECLAIM_KEYS = ['schemaVersion','generationEventId','sourceTurnId','rootTaskId','rootAttemptCount','rootLeaseOwnerId','rootLeaseExpiresAt',
  'fillerTaskId','fillerAttemptCount','userId','sessionId','turnId','fillTurnId','applicationTaskId','jobId','workerTaskId',
  'approvalId','constraintHash','reservationId','artifactHash','consumedAt','executionId','startEventId','turnOwnerId',
  'turnLeaseVersion','turnLeaseStartedAt','generationLeaseExpiresAt','turnRevision','effectiveLeaseExpiresAt','effectiveRootLeaseExpiresAt',
  'priorDispatchId','priorDispatchKey','priorDispatchOwnerId','priorDispatchAttemptCount','priorDispatchPublishedAt',
  'queuedStatus','queuedLeaseOwnerId','queuedLeaseStartedAt','queuedLeaseExpiresAt','queuedLeaseVersion','queuedRevision','reclaimedAt'] as const
const LINK_KEYS = ['schemaVersion','state','reclaimOutboxId','reclaimIdempotencyKey','userId','sessionId','turnId','rootTaskId','turnOwnerId',
  'queuedStatus','queuedLeaseOwnerId','queuedLeaseStartedAt','queuedLeaseExpiresAt','queuedLeaseVersion','queuedRevision','priorDispatchId',
  'priorDispatchKey','priorDispatchOwnerId','priorDispatchAttemptCount','priorDispatchPublishedAt','dispatchId','dispatchKey','dispatchOwnerId','dispatchGeneration'] as const
const CHAIN_NUMBERS = new Set(['rootAttemptCount','fillerAttemptCount','turnLeaseVersion','turnRevision','priorDispatchAttemptCount',
  'queuedLeaseVersion','queuedRevision','dispatchGeneration'])
const CHAIN_NULLS = new Set(['queuedLeaseOwnerId','queuedLeaseStartedAt','queuedLeaseExpiresAt'])
const CHAIN_DATES = new Set(['rootLeaseExpiresAt','consumedAt','turnLeaseStartedAt','generationLeaseExpiresAt','effectiveLeaseExpiresAt',
  'effectiveRootLeaseExpiresAt','priorDispatchPublishedAt','reclaimedAt'])

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value), own = Reflect.ownKeys(value)
  return (proto === Object.prototype || proto === null) && own.length === keys.length && own.every(key => typeof key === 'string'
    && keys.includes(key) && Object.getOwnPropertyDescriptor(value, key)?.enumerable === true
    && 'value' in Object.getOwnPropertyDescriptor(value, key)!)
}
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
function keyId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)
}
/** Hash only the exact persisted Worker terminal observation, independent of JSONB property order. */
export function reviewedFillAccountingTerminalEventDigest(event: unknown): string | undefined {
  try {
    if (!exact(event, TERMINAL_EVENT_KEYS) || !id(event.id) || !id(event.taskId)
      || event.type !== 'submission_terminal_observed' || event.actor !== 'worker'
      || event.body !== 'Worker observed a final terminal submit delivery' || !exact(event.data, TERMINAL_DATA_KEYS)) return undefined
    const createdAt = event.createdAt instanceof Date && Number.isFinite(event.createdAt.getTime())
      ? event.createdAt.toISOString() : event.createdAt
    if (iso(createdAt) === undefined) return undefined
    const data = event.data
    if (!TERMINAL_DATA_KEYS.slice(0, 9).every(field => id(data[field])) || data.applicationTaskId !== event.taskId
      || data.approvalId !== data.receiptId || typeof data.constraintHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.constraintHash)
      || data.terminalState !== 'completed'
      || !Number.isSafeInteger(data.attemptsMade) || Number(data.attemptsMade) < 0
      || !Number.isSafeInteger(data.attempts) || Number(data.attempts) < 1) return undefined
    const tuple = ['applymate.reviewed-fill.terminal-observation.v1', event.id, event.taskId, event.type, event.actor, event.body, createdAt,
      TERMINAL_DATA_KEYS.map(field => data[field])]
    return createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex')
  } catch { return undefined }
}
function iso(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return undefined
  const date = new Date(value), time = date.getTime()
  return Number.isFinite(time) && date.toISOString() === value ? time : undefined
}
function chainRow(value: unknown, topic: string, schema: string, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!exact(value, ROW_KEYS) || value.topic !== topic || !id(value.id) || !id(value.aggregateId) || !id(value.idempotencyKey)
    || value.publishedAt !== null || value.attemptCount !== 0 || value.lastError !== null || !exact(value.payload, keys)
    || value.payload.schemaVersion !== schema) return undefined
  const body = value.payload
  if (!keys.every(field => CHAIN_NULLS.has(field) ? body[field] === null : CHAIN_NUMBERS.has(field)
    ? Number.isSafeInteger(body[field]) && Number(body[field]) >= 0 : CHAIN_DATES.has(field) ? iso(body[field]) !== undefined : id(body[field]))) return undefined
  return value
}
/** Hash the exact inert Worker reclaim/link pair without trusting JSONB property order. */
export function reviewedFillAccountingRecoveryChainDigest(reclaim: unknown, link: unknown): string | undefined {
  try {
    const r = chainRow(reclaim, 'agent.reviewed-fill.active-reclaim.v1', 'agent-harness.v2.active-reviewed-fill-reclaim.v1', RECLAIM_KEYS)
    const l = chainRow(link, 'agent.reviewed-fill.active-dispatch-link.v1', 'agent-harness.v2.active-reviewed-fill-dispatch-link.v1', LINK_KEYS)
    if (!r || !l) return undefined
    const a = r.payload as Record<string, unknown>, b = l.payload as Record<string, unknown>
    if (r.aggregateId !== a.sessionId || l.aggregateId !== a.sessionId || b.reclaimOutboxId !== r.id
      || b.reclaimIdempotencyKey !== r.idempotencyKey || b.state !== 'armed' || a.queuedStatus !== 'queued' || b.queuedStatus !== 'queued'
      || !['userId','sessionId','turnId','rootTaskId','turnOwnerId','queuedLeaseVersion','queuedRevision','priorDispatchId','priorDispatchKey',
        'priorDispatchOwnerId','priorDispatchAttemptCount','priorDispatchPublishedAt'].every(field => a[field] === b[field])) return undefined
    const tuple = ['applymate.reviewed-fill.recovery-chain.v1', [r.id, r.topic, r.aggregateId, r.idempotencyKey, RECLAIM_KEYS.map(field => a[field])],
      [l.id, l.topic, l.aggregateId, l.idempotencyKey, LINK_KEYS.map(field => b[field])]]
    return createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex')
  } catch { return undefined }
}
function pendingRow(value: unknown): ReviewedFillAccountingRow | undefined {
  if (!exact(value, ROW_KEYS) || value.topic !== REVIEWED_FILL_ACCOUNTING_TOPIC || !id(value.id) || !id(value.aggregateId)
    || !id(value.idempotencyKey) || value.publishedAt !== null || value.attemptCount !== 0 || value.lastError !== null
    || !exact(value.payload, FIELDS)) return undefined
  const body = value.payload
  if (body.schemaVersion !== REVIEWED_FILL_ACCOUNTING_SCHEMA || body.accountingStatus !== 'pending'
    || body.errorCode !== 'active_reviewed_fill_accounting_pending'
    || typeof body.constraintHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.constraintHash)
    || typeof body.artifactHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.artifactHash)
    || typeof body.settledProofHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.settledProofHash)
    || !FIELDS.every(field => NUMBERS.includes(field as NumberField) ? Number.isSafeInteger(body[field]) && Number(body[field]) >= 0
      : id(body[field])) || !DATES.every(field => iso(body[field]) !== undefined)
    || typeof body.inputThroughSequence !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(body.inputThroughSequence)
    || BigInt(body.inputThroughSequence) > 9223372036854775807n
    || Number(body.dispatchGeneration) < 1 || Number(body.claimLeaseVersion) < 1 || Number(body.stepAttempt) < 1
    || Number(body.originTurnLeaseVersion) < 1 || body.originRootAttemptCount !== 1
    || body.originRootLeaseExpiresAt !== body.originTurnLeaseExpiresAt
    || iso(body.claimLeaseStartedAt)! >= iso(body.claimLeaseExpiresAt)!
    || iso(body.originTurnLeaseStartedAt)! >= iso(body.originTurnLeaseExpiresAt)!
    || iso(body.recordedAt)! < iso(body.claimLeaseStartedAt)! || iso(body.recordedAt)! >= iso(body.claimLeaseExpiresAt)!
    || iso(body.originRecordedAt)! < iso(body.originTurnLeaseStartedAt)! || iso(body.originRecordedAt)! >= iso(body.originTurnLeaseExpiresAt)!) return undefined
  const key = `active-reviewed-fill-interrupted-accounting-pending:v1:${body.turnId}:${body.dispatchGeneration}`
  const expectedId = `agent-active-reviewed-fill-interrupted-accounting-pending-${createHash('sha256').update(key).digest('hex')}`
  if (value.id !== expectedId || value.idempotencyKey !== key || value.aggregateId !== body.sessionId) return undefined
  return value as unknown as ReviewedFillAccountingRow
}
function signatureLocator(pending: ReviewedFillAccountingRow, key: string) {
  const idempotencyKey = `active-reviewed-fill-interrupted-accounting-signature:v1:${pending.idempotencyKey}:${key}`
  return { id: `agent-active-reviewed-fill-interrupted-accounting-signature-${createHash('sha256').update(idempotencyKey).digest('hex')}`,
    topic: REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC, aggregateId: pending.aggregateId, idempotencyKey }
}
export function reviewedFillAccountingSignatureLocator(pending: unknown, key: unknown) {
  try { const row = pendingRow(pending); return row && keyId(key) ? Object.freeze(signatureLocator(row, key)) : undefined } catch { return undefined }
}
function bytes(pending: ReviewedFillAccountingRow, attempt: string, terminalDigest: string, chainDigest: string, key: string, locator: ReturnType<typeof signatureLocator>): Buffer {
  return Buffer.from(JSON.stringify([DOMAIN, REVIEWED_FILL_ACCOUNTING_SIGNATURE_SCHEMA, 'Ed25519', key, attempt, terminalDigest, chainDigest,
    locator.topic, locator.id, locator.aggregateId, locator.idempotencyKey,
    pending.topic, pending.id, pending.aggregateId, pending.idempotencyKey, FIELDS.map(field => pending.payload[field])]), 'utf8')
}
function publicKey(value: unknown): KeyObject | undefined {
  if (!(value instanceof KeyObject) && (typeof value !== 'string' || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(value))) return undefined
  const key = value instanceof KeyObject ? value : createPublicKey(value)
  return key.type === 'public' && key.asymmetricKeyType === 'ed25519' ? key : undefined
}
/** The attempt must come from the Worker's transaction-verified submitted proof. */
export function signReviewedFillAccountingReceipt(pending: unknown, submissionAttemptId: unknown, terminalEventDigest: unknown, recoveryChainDigest: unknown,
  key: unknown, privateKey: KeyObject | string): ReviewedFillAccountingSignatureRow | undefined {
  try {
    const row = pendingRow(pending)
    if (!row || !id(submissionAttemptId) || submissionAttemptId !== row.payload.reservationId || typeof terminalEventDigest !== 'string' || !/^[a-f0-9]{64}$/.test(terminalEventDigest)
      || typeof recoveryChainDigest !== 'string' || !/^[a-f0-9]{64}$/.test(recoveryChainDigest) || !keyId(key)) return undefined
    const signingKey = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey)
    if (signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519') return undefined
    const locator = signatureLocator(row, key)
    return { ...locator, payload: { schemaVersion: REVIEWED_FILL_ACCOUNTING_SIGNATURE_SCHEMA, keyId: key, algorithm: 'Ed25519', submissionAttemptId, terminalEventDigest, recoveryChainDigest,
      signature: sign(null, bytes(row, submissionAttemptId, terminalEventDigest, recoveryChainDigest, key, locator), signingKey).toString('base64') }, publishedAt: null, attemptCount: 0, lastError: null }
  } catch { return undefined }
}
export function verifyReviewedFillAccountingSignature(pending: unknown, signatureReceipt: unknown,
  trustedKeys: ReviewedFillAccountingPublicKeys): Readonly<{ pending: ReviewedFillAccountingPayload; submissionAttemptId: string; terminalEventDigest: string; recoveryChainDigest: string }> | undefined {
  try {
    const row = pendingRow(pending)
    if (!row || !exact(signatureReceipt, ROW_KEYS) || !exact(signatureReceipt.payload, SIGNATURE_KEYS)
      || signatureReceipt.publishedAt !== null || signatureReceipt.attemptCount !== 0 || signatureReceipt.lastError !== null) return undefined
    const payload = signatureReceipt.payload, key = payload.keyId
    if (payload.schemaVersion !== REVIEWED_FILL_ACCOUNTING_SIGNATURE_SCHEMA || payload.algorithm !== 'Ed25519' || !keyId(key)
      || !id(payload.submissionAttemptId) || payload.submissionAttemptId !== row.payload.reservationId || typeof payload.terminalEventDigest !== 'string' || !/^[a-f0-9]{64}$/.test(payload.terminalEventDigest)
      || typeof payload.recoveryChainDigest !== 'string' || !/^[a-f0-9]{64}$/.test(payload.recoveryChainDigest)
      || !trustedKeys || !Object.hasOwn(trustedKeys, key) || typeof payload.signature !== 'string') return undefined
    const locator = signatureLocator(row, key)
    if (Object.entries(locator).some(([field, expected]) => signatureReceipt[field] !== expected)) return undefined
    const signature = Buffer.from(payload.signature, 'base64'), verificationKey = publicKey(trustedKeys[key])
    if (!verificationKey || signature.length !== 64 || signature.toString('base64') !== payload.signature
      || !verify(null, bytes(row, payload.submissionAttemptId, payload.terminalEventDigest, payload.recoveryChainDigest, key, locator), verificationKey, signature)) return undefined
    return Object.freeze({ pending: Object.freeze({ ...row.payload }), submissionAttemptId: payload.submissionAttemptId,
      terminalEventDigest: payload.terminalEventDigest, recoveryChainDigest: payload.recoveryChainDigest })
  } catch { return undefined }
}
