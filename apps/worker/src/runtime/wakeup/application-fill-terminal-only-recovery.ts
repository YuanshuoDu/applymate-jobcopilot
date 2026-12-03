import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  applicationFillTerminalOnlyReceiptIdentity,
  applicationFillTerminalOnlyReceiptKey,
  parseApplicationFillTerminalOnlyReceiptRow,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import type { TurnJobPayload, TurnLease } from "../turns/lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey } from "../turns/recovery-scanner-common.js"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
  applicationFillTerminalOnlyRecoveryKey,
  applicationFillTerminalOnlyRecoveryRowIdentity,
  isApplicationFillTerminalOnlyRecoveryId,
  parseApplicationFillTerminalOnlyRecoveryRow,
  type ApplicationFillTerminalOnlyRecovery,
} from "./application-fill-terminal-only-recovery-schema.js"
export { APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA, APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
  applicationFillTerminalOnlyRecoveryKey, parseApplicationFillTerminalOnlyRecoveryRow,
  type ApplicationFillTerminalOnlyRecovery } from "./application-fill-terminal-only-recovery-schema.js"

const MAX_INT = 2_147_483_647

type Client = Pick<PoolClient, "query">
type Row = Record<string, unknown>

export async function readApplicationFillTerminalOnlyRecovery(client: Client, fillTurnId: string): Promise<ApplicationFillTerminalOnlyRecovery | null | undefined> {
  const key = applicationFillTerminalOnlyRecoveryKey(fillTurnId)
  const { rows } = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2`, [key])
  if (rows.length === 0) return undefined
  const { publishedAt, attemptCount, lastError, ...row } = rows[0]!
  return rows.length === 1 && publishedAt === null && attemptCount === 0 && lastError === null
    ? parseApplicationFillTerminalOnlyRecoveryRow(row) : null
}

export async function stageApplicationFillTerminalOnlyRecovery(client: Client, receipt: ApplicationFillTerminalOnlyReceipt): Promise<boolean> {
  const stored = await readReceipt(client, receipt.fillTurnId)
  if (!isDeepStrictEqual(stored, receipt)) return false
  const { rows } = await client.query<Row>(`SELECT turn."status",turn."leaseOwnerId",turn."leaseVersion",turn."revision",
      dispatch."id" AS "dispatchId",dispatch."topic",dispatch."aggregateId",dispatch."idempotencyKey",dispatch."payload",dispatch."publishedAt",dispatch."attemptCount",dispatch."lastError"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    JOIN "agent_outbox" AS dispatch ON dispatch."id"=$4 AND dispatch."topic"=$5 AND dispatch."aggregateId"=$2 AND dispatch."idempotencyKey"=$6
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 FOR UPDATE OF session,turn,dispatch`,
  [receipt.fillTurnId, receipt.sessionId, receipt.userId, receipt.dispatchId, TURN_DISPATCH_TOPIC, turnDispatchKey(receipt.fillTurnId)])
  const turn = rows[0]
  const wakeOwner = `wakeup:${receipt.wakeEventId}`
  const expectedDispatch = { turnId: receipt.fillTurnId, sessionId: receipt.sessionId, ownerId: wakeOwner }
  if (rows.length !== 1 || turn?.status !== "queued" || turn.leaseOwnerId !== null || turn.leaseVersion !== receipt.priorLeaseVersion
    || turn.revision !== receipt.approvedTurnRevision + 1 || turn.dispatchId !== receipt.dispatchId || turn.topic !== TURN_DISPATCH_TOPIC
    || turn.aggregateId !== receipt.sessionId || turn.idempotencyKey !== turnDispatchKey(receipt.fillTurnId)
    || !isDeepStrictEqual(turn.payload, expectedDispatch) || turn.publishedAt !== null || turn.attemptCount !== receipt.dispatchGeneration
    || turn.lastError !== null) return false
  const recovery: ApplicationFillTerminalOnlyRecovery = Object.freeze({ ...recoveryIdentity(receipt), state: "armed",
    dispatchOwnerId: wakeOwner, dispatchGeneration: receipt.dispatchGeneration, leaseOwnerId: null,
    turnLeaseVersion: receipt.priorLeaseVersion, turnRevision: receipt.approvedTurnRevision + 1,
    recoveredLeaseVersion: null, recoveredTurnRevision: null })
  const expected = recoveryRowIdentity(recovery)
  await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5::jsonb)
    ON CONFLICT ("idempotencyKey") DO NOTHING`, [expected.id, expected.topic, expected.aggregateId, expected.idempotencyKey, JSON.stringify(recovery)])
  return isDeepStrictEqual(await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId), recovery)
}

