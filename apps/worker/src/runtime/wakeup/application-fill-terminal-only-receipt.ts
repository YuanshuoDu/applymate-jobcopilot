import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import {
  applicationFillTerminalOnlyReceiptIdentity,
  applicationFillTerminalOnlyReceiptKey,
  parseApplicationFillTerminalOnlyReceiptRow,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import type { TurnLease } from "../turns/lease.js"
import { payloadJson, TURN_DISPATCH_TOPIC, turnDispatchKey } from "../turns/recovery-scanner-common.js"
import { consumeApplicationFillTerminalOnlyRecovery, readApplicationFillTerminalOnlyRecovery,
  revalidateApplicationFillTerminalOnlyRecovery } from "./application-fill-terminal-only-recovery.js"
import { AGENT_TURN_WAKEUP_TOPIC, isExactWakeEnvelope, parseWakeup, readWakeObject, validWakeId,
  type AgentTurnWakeupPayload, type ApplicationFillTerminalOnlyScope } from "./types.js"

type Client = Pick<PoolClient, "query">
type Row = Record<string, unknown>
export type ApplicationFillTerminalOnlyClaim = Readonly<{
  receipt: ApplicationFillTerminalOnlyReceipt
  dispatchGeneration: number
}>

/** Absence permits ordinary probing. An existing row with invalid contents never does. */
export async function readApplicationFillTerminalOnlyReceipt(client: Client, fillTurnId: string):
  Promise<ApplicationFillTerminalOnlyReceipt | null | undefined> {
  const { rows } = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError" FROM "agent_outbox"
    WHERE "idempotencyKey"=$1 LIMIT 2`, [applicationFillTerminalOnlyReceiptKey(fillTurnId)])
  if (rows.length === 0) return undefined
  const { publishedAt, attemptCount, lastError, ...row } = rows[0]!
  return rows.length === 1 && publishedAt === null && attemptCount === 0 && lastError === null
    ? parseApplicationFillTerminalOnlyReceiptRow(row) : null
}

/** Runs only from the guarded wake transaction, after its canonical dispatch has been written. */
export async function stageApplicationFillTerminalOnlyReceipt(client: Client, receipt: ApplicationFillTerminalOnlyReceipt): Promise<boolean> {
  const identity = applicationFillTerminalOnlyReceiptIdentity(receipt)
  if (!parseApplicationFillTerminalOnlyReceiptRow({ ...identity, payload: receipt })) return false
  await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
    VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
  [identity.id, identity.topic, identity.aggregateId, identity.idempotencyKey, JSON.stringify(receipt)])
  return isDeepStrictEqual(await readApplicationFillTerminalOnlyReceipt(client, receipt.fillTurnId), receipt)
}

export async function readOriginalApplicationFillDispatch(client: Client, payload: AgentTurnWakeupPayload) {
  const { sessionId, turnId, eventId } = payload
  const { rows } = await client.query<{ id: string; attemptCount: number }>(`SELECT "id","attemptCount" FROM "agent_outbox"
    WHERE "topic"=$1 AND "aggregateId"=$2 AND "idempotencyKey"=$3 AND "payload"=$4::jsonb
      AND "publishedAt" IS NULL AND "lastError" IS NULL LIMIT 2`,
  [TURN_DISPATCH_TOPIC, sessionId, turnDispatchKey(turnId), payloadJson({ sessionId, turnId, ownerId: `wakeup:${eventId}` })])
  return rows.length === 1 ? rows[0] : undefined
}

export async function hasExactApprovedFillWake(client: Client, lease: TurnLease, proof: CanonicalApprovedApplicationSubmitResumeProof,
  receipt?: ApplicationFillTerminalOnlyReceipt,
): Promise<boolean> {
  const { applicationTaskId, approvalId, waitItemId } = proof
  const events = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "itemId", "taskId", "sequence"::text AS "sequence",
      "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "itemId"=$3
      AND "type" IN ('approval.resolved','turn.wakeup','turn.resumed') LIMIT 4 FOR SHARE`,
  [lease.sessionId, lease.turnId, waitItemId])
  if (events.rows.length !== 3 || !events.rows.every(event => validWakeId(event.id) && event.sessionId === lease.sessionId
    && event.turnId === lease.turnId && event.itemId === waitItemId)) return false
  const resolved = events.rows.find(row => row.type === "approval.resolved")
  const wake = events.rows.find(row => row.type === "turn.wakeup")
  const resumed = events.rows.find(row => row.type === "turn.resumed")
  if (!resolved || !wake || !resumed || (receipt && (wake.id !== receipt.wakeEventId || resolved.id !== receipt.decisionEventId))
    || !validWakeId(resolved.idempotencyKey) || !resolved.idempotencyKey.startsWith("agent-wait-command:")
    || resolved.idempotencyKey === "agent-wait-command:") return false

  const wait = { waitKind: "approval", waitId: approvalId, itemId: waitItemId, turnId: lease.turnId,
    toolCallId: `application-submit:${applicationTaskId}`, status: "approved" }
  const nextTurnRevision = proof.approvalRevision + 2
  const approved = { ...wait, nextTurnRevision, answerAvailable: false }
  return proof.turnRevision >= nextTurnRevision + 2
    && resolved.actor === "user" && resolved.taskId === applicationTaskId
    && resolved.correlationId === approvalId && resolved.causationId === waitItemId
    && isDeepStrictEqual(resolved.payload, approved)
    && wake.actor === "user" && wake.taskId === null && wake.correlationId === lease.turnId
    && wake.causationId === resolved.id && wake.idempotencyKey === `${resolved.idempotencyKey}:wakeup`
    && (isDeepStrictEqual(wake.payload, approved) || isDeepStrictEqual(wake.payload, { ...approved, answerAvailable: "[REDACTED]" }))
    && resumed.actor === "system" && resumed.taskId === null && resumed.correlationId === lease.turnId
    && resumed.causationId === wake.id && resumed.idempotencyKey === `agent-wakeup:${wake.id}:resumed`
    && isDeepStrictEqual(resumed.payload, { ...wait, resumedFromEventId: wake.id })
    && before(resolved.sequence, wake.sequence) && before(wake.sequence, resumed.sequence)
}

