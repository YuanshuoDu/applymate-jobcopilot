import { createHash, KeyObject } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { canonicalJson } from "@jobcopilot/shared"
import { reviewedFillAccountingRecoveryChainDigest, reviewedFillAccountingSignatureLocator, reviewedFillAccountingTerminalEventDigest,
  signReviewedFillAccountingReceipt, type ReviewedFillAccountingSignatureRow } from "@jobcopilot/shared/reviewed-fill-accounting-signature"
import type { PoolClient } from "pg"

type Row = Record<string, unknown>
type Client = Pick<PoolClient, "query">
type Lease = Readonly<{ userId: string; sessionId: string; turnId: string; ownerId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date }>
export type ActiveReviewedFillAccountingSigner = Readonly<{ keyId: string; privateKey: KeyObject }>
const PROOF_KEYS = ["schemaVersion","userId","sessionId","fillTurnId","rootTaskId","applicationTaskId","jobId","turnOwnerId",
  "turnLeaseVersion","turnLeaseStartedAt","turnLeaseExpiresAt","rootAttemptCount","fillerTaskId","fillerAttemptCount","sourceTurnId",
  "sourceGraphRevision","sourceRootTaskId","writerTaskId","reviewerTaskId","reviewerToolCallId","reviewHash","reviewedArtifactId",
  "reviewedArtifactVersion","reviewedContentHash","sourceDigest","artifactHash","approvalId","approvalRevision","approvalScopeHash",
  "approvalConsumedAt","materialHash","answersHash","workerTaskId","outboxId","submissionAttemptId","outboxPublishedAt",
  "queuedEventId","executionId","startedEventId","settledEventId","terminalEventId","terminalState","attemptsMade","attempts","submittedResponsePresent"]
const ORIGIN_KEYS = ["schemaVersion","userId","sessionId","turnId","rootTaskId","turnOwnerId","turnLeaseVersion","turnLeaseStartedAt",
  "turnLeaseExpiresAt","turnRevision","rootAttemptCount","rootLeaseOwnerId","rootLeaseExpiresAt","stepId","stepOrdinal","stepAttempt",
  "inputThroughSequence","recordedAt"]