export async function claimApplicationFillTerminalOnlyRecovery(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  payload: TurnJobPayload, lease: TurnLease, dispatchGeneration: number, turnRevision: number, legacyInitialProof: boolean): Promise<boolean> {
  const current = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (current === null) return false
  if (current === undefined) {
    if (!legacyInitialProof || dispatchGeneration !== receipt.dispatchGeneration || payload.ownerId !== `wakeup:${receipt.wakeEventId}`
      || lease.leaseVersion !== receipt.priorLeaseVersion + 1 || turnRevision !== receipt.approvedTurnRevision + 2) return false
    const claimed = recoveryForClaim(receipt, payload, lease, dispatchGeneration, turnRevision)
    const row = recoveryRowIdentity(claimed)
    await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5::jsonb)
      ON CONFLICT ("idempotencyKey") DO NOTHING`, [row.id, row.topic, row.aggregateId, row.idempotencyKey, JSON.stringify(claimed)])
    return isDeepStrictEqual(await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId), claimed)
  }
  if (!sameReceipt(current, receipt) || current.state !== "armed" || current.dispatchOwnerId !== payload.ownerId
    || current.dispatchGeneration !== dispatchGeneration || current.leaseOwnerId !== null
    || current.turnLeaseVersion !== lease.leaseVersion - 1 || current.turnRevision !== turnRevision - 1) return false
  return compareAndSwapApplicationFillTerminalOnlyRecovery(client, current, recoveryForClaim(receipt, payload, lease, dispatchGeneration, turnRevision))
}

export async function revalidateApplicationFillTerminalOnlyRecovery(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  lease: TurnLease, dispatchGeneration: number, turnRevision: number): Promise<boolean> {
  const current = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (current === undefined) return lease.ownerId === `wakeup:${receipt.wakeEventId}` && lease.leaseVersion === receipt.priorLeaseVersion + 1
    && dispatchGeneration === receipt.dispatchGeneration && turnRevision === receipt.approvedTurnRevision + 2
  return current !== null && sameReceipt(current, receipt) && current.state === "claimed" && current.dispatchGeneration === dispatchGeneration
    && current.dispatchOwnerId === lease.ownerId && current.leaseOwnerId === lease.ownerId
    && current.turnLeaseVersion === lease.leaseVersion && current.turnRevision === turnRevision
}

export async function consumeApplicationFillTerminalOnlyRecovery(client: Client, receipt: ApplicationFillTerminalOnlyReceipt,
  lease: TurnLease, dispatchGeneration: number, turnRevision: number): Promise<boolean> {
  const current = await readApplicationFillTerminalOnlyRecovery(client, receipt.fillTurnId)
  if (current === undefined) return revalidateApplicationFillTerminalOnlyRecovery(client, receipt, lease, dispatchGeneration, turnRevision)
  if (!current || !sameReceipt(current, receipt) || current.state !== "claimed" || current.dispatchGeneration !== dispatchGeneration
    || current.dispatchOwnerId !== lease.ownerId || current.leaseOwnerId !== lease.ownerId
    || current.turnLeaseVersion !== lease.leaseVersion || current.turnRevision !== turnRevision) return false
  return compareAndSwapApplicationFillTerminalOnlyRecovery(client, current, Object.freeze({ ...current, state: "consumed" }))
}

export function markApplicationFillTerminalOnlyRecoveryPending(current: ApplicationFillTerminalOnlyRecovery): ApplicationFillTerminalOnlyRecovery | null {
  return current.state === "claimed" && current.turnLeaseVersion < MAX_INT && current.turnRevision < MAX_INT
    ? Object.freeze({ ...current, state: "recovery_pending", recoveredLeaseVersion: current.turnLeaseVersion + 1,
      recoveredTurnRevision: current.turnRevision + 1 }) : null
}

export function rearmApplicationFillTerminalOnlyRecovery(current: ApplicationFillTerminalOnlyRecovery, payload: TurnJobPayload,
  turnLeaseVersion: number, turnRevision: number): ApplicationFillTerminalOnlyRecovery | null {
  if (current.state !== "recovery_pending" || current.recoveredLeaseVersion === null || current.recoveredTurnRevision === null
    || current.dispatchGeneration >= MAX_INT - 2 || turnLeaseVersion !== current.recoveredLeaseVersion
    || turnRevision !== current.recoveredTurnRevision || payload.turnId !== current.fillTurnId || payload.sessionId !== current.sessionId
    || !isApplicationFillTerminalOnlyRecoveryId(payload.ownerId)) return null
  return Object.freeze({ ...current, state: "armed", dispatchOwnerId: payload.ownerId,
    dispatchGeneration: current.dispatchGeneration + 2, leaseOwnerId: null, turnLeaseVersion, turnRevision,
    recoveredLeaseVersion: null, recoveredTurnRevision: null })
}

/** Rotate an armed dispatch only after queue repair proved its exact published job is absent. */
export function rearmPublishedApplicationFillTerminalOnlyRecovery(current: ApplicationFillTerminalOnlyRecovery,
  payload: TurnJobPayload, turnLeaseVersion: number, turnRevision: number): ApplicationFillTerminalOnlyRecovery | null {
  if (current.state !== "armed" || current.dispatchGeneration >= MAX_INT - 2 || current.leaseOwnerId !== null
    || turnLeaseVersion !== current.turnLeaseVersion || turnRevision !== current.turnRevision
    || payload.turnId !== current.fillTurnId || payload.sessionId !== current.sessionId || !isApplicationFillTerminalOnlyRecoveryId(payload.ownerId)) return null
  return Object.freeze({ ...current, state: "armed", dispatchOwnerId: payload.ownerId,
    dispatchGeneration: current.dispatchGeneration + 2, leaseOwnerId: null, turnLeaseVersion, turnRevision,
    recoveredLeaseVersion: null, recoveredTurnRevision: null })
}

export function isApplicationFillTerminalOnlyRecoveryForReceipt(current: ApplicationFillTerminalOnlyRecovery,
  receipt: ApplicationFillTerminalOnlyReceipt): boolean {
  return sameReceipt(current, receipt)
}

export async function compareAndSwapApplicationFillTerminalOnlyRecovery(client: Client, current: ApplicationFillTerminalOnlyRecovery,
  next: ApplicationFillTerminalOnlyRecovery): Promise<boolean> {
  if (!sameRecoveryIdentity(current, next) || !validRecoveryTransition(current, next)) return false
  const row = recoveryRowIdentity(current), { rowCount, rows } = await client.query<{ id: string }>(`UPDATE "agent_outbox" SET "payload"=$1::jsonb
    WHERE "id"=$2 AND "topic"=$3 AND "aggregateId"=$4 AND "idempotencyKey"=$5 AND "payload"=$6::jsonb
      AND "publishedAt" IS NULL AND "attemptCount"=0 AND "lastError" IS NULL RETURNING "id"`,
  [JSON.stringify(next), row.id, row.topic, row.aggregateId, row.idempotencyKey, JSON.stringify(current)])
  return rowCount === 1 && rows.length === 1 && rows[0]?.id === row.id
}

function recoveryForClaim(receipt: ApplicationFillTerminalOnlyReceipt, payload: TurnJobPayload, lease: TurnLease,
  dispatchGeneration: number, turnRevision: number): ApplicationFillTerminalOnlyRecovery {
  return Object.freeze({ ...recoveryIdentity(receipt), state: "claimed", dispatchOwnerId: payload.ownerId, dispatchGeneration,
    leaseOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnRevision,
    recoveredLeaseVersion: null, recoveredTurnRevision: null })
}

function recoveryIdentity(receipt: ApplicationFillTerminalOnlyReceipt) {
  return { schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA as typeof APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
    userId: receipt.userId, sessionId: receipt.sessionId,
    fillTurnId: receipt.fillTurnId, rootTaskId: receipt.rootTaskId,
    receiptId: applicationFillTerminalOnlyReceiptIdentity(receipt).id, receiptDigest: receiptDigest(receipt),
    applicationTaskId: receipt.applicationTaskId, approvalId: receipt.approvalId, wakeEventId: receipt.wakeEventId,
    wakeOutboxId: receipt.wakeOutboxId, dispatchId: receipt.dispatchId }
}

function sameReceipt(current: ApplicationFillTerminalOnlyRecovery, receipt: ApplicationFillTerminalOnlyReceipt): boolean {
  return current.userId === receipt.userId && current.sessionId === receipt.sessionId && current.fillTurnId === receipt.fillTurnId
    && current.rootTaskId === receipt.rootTaskId && current.receiptId === applicationFillTerminalOnlyReceiptIdentity(receipt).id
    && current.receiptDigest === receiptDigest(receipt) && current.applicationTaskId === receipt.applicationTaskId
    && current.approvalId === receipt.approvalId && current.wakeEventId === receipt.wakeEventId
    && current.wakeOutboxId === receipt.wakeOutboxId && current.dispatchId === receipt.dispatchId
}

function sameRecoveryIdentity(left: ApplicationFillTerminalOnlyRecovery, right: ApplicationFillTerminalOnlyRecovery): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.fillTurnId === right.fillTurnId
    && left.rootTaskId === right.rootTaskId && left.receiptId === right.receiptId && left.receiptDigest === right.receiptDigest
    && left.applicationTaskId === right.applicationTaskId && left.approvalId === right.approvalId
    && left.wakeEventId === right.wakeEventId && left.wakeOutboxId === right.wakeOutboxId && left.dispatchId === right.dispatchId
}

function validRecoveryTransition(left: ApplicationFillTerminalOnlyRecovery, right: ApplicationFillTerminalOnlyRecovery): boolean {
  if (left.state === "armed" && right.state === "armed") return left.leaseOwnerId === null && right.leaseOwnerId === null
    && right.dispatchGeneration === left.dispatchGeneration + 2
    && right.turnLeaseVersion === left.turnLeaseVersion && right.turnRevision === left.turnRevision
    && right.recoveredLeaseVersion === null && right.recoveredTurnRevision === null
  if (left.state === "armed" && right.state === "claimed") return left.dispatchGeneration === right.dispatchGeneration
    && left.dispatchOwnerId === right.dispatchOwnerId && left.leaseOwnerId === null && right.leaseOwnerId === left.dispatchOwnerId
    && right.turnLeaseVersion === left.turnLeaseVersion + 1 && right.turnRevision === left.turnRevision + 1
    && right.recoveredLeaseVersion === null && right.recoveredTurnRevision === null
  if (left.state === "claimed" && right.state === "recovery_pending") return left.dispatchGeneration === right.dispatchGeneration
    && left.dispatchOwnerId === right.dispatchOwnerId && left.leaseOwnerId === right.leaseOwnerId
    && left.turnLeaseVersion === right.turnLeaseVersion && left.turnRevision === right.turnRevision
    && right.recoveredLeaseVersion === left.turnLeaseVersion + 1 && right.recoveredTurnRevision === left.turnRevision + 1
  if (left.state === "recovery_pending" && right.state === "armed") return left.recoveredLeaseVersion === right.turnLeaseVersion
    && left.recoveredTurnRevision === right.turnRevision && right.dispatchGeneration === left.dispatchGeneration + 2
    && right.leaseOwnerId === null && right.recoveredLeaseVersion === null && right.recoveredTurnRevision === null
  return left.state === "claimed" && right.state === "consumed" && left.dispatchGeneration === right.dispatchGeneration
    && left.dispatchOwnerId === right.dispatchOwnerId && left.leaseOwnerId === right.leaseOwnerId
    && left.turnLeaseVersion === right.turnLeaseVersion && left.turnRevision === right.turnRevision
    && right.recoveredLeaseVersion === null && right.recoveredTurnRevision === null
}

function recoveryRowIdentity(recovery: ApplicationFillTerminalOnlyRecovery) {
  return applicationFillTerminalOnlyRecoveryRowIdentity(recovery)
}

async function readReceipt(client: Client, fillTurnId: string): Promise<ApplicationFillTerminalOnlyReceipt | null> {
  const key = applicationFillTerminalOnlyReceiptKey(fillTurnId)
  const { rows } = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2`, [key])
  if (rows.length !== 1) return null
  const { publishedAt, attemptCount, lastError, ...row } = rows[0]!
  return publishedAt === null && attemptCount === 0 && lastError === null ? parseApplicationFillTerminalOnlyReceiptRow(row) : null
}

function receiptDigest(receipt: ApplicationFillTerminalOnlyReceipt): string {
  const ordered = [receipt.schemaVersion, receipt.userId, receipt.sessionId, receipt.fillTurnId, receipt.rootTaskId,
    receipt.applicationTaskId, receipt.jobId, receipt.approvalId, receipt.fillerTaskId, receipt.fillerAttemptCount,
    receipt.priorLeaseVersion, receipt.constraintHash, receipt.approvedTurnRevision, receipt.decisionEventId,
    receipt.wakeEventId, receipt.wakeOutboxId, receipt.dispatchId, receipt.dispatchGeneration]
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex")
}
