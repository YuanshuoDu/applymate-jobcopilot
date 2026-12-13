import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  applicationFillTerminalOnlyReceiptIdentity,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import type { LeasePool, TurnJobPayload } from "./lease.js"
import { turnDispatchKey, TURN_DISPATCH_TOPIC } from "./recovery-scanner-common.js"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
  applicationFillTerminalOnlyRecoveryKey,
  type ApplicationFillTerminalOnlyRecovery,
} from "../wakeup/application-fill-terminal-only-recovery.js"
import { reclaimExpiredReviewedFillTurns, rearmReviewedFillRecoveryDispatch } from "./recovery-scanner-reviewed-fill.js"

const now = new Date("2026-12-01T10:05:00Z")
const receipt: ApplicationFillTerminalOnlyReceipt = Object.freeze({ schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  userId: "user", sessionId: "session", fillTurnId: "fill", rootTaskId: "root", applicationTaskId: "application", jobId: "job",
  approvalId: "application-fill:application:fill", fillerTaskId: "filler", fillerAttemptCount: 1, priorLeaseVersion: 4,
  constraintHash: "a".repeat(64), approvedTurnRevision: 11, decisionEventId: "decision", wakeEventId: "wake",
  wakeOutboxId: "wake-outbox", dispatchId: "dispatch", dispatchGeneration: 3 })
const receiptIdentity = applicationFillTerminalOnlyReceiptIdentity(receipt)
const receiptRow = { ...receiptIdentity, payload: receipt, publishedAt: null, attemptCount: 0, lastError: null }
const recoveryKey = applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId)
const wakePayload: TurnJobPayload = { turnId: receipt.fillTurnId, sessionId: receipt.sessionId, ownerId: "owner-B" }

function digestReceipt(): string {
  const ordered = [receipt.schemaVersion, receipt.userId, receipt.sessionId, receipt.fillTurnId, receipt.rootTaskId,
    receipt.applicationTaskId, receipt.jobId, receipt.approvalId, receipt.fillerTaskId, receipt.fillerAttemptCount,
    receipt.priorLeaseVersion, receipt.constraintHash, receipt.approvedTurnRevision, receipt.decisionEventId,
    receipt.wakeEventId, receipt.wakeOutboxId, receipt.dispatchId, receipt.dispatchGeneration]
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex")
}

function companion(state: ApplicationFillTerminalOnlyRecovery["state"]): ApplicationFillTerminalOnlyRecovery {
  const claimed = Object.freeze({ schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA, state: "claimed" as const, userId: receipt.userId,
    sessionId: receipt.sessionId, fillTurnId: receipt.fillTurnId, rootTaskId: receipt.rootTaskId,
    receiptId: receiptIdentity.id, receiptDigest: digestReceipt(), applicationTaskId: receipt.applicationTaskId,
    approvalId: receipt.approvalId, wakeEventId: receipt.wakeEventId, wakeOutboxId: receipt.wakeOutboxId,
    dispatchId: receipt.dispatchId, dispatchOwnerId: wakePayload.ownerId, dispatchGeneration: 3, leaseOwnerId: wakePayload.ownerId,
    turnLeaseVersion: 5, turnRevision: 13, recoveredLeaseVersion: null, recoveredTurnRevision: null })
  if (state === "claimed") return claimed
  if (state === "armed") return Object.freeze({ ...claimed, state, leaseOwnerId: null, turnLeaseVersion: 4, turnRevision: 12 })
  if (state === "recovery_pending") return Object.freeze({ ...claimed, state, recoveredLeaseVersion: 6, recoveredTurnRevision: 14 })
  return Object.freeze({ ...claimed, state })
}