const OUTBOX_COLUMNS = '"id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"'
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}
function exact(value: unknown, keys: readonly string[]): value is Row {
  const row = record(value)
  if (!row || (Object.getPrototypeOf(row) !== Object.prototype && Object.getPrototypeOf(row) !== null)) return false
  const own = Reflect.ownKeys(row)
  return own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key)
    && Object.getOwnPropertyDescriptor(row, key)?.enumerable === true && "value" in Object.getOwnPropertyDescriptor(row, key)!)
}
function matches(row: Row, fields: Row): boolean { return Object.entries(fields).every(([key, value]) => row[key] === value) }
function iso(date: unknown): string | null {
  return date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : null
}
function inert(row: Row | undefined, id: unknown, topic: string, sessionId: unknown, key: unknown): row is Row {
  return !!row && row.id === id && row.topic === topic && row.aggregateId === sessionId && row.idempotencyKey === key
    && row.publishedAt === null && row.attemptCount === 0 && row.lastError === null
}
function proofMatches(proof: unknown, p: Row, lease: Lease): proof is Row {
  try {
    if (!exact(proof, PROOF_KEYS) || proof.schemaVersion !== "agent-harness.v2.approved-fill-settled-terminal-proof.v1"
      || proof.terminalState !== "completed" || proof.submittedResponsePresent !== true) return false
    if (digest(canonicalJson(proof)) !== p.settledProofHash) return false
    return matches(proof, { userId: p.userId, sessionId: p.sessionId, fillTurnId: p.turnId, rootTaskId: p.rootTaskId,
      applicationTaskId: p.applicationTaskId, jobId: p.jobId, workerTaskId: p.workerTaskId, sourceTurnId: p.sourceTurnId,
      approvalId: p.approvalId, approvalScopeHash: p.constraintHash, submissionAttemptId: p.reservationId, artifactHash: p.artifactHash,
      outboxId: p.submitOutboxId, executionId: p.executionId, startedEventId: p.startEventId, settledEventId: p.settledEventId,
      terminalEventId: p.terminalEventId, turnOwnerId: p.claimOwnerId, turnLeaseVersion: p.claimLeaseVersion,
      turnLeaseStartedAt: p.claimLeaseStartedAt, turnLeaseExpiresAt: p.claimLeaseExpiresAt, rootAttemptCount: p.originRootAttemptCount })
      && lease.userId === p.userId && lease.sessionId === p.sessionId && lease.turnId === p.turnId
      && lease.ownerId === p.claimOwnerId && lease.leaseVersion === p.claimLeaseVersion
      && iso(lease.leaseStartedAt) === p.claimLeaseStartedAt && iso(lease.leaseExpiresAt) === p.claimLeaseExpiresAt
  } catch { return false }
}
function originMatches(row: Row | undefined, p: Row): boolean {
  const key = `active-reviewed-fill-step-origin:v1:${digest(`${p.turnId}\0${p.stepId}`)}`
  if (!inert(row, p.stepOriginOutboxId, "agent.reviewed-fill.active-step-origin.v1", p.sessionId, key)
    || p.stepOriginIdempotencyKey !== key || p.stepOriginOutboxId !== `agent-reviewed-fill-step-origin-${digest(key)}`
    || !exact(row.payload, ORIGIN_KEYS)) return false
  return matches(row.payload, { schemaVersion: "agent-harness.v2.active-reviewed-fill-step-origin.v1", userId: p.userId,
    sessionId: p.sessionId, turnId: p.turnId, rootTaskId: p.rootTaskId, turnOwnerId: p.originRootLeaseOwnerId,
    turnLeaseVersion: p.originTurnLeaseVersion, turnLeaseStartedAt: p.originTurnLeaseStartedAt, turnLeaseExpiresAt: p.originTurnLeaseExpiresAt,
    turnRevision: p.originTurnRevision, rootAttemptCount: p.originRootAttemptCount, rootLeaseOwnerId: p.originRootLeaseOwnerId,
    rootLeaseExpiresAt: p.originRootLeaseExpiresAt, stepId: p.stepId, stepOrdinal: p.stepOrdinal, stepAttempt: p.stepAttempt,
    inputThroughSequence: p.inputThroughSequence, recordedAt: p.originRecordedAt })
}
function chainMatches(reclaim: Row | undefined, link: Row | undefined, p: Row, proof: Row): boolean {
  const r = record(reclaim?.payload), l = record(link?.payload)
  const reclaimKey = `active-reviewed-fill-reclaim:v1:${p.turnId}:${p.originTurnLeaseVersion}:${p.executionId}`
  const linkKey = `active-reviewed-fill-dispatch-link:v1:${p.reclaimOutboxId}`
  if (!inert(reclaim, `agent-active-reviewed-fill-reclaim-${digest(reclaimKey)}`, "agent.reviewed-fill.active-reclaim.v1", p.sessionId, reclaimKey)
    || reclaim.id !== p.reclaimOutboxId || p.reclaimIdempotencyKey !== reclaimKey
    || !inert(link, `agent-${linkKey}`, "agent.reviewed-fill.active-dispatch-link.v1", p.sessionId, linkKey) || !r || !l) return false
  if (!reviewedFillAccountingRecoveryChainDigest(reclaim, link)) return false
  return matches(r, { userId: p.userId, sessionId: p.sessionId, turnId: p.turnId, fillTurnId: p.turnId, rootTaskId: p.rootTaskId,
    sourceTurnId: p.sourceTurnId, applicationTaskId: p.applicationTaskId, jobId: p.jobId, workerTaskId: p.workerTaskId,
    approvalId: p.approvalId, constraintHash: p.constraintHash, reservationId: p.reservationId, artifactHash: p.artifactHash,
    executionId: p.executionId, startEventId: p.startEventId, generationEventId: `evt_reviewed_submit_generation_${p.executionId}`,
    turnOwnerId: p.originRootLeaseOwnerId, turnLeaseVersion: p.originTurnLeaseVersion, turnLeaseStartedAt: p.originTurnLeaseStartedAt,
    turnRevision: p.originTurnRevision, rootAttemptCount: p.originRootAttemptCount, rootLeaseOwnerId: p.originRootLeaseOwnerId,
    fillerTaskId: proof.fillerTaskId, fillerAttemptCount: proof.fillerAttemptCount, consumedAt: proof.approvalConsumedAt,
    priorDispatchId: p.dispatchId, priorDispatchKey: p.dispatchKey, priorDispatchOwnerId: p.originRootLeaseOwnerId })
    && matches(l, { reclaimOutboxId: p.reclaimOutboxId, reclaimIdempotencyKey: p.reclaimIdempotencyKey, dispatchId: p.dispatchId,
      dispatchKey: p.dispatchKey, dispatchOwnerId: p.claimOwnerId, dispatchGeneration: p.dispatchGeneration })
    && p.claimOwnerId === `active-reviewed-fill-recovery:${p.reclaimOutboxId}` && p.dispatchKey === `turn-dispatch:${p.turnId}`
    && p.startEventId === `evt_${p.executionId}` && typeof p.originTurnLeaseVersion === "number" && typeof p.claimLeaseVersion === "number"
    && r.queuedLeaseVersion === p.originTurnLeaseVersion + 1 && p.claimLeaseVersion === p.originTurnLeaseVersion + 2
    && typeof p.originTurnRevision === "number" && r.queuedRevision === p.originTurnRevision + 1
    && typeof r.priorDispatchAttemptCount === "number" && p.dispatchGeneration === r.priorDispatchAttemptCount + 1
    && r.rootLeaseExpiresAt === r.effectiveRootLeaseExpiresAt && r.effectiveLeaseExpiresAt === r.effectiveRootLeaseExpiresAt
    && typeof r.reclaimedAt === "string" && typeof r.effectiveLeaseExpiresAt === "string" && typeof r.generationLeaseExpiresAt === "string"
    && typeof p.claimLeaseStartedAt === "string" && typeof p.originTurnLeaseStartedAt === "string"
    && Date.parse(r.generationLeaseExpiresAt) > Date.parse(p.originTurnLeaseStartedAt)
    && Date.parse(r.reclaimedAt) >= Date.parse(r.effectiveLeaseExpiresAt) && Date.parse(p.claimLeaseStartedAt) >= Date.parse(r.reclaimedAt)
}