function before(left: unknown, right: unknown): boolean {
  return typeof left === "string" && typeof right === "string" && /^[0-9]+$/.test(left) && /^[0-9]+$/.test(right)
    && BigInt(left) < BigInt(right)
}

/** Reprove the exact acknowledged wake while the caller owns the source and Turn fences. */
export async function matchesApplicationFillTerminalOnlyProof(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  proof: CanonicalApprovedApplicationSubmitResumeProof, expected?: { turnLeaseVersion: number; turnRevision: number },
): Promise<boolean> {
  const expectedLeaseVersion = expected?.turnLeaseVersion ?? receipt.priorLeaseVersion + 1
  const expectedTurnRevision = expected?.turnRevision ?? receipt.approvedTurnRevision + 2
  if (proof.state !== "form_filled" || proof.workerTaskId !== null || proof.outboxId !== null
    || proof.userId !== receipt.userId || proof.sessionId !== receipt.sessionId || proof.turnId !== receipt.fillTurnId
    || proof.rootTaskId !== receipt.rootTaskId || proof.applicationTaskId !== receipt.applicationTaskId
    || proof.jobId !== receipt.jobId || proof.approvalId !== receipt.approvalId || proof.fillerTaskId !== receipt.fillerTaskId
    || proof.fillerAttemptCount !== receipt.fillerAttemptCount || proof.approvalScopeHash !== receipt.constraintHash
    || proof.approvalRevision + 2 !== receipt.approvedTurnRevision || proof.turnRevision !== expectedTurnRevision
    || proof.turnLeaseVersion !== expectedLeaseVersion) return false
  const wake = await client.query<{ payload: unknown }>(`SELECT "payload" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "publishedAt" IS NOT NULL AND "lastError" IS NULL
    LIMIT 2 FOR SHARE`, [receipt.wakeOutboxId, AGENT_TURN_WAKEUP_TOPIC, receipt.sessionId, `agent-event:${receipt.wakeEventId}`])
  const envelope = wake.rows[0]?.payload
  const current = parseWakeup(envelope)
  if (wake.rows.length !== 1 || !current || current.eventId !== receipt.wakeEventId || current.sessionId !== receipt.sessionId
    || current.turnId !== receipt.fillTurnId || current.itemId !== proof.waitItemId || current.waitId !== receipt.approvalId
    || current.toolCallId !== `application-submit:${receipt.applicationTaskId}` || current.waitKind !== "approval"
    || current.status !== "approved" || current.nextTurnRevision !== receipt.approvedTurnRevision
    || readWakeObject(envelope)?.causationId !== receipt.decisionEventId || !isExactWakeEnvelope(envelope, current)) return false
  return hasNoApplicationFillSubmissionWork(client, receipt)
}