function recoveryRow(value: ApplicationFillTerminalOnlyRecovery) {
  return { id: `agent-${recoveryKey}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC, aggregateId: receipt.sessionId,
    idempotencyKey: recoveryKey, payload: value, publishedAt: null, attemptCount: 0, lastError: null }
}

function scannerHarness(options: { stop?: boolean; wrongDispatch?: boolean; conflictCAS?: boolean } = {}) {
  let current = companion("claimed")
  const dispatch = { id: receipt.dispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: receipt.sessionId,
    idempotencyKey: turnDispatchKey(receipt.fillTurnId), payload: wakePayload, publishedAt: new Date("2026-12-01T10:00:00Z"),
    attemptCount: 4, lastError: null }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 }
    if (sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "77" }] }
    if (sql.includes("AS transaction_id")) return { rows: [{ transaction_id: "77" }] }
    if (sql.includes("set_config")) return { rows: [] }
    if (sql.includes('SELECT turn."id" AS "turnId"')) return { rows: [{ turnId: receipt.fillTurnId, sessionId: receipt.sessionId, userId: receipt.userId }] }
    if (sql.includes('SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"')
      && args[0] === receiptIdentity.idempotencyKey) return { rows: [receiptRow] }
    if (sql.includes('SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"')
      && args[0] === recoveryKey) return { rows: [recoveryRow(current)] }
    if (sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")) return { rows: [{ id: receipt.sessionId }] }
    if (sql.includes('FROM "agent_turns" AS turn WHERE') && sql.includes("FOR UPDATE")) return { rows: [{ id: receipt.fillTurnId,
      sessionId: receipt.sessionId, userId: receipt.userId, rootTaskId: receipt.rootTaskId, status: "in_progress", source: "user",
      executionMode: "canonical_task_graph", leaseOwnerId: wakePayload.ownerId, leaseVersion: 5, revision: 13,
      leaseStartedAt: new Date("2026-12-01T09:55:00Z"), leaseExpiresAt: new Date("2026-12-01T10:00:00Z") }] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: receipt.rootTaskId, status: "waiting_for_user", attemptCount: 1,
      leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, closedAt: null, nextAttemptAt: null, failureReason: null }] }
    if (sql.includes('FROM "application_tasks"')) return { rows: [{ id: receipt.applicationTaskId }] }
    if (sql.includes('FROM "submission_attempt"') || sql.startsWith('SELECT "id" FROM "agent_outbox"') && sql.includes('"idempotencyKey"=$2')) return { rows: [] }
    if (sql.startsWith('SELECT 1 FROM "agent_events"')) return { rows: [] }
    if (sql.startsWith('SELECT 1 FROM "agent_outbox"')) return { rows: options.stop ? [{ id: "stop" }] : [] }
    if (sql.includes('FROM "agent_outbox" WHERE "id"=$1') && sql.includes("FOR UPDATE"))
      return { rows: [{ ...dispatch, payload: options.wrongDispatch ? { ...wakePayload, ownerId: "stale-owner" } : dispatch.payload }] }
    if (sql.includes('UPDATE "agent_turns" AS turn SET')) return { rows: [{ id: receipt.fillTurnId, sessionId: receipt.sessionId, leaseVersion: 6 }], rowCount: 1 }
    if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === recoveryKey) {
      if (options.conflictCAS) return { rows: [], rowCount: 0 }
      if (!isDeepStrictEqual(JSON.parse(String(args[5])), current)) return { rows: [], rowCount: 0 }
      current = JSON.parse(String(args[0])) as ApplicationFillTerminalOnlyRecovery
      return { rows: [{ id: `agent-${recoveryKey}` }], rowCount: 1 }
    }
    throw new Error(`unexpected scanner SQL: ${sql.slice(0, 60)}`)
  })
  const client = { query, release: vi.fn() }
  const pool = { connect: vi.fn().mockResolvedValue(client) }
  return { query, client: client as unknown as Pick<PoolClient, "query">, pool: pool as unknown as LeasePool, state: () => current }
}

describe("terminal-only Fill recovery scanner", () => {
  it("reclaims only the exact expired owner lease and records recovery_pending atomically", async () => {
    const fake = scannerHarness()
    await expect(reclaimExpiredReviewedFillTurns(fake.pool, now, 1)).resolves.toEqual([
      { turnId: receipt.fillTurnId, sessionId: receipt.sessionId, previousLeaseVersion: 5 },
    ])
    expect(fake.state()).toMatchObject({ state: "recovery_pending", turnLeaseVersion: 5, turnRevision: 13,
      recoveredLeaseVersion: 6, recoveredTurnRevision: 14, dispatchGeneration: 3 })
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"') && String(sql).includes('"leaseVersion"="leaseVersion"+1'))).toBe(true)
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"') && sql.includes('"payload"=$1::jsonb'))).toBe(true)
    expect(fake.query.mock.calls.filter(([sql]) => sql === "BEGIN")).toHaveLength(2)
    expect(fake.query.mock.calls.filter(([sql]) => sql.includes("set_config('app.user_id'"))).toHaveLength(1)
  })

  it.each([{ label: "a Stop receipt", options: { stop: true } }, { label: "a mismatched persisted dispatch", options: { wrongDispatch: true } }])
    ("does not reclaim when $label is present", async ({ options }) => {
      const fake = scannerHarness(options)
      await expect(reclaimExpiredReviewedFillTurns(fake.pool, now, 1)).resolves.toEqual([])
      expect(fake.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
      expect(fake.state().state).toBe("claimed")
    })

  it("rolls back only a candidate whose companion CAS loses after the Turn update", async () => {
    const fake = scannerHarness({ conflictCAS: true })
    await expect(reclaimExpiredReviewedFillTurns(fake.pool, now, 1)).resolves.toEqual([])
    expect(fake.state().state).toBe("claimed")
    expect(fake.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns" AS turn SET'))).toBe(true)
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"') && String(sql).includes('"payload"=$1::jsonb'))).toBe(true)
    expect(fake.query.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(1)
  })

  it("re-arms the same dispatch row from exact recovery_pending coordinates after a process cut", async () => {
    let current = companion("recovery_pending")
    const previousPayload = { ...wakePayload }
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes('SELECT "status","leaseOwnerId","leaseVersion","revision","userId","rootTaskId"')) return { rows: [{
        status: "queued", leaseOwnerId: null, leaseVersion: 6, revision: 14, userId: receipt.userId, rootTaskId: receipt.rootTaskId }] }
      if (sql.includes('FROM "agent_outbox"') && args[0] === recoveryKey) return { rows: [recoveryRow(current)] }
      if (sql.includes('FROM "agent_outbox" WHERE "id"=$1') && sql.includes("FOR UPDATE")) return { rows: [{
        id: receipt.dispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: receipt.sessionId, idempotencyKey: turnDispatchKey(receipt.fillTurnId),
        payload: previousPayload, publishedAt: new Date("2026-12-01T10:00:00Z"), attemptCount: 4, lastError: null }] }
      if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === turnDispatchKey(receipt.fillTurnId)) {
        expect(args[1]).toBe(receipt.dispatchId)
        expect(args[6]).toBe(4)
        return { rows: [{ id: receipt.dispatchId }], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === recoveryKey) {
        current = JSON.parse(String(args[0])) as ApplicationFillTerminalOnlyRecovery
        return { rows: [{ id: `agent-${recoveryKey}` }], rowCount: 1 }
      }
      throw new Error(`unexpected rearm SQL: ${sql.slice(0, 60)}`)
    })
    const repaired: TurnJobPayload = { ...wakePayload, ownerId: "recovery-C" }
    await expect(rearmReviewedFillRecoveryDispatch({ query } as unknown as Pick<PoolClient, "query">, receipt, repaired,
      { attemptCount: 4, publishedAt: new Date("2026-12-01T10:00:00Z") })).resolves.toBe(true)
    expect(current).toMatchObject({ state: "armed", dispatchId: receipt.dispatchId, dispatchGeneration: 5,
      dispatchOwnerId: "recovery-C", turnLeaseVersion: 6, turnRevision: 14 })
  })

  it("re-arms an exact armed generation after its published Bull job disappears", async () => {
    let current = companion("armed")
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes('SELECT "status","leaseOwnerId","leaseVersion","revision","userId","rootTaskId"')) return { rows: [{
        status: "queued", leaseOwnerId: null, leaseVersion: 4, revision: 12, userId: receipt.userId, rootTaskId: receipt.rootTaskId }] }
      if (sql.includes('FROM "agent_outbox"') && args[0] === recoveryKey) return { rows: [recoveryRow(current)] }
      if (sql.includes('FROM "agent_outbox" WHERE "id"=$1') && sql.includes("FOR UPDATE")) return { rows: [{
        id: receipt.dispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: receipt.sessionId, idempotencyKey: turnDispatchKey(receipt.fillTurnId),
        payload: wakePayload, publishedAt: new Date("2026-12-01T10:00:00Z"), attemptCount: 4, lastError: null }] }
      if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === turnDispatchKey(receipt.fillTurnId)) {
        expect(args[1]).toBe(receipt.dispatchId)
        expect(args[6]).toBe(4)
        return { rows: [{ id: receipt.dispatchId }], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === recoveryKey) {
        current = JSON.parse(String(args[0])) as ApplicationFillTerminalOnlyRecovery
        return { rows: [{ id: `agent-${recoveryKey}` }], rowCount: 1 }
      }
      throw new Error(`unexpected armed rearm SQL: ${sql.slice(0, 60)}`)
    })
    const repaired: TurnJobPayload = { ...wakePayload, ownerId: "recovery-C" }
    await expect(rearmReviewedFillRecoveryDispatch({ query } as unknown as Pick<PoolClient, "query">, receipt, repaired,
      { attemptCount: 4, publishedAt: new Date("2026-12-01T10:00:00Z") })).resolves.toBe(true)
    expect(current).toMatchObject({ state: "armed", dispatchGeneration: 5, dispatchOwnerId: "recovery-C",
      turnLeaseVersion: 4, turnRevision: 12 })
  })
})