/** Caller owns the source/owner fence, supplies the same-client proof, and rolls back if this throws. */
export async function signActiveReviewedFillAccountingWithClient(client: Client, input: Readonly<{
  pending: unknown; proof: unknown; lease: Lease; firstTerminalEventDigest: string; signer?: ActiveReviewedFillAccountingSigner
}>): Promise<ReviewedFillAccountingSignatureRow | null> {
  if (!input.signer || !(input.signer.privateKey instanceof KeyObject) || input.signer.privateKey.type !== "private"
    || input.signer.privateKey.asymmetricKeyType !== "ed25519" || !/^[a-f0-9]{64}$/.test(input.firstTerminalEventDigest)) return null
  const locator = reviewedFillAccountingSignatureLocator(input.pending, input.signer.keyId)
  if (!locator) return null
  const pending = record(input.pending), p = record(pending?.payload)
  if (!pending || !p || !proofMatches(input.proof, p, input.lease)) return null
  const saved = await client.query<Row>(`SELECT ${OUTBOX_COLUMNS} FROM "agent_outbox" WHERE "id"=$1 OR "idempotencyKey"=$2
    OR ("topic"=$3 AND "aggregateId"=$4 AND ("payload"->>'turnId'=$5 OR "payload"->>'applicationTaskId'=$6)) LIMIT 2 FOR UPDATE`,
  [pending.id, pending.idempotencyKey, pending.topic, p.sessionId, p.turnId, p.applicationTaskId])
  if (saved.rows.length !== 1 || !isDeepStrictEqual(saved.rows[0], pending)) return null
  const terminalRows = await client.query<Row>(`SELECT "id","taskId","type","actor","body","data","createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_terminal_observed'
      AND ("data"->>'approvalId'=$2 OR "data"->>'receiptId'=$2 OR "data"->>'workerTaskId'=$3) LIMIT 2`,
  [p.applicationTaskId, p.approvalId, p.workerTaskId])
  const sourceRows = await client.query<Row>(`SELECT ${OUTBOX_COLUMNS} FROM "agent_outbox" WHERE "id"=ANY($1::text[]) AND "aggregateId"=$2 LIMIT 4 FOR UPDATE`,
    [[p.reclaimOutboxId, `agent-active-reviewed-fill-dispatch-link:v1:${p.reclaimOutboxId}`, p.stepOriginOutboxId], p.sessionId])
  const terminal = terminalRows.rows[0], data = record(terminal?.data)
  const reclaim = sourceRows.rows.find(row => row.id === p.reclaimOutboxId)
  const link = sourceRows.rows.find(row => row.id === `agent-active-reviewed-fill-dispatch-link:v1:${p.reclaimOutboxId}`)
  const origin = sourceRows.rows.find(row => row.id === p.stepOriginOutboxId)
  if (terminalRows.rows.length !== 1 || sourceRows.rows.length !== 3 || !terminal || !data
    || terminal.id !== p.terminalEventId || !matches(data, { userId: p.userId, sessionId: p.sessionId, fillTurnId: p.turnId,
      applicationTaskId: p.applicationTaskId, jobId: p.jobId, workerTaskId: p.workerTaskId, approvalId: p.approvalId,
      receiptId: p.approvalId, constraintHash: p.constraintHash, terminalState: "completed", attempts: input.proof.attempts,
      attemptsMade: input.proof.attemptsMade }) || !(terminal.createdAt instanceof Date) || typeof p.recordedAt !== "string"
    || terminal.createdAt.getTime() > Date.parse(p.recordedAt) || !originMatches(origin, p) || !chainMatches(reclaim, link, p, input.proof)) return null
  const terminalDigest = reviewedFillAccountingTerminalEventDigest(terminal), chainDigest = reviewedFillAccountingRecoveryChainDigest(reclaim, link)
  if (!terminalDigest || terminalDigest !== input.firstTerminalEventDigest || !chainDigest) return null
  const signed = signReviewedFillAccountingReceipt(pending, p.reservationId, terminalDigest, chainDigest, input.signer.keyId, input.signer.privateKey)
  if (!signed) return null
  const prefix = `active-reviewed-fill-interrupted-accounting-signature:v1:${pending.idempotencyKey}:`
  const readSignatures = () => client.query<Row>(`SELECT ${OUTBOX_COLUMNS} FROM "agent_outbox" WHERE "id"=$1 OR "idempotencyKey"=$2
    OR ("aggregateId"=$3 AND "topic"=$4 AND starts_with("idempotencyKey",$5)) LIMIT 2 FOR UPDATE`,
  [locator.id, locator.idempotencyKey, p.sessionId, locator.topic, prefix])
  let rows = await readSignatures()
  if (rows.rows.length === 0) {
    const inserted = await client.query<Row>(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5::jsonb)
      ON CONFLICT DO NOTHING RETURNING "id"`, [signed.id, signed.topic, signed.aggregateId, signed.idempotencyKey, JSON.stringify(signed.payload)])
    rows = await readSignatures()
    if (inserted.rows.length && (inserted.rows.length !== 1 || inserted.rows[0]?.id !== signed.id
      || rows.rows.length !== 1 || !isDeepStrictEqual(rows.rows[0], signed))) throw new Error("reviewed_fill_accounting_signature_conflict")
  }
  return rows.rows.length === 1 && isDeepStrictEqual(rows.rows[0], signed) ? signed : null
}