export async function revalidateApplicationFillTerminalOnlyClaim(client: Client, lease: TurnLease,
  claim: ApplicationFillTerminalOnlyClaim, proof: CanonicalApprovedApplicationSubmitResumeProof,
): Promise<boolean> {
  const { receipt, dispatchGeneration } = claim
  const recovery = await readApplicationFillTerminalOnlyRecovery(client, lease.turnId)
  const currentClaimValid = recovery === undefined
    ? lease.ownerId === `wakeup:${receipt.wakeEventId}` && lease.leaseVersion === receipt.priorLeaseVersion + 1
      && proof.turnRevision === receipt.approvedTurnRevision + 2
      && dispatchGeneration === receipt.dispatchGeneration
    : recovery !== null && await revalidateApplicationFillTerminalOnlyRecovery(client, receipt, lease, dispatchGeneration, proof.turnRevision)
  if (!isDeepStrictEqual(await readApplicationFillTerminalOnlyReceipt(client, lease.turnId), receipt)
    || !currentClaimValid
    || !await hasExactApprovedFillWake(client, lease, proof, receipt)
    || !await matchesApplicationFillTerminalOnlyProof(client, receipt, proof,
      recovery ? { turnLeaseVersion: recovery.turnLeaseVersion, turnRevision: recovery.turnRevision } : undefined)) return false
  const { rows } = await client.query(`SELECT "id" FROM "agent_outbox" WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3
    AND "idempotencyKey"=$4 AND "payload"=$5::jsonb AND "attemptCount"=$6 AND "publishedAt" IS NOT NULL AND "lastError" IS NULL LIMIT 2`,
  [receipt.dispatchId, TURN_DISPATCH_TOPIC, lease.sessionId, turnDispatchKey(lease.turnId),
    payloadJson({ turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId }), dispatchGeneration + 1])
  return rows.length === 1
}

/** The terminal writer and this acknowledgement commit or roll back together. */
export async function acknowledgeApplicationFillTerminalOnlyReceipt(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  lease?: TurnLease, dispatchGeneration = receipt.dispatchGeneration, turnRevision = receipt.approvedTurnRevision + 2): Promise<boolean> {
  const recovery = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (recovery === null || (recovery !== undefined && (!lease
    || !await consumeApplicationFillTerminalOnlyRecovery(client, receipt, lease, dispatchGeneration, turnRevision)))) return false
  if (recovery === undefined && lease && (lease.ownerId !== `wakeup:${receipt.wakeEventId}` || lease.leaseVersion !== receipt.priorLeaseVersion + 1
    || dispatchGeneration !== receipt.dispatchGeneration || turnRevision !== receipt.approvedTurnRevision + 2)) return false
  const { id, topic, aggregateId, idempotencyKey } = applicationFillTerminalOnlyReceiptIdentity(receipt)
  const { rows, rowCount } = await client.query<{ id: string }>(`UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp(),"attemptCount"=1
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "payload"=$5::jsonb
      AND "publishedAt" IS NULL AND "attemptCount"=0 AND "lastError" IS NULL RETURNING "id"`,
  [id, topic, aggregateId, idempotencyKey, JSON.stringify(receipt)])
  return rowCount === 1 && rows.length === 1 && rows[0]?.id === id
}

export async function hasNoApplicationFillSubmissionWork(client: Client, scope: ApplicationFillTerminalOnlyScope): Promise<boolean> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = scope
  const digest = createHash("sha256").update(JSON.stringify([userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId])).digest("hex")
  const handoff = await client.query(`SELECT "id" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 1`, [`application-submit-enqueue-handoff-${digest}`, `application.submit.enqueue-handoff.v1:${digest}`])
  if (handoff.rows.length !== 0) return false
  const attempts = await client.query(`SELECT "id" FROM "submission_attempt"
    WHERE "receiptId"=$1 OR ("userId"=$2 AND "jobId"=$3) LIMIT 1 FOR SHARE`, [approvalId, userId, jobId])
  return attempts.rows.length === 0
}
