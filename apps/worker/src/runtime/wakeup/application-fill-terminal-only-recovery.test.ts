import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  applicationFillTerminalOnlyReceiptIdentity,
  applicationFillTerminalOnlyReceiptKey,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import type { TurnJobPayload, TurnLease } from "../turns/lease.js"
import { turnDispatchKey, TURN_DISPATCH_TOPIC } from "../turns/recovery-scanner-common.js"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
  applicationFillTerminalOnlyRecoveryKey,
  claimApplicationFillTerminalOnlyRecovery,
  compareAndSwapApplicationFillTerminalOnlyRecovery,
  markApplicationFillTerminalOnlyRecoveryPending,
  parseApplicationFillTerminalOnlyRecoveryRow,
  readApplicationFillTerminalOnlyRecovery,
  rearmApplicationFillTerminalOnlyRecovery,
  rearmPublishedApplicationFillTerminalOnlyRecovery,
  revalidateApplicationFillTerminalOnlyRecovery,
  stageApplicationFillTerminalOnlyRecovery,
  type ApplicationFillTerminalOnlyRecovery,
} from "./application-fill-terminal-only-recovery.js"

const receipt: ApplicationFillTerminalOnlyReceipt = Object.freeze({
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, userId: "user", sessionId: "session", fillTurnId: "fill",
  rootTaskId: "root", applicationTaskId: "application", jobId: "job", approvalId: "application-fill:application:fill",
  fillerTaskId: "filler", fillerAttemptCount: 1, priorLeaseVersion: 4, constraintHash: "a".repeat(64),
  approvedTurnRevision: 11, decisionEventId: "decision", wakeEventId: "wake", wakeOutboxId: "wake-outbox",
  dispatchId: "dispatch", dispatchGeneration: 3,
})
const receiptKey = applicationFillTerminalOnlyReceiptKey(receipt.fillTurnId)
const receiptIdentity = applicationFillTerminalOnlyReceiptIdentity(receipt)
const pendingReceipt = { ...receiptIdentity, payload: receipt, publishedAt: null, attemptCount: 0, lastError: null }
const wakePayload: TurnJobPayload = { turnId: receipt.fillTurnId, sessionId: receipt.sessionId, ownerId: "wakeup:wake" }
const lease = (ownerId: string, version: number): TurnLease => Object.freeze({ ...wakePayload, ownerId, userId: receipt.userId,
  leaseVersion: version, leaseStartedAt: new Date("2026-12-01T10:00:00Z"), leaseExpiresAt: new Date("2026-12-01T10:05:00Z") })

function digestReceipt(): string {
  const ordered = [receipt.schemaVersion, receipt.userId, receipt.sessionId, receipt.fillTurnId, receipt.rootTaskId,
    receipt.applicationTaskId, receipt.jobId, receipt.approvalId, receipt.fillerTaskId, receipt.fillerAttemptCount,
    receipt.priorLeaseVersion, receipt.constraintHash, receipt.approvedTurnRevision, receipt.decisionEventId,
    receipt.wakeEventId, receipt.wakeOutboxId, receipt.dispatchId, receipt.dispatchGeneration]
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex")
}

function recovery(state: ApplicationFillTerminalOnlyRecovery["state"], overrides: Partial<ApplicationFillTerminalOnlyRecovery> = {}) {
  const common = { schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA as typeof APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
    userId: receipt.userId, sessionId: receipt.sessionId,
    fillTurnId: receipt.fillTurnId, rootTaskId: receipt.rootTaskId, receiptId: receiptIdentity.id, receiptDigest: digestReceipt(),
    applicationTaskId: receipt.applicationTaskId, approvalId: receipt.approvalId, wakeEventId: receipt.wakeEventId,
    wakeOutboxId: receipt.wakeOutboxId, dispatchId: receipt.dispatchId }
  const armed: ApplicationFillTerminalOnlyRecovery = { ...common, state: "armed", dispatchOwnerId: wakePayload.ownerId,
    dispatchGeneration: 3, leaseOwnerId: null, turnLeaseVersion: 4, turnRevision: 12,
    recoveredLeaseVersion: null, recoveredTurnRevision: null }
  if (state === "armed") return Object.freeze({ ...armed, ...overrides })
  const claimed = Object.freeze({ ...armed, state: "claimed" as const, leaseOwnerId: wakePayload.ownerId,
    turnLeaseVersion: 5, turnRevision: 13 })
  if (state === "claimed") return Object.freeze({ ...claimed, ...overrides })
  const pending = Object.freeze({ ...claimed, state: "recovery_pending" as const, recoveredLeaseVersion: 6, recoveredTurnRevision: 14 })
  if (state === "recovery_pending") return Object.freeze({ ...pending, ...overrides })
  return Object.freeze({ ...claimed, state: "consumed" as const, ...overrides })
}

function outboxRow(value: ApplicationFillTerminalOnlyRecovery) {
  const key = applicationFillTerminalOnlyRecoveryKey(value.fillTurnId)
  return { id: `agent-${key}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC, aggregateId: value.sessionId,
    idempotencyKey: key, payload: value, publishedAt: null, attemptCount: 0, lastError: null }
}

function stateClient(initial?: ApplicationFillTerminalOnlyRecovery) {
  let current = initial
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (sql.startsWith("SELECT ") && sql.includes('FROM "agent_outbox"') && args[0] === applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId)) {
      return { rows: current ? [outboxRow(current)] : [] }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      current = JSON.parse(String(args[4])) as ApplicationFillTerminalOnlyRecovery
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "agent_outbox"') && args[4] === applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId)) {
      if (!current || !isDeepStrictEqual(JSON.parse(String(args[5])), current)) return { rows: [], rowCount: 0 }
      current = JSON.parse(String(args[0])) as ApplicationFillTerminalOnlyRecovery
      return { rows: [{ id: `agent-${applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId)}` }], rowCount: 1 }
    }
    throw new Error("unexpected recovery companion query")
  })
  return { query, client: { query } as unknown as Pick<PoolClient, "query">, current: () => current }
}

describe("terminal-only Fill recovery companion", () => {
  it("parses only its closed private outbox identity and versioned state", () => {
    const { publishedAt: _publishedAt, attemptCount: _attemptCount, lastError: _lastError, ...valid } = outboxRow(recovery("armed"))
    expect(parseApplicationFillTerminalOnlyRecoveryRow(valid)).toMatchObject({ state: "armed", dispatchGeneration: 3 })
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...valid, payload: { ...valid.payload, extra: true } })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...valid, id: "foreign" })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...valid, payload: { ...valid.payload, state: "claimed", leaseOwnerId: null } })).toBeNull()
    expect(parseApplicationFillTerminalOnlyRecoveryRow({ ...valid, payload: { ...valid.payload, state: "recovery_pending", recoveredLeaseVersion: 10 } })).toBeNull()
  })

  it("arms only the exact queued wake dispatch after the immutable receipt exists", async () => {
    let staged: ApplicationFillTerminalOnlyRecovery | undefined
    const expected = recovery("armed")
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes('FROM "agent_outbox"') && args[0] === receiptKey) return { rows: [pendingReceipt] }
      if (sql.includes('FROM "agent_turns" AS turn JOIN "agent_sessions"')) return { rows: [{ status: "queued", leaseOwnerId: null,
        leaseVersion: 4, revision: 12, dispatchId: receipt.dispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: receipt.sessionId,
        idempotencyKey: turnDispatchKey(receipt.fillTurnId), payload: wakePayload, publishedAt: null, attemptCount: 3, lastError: null }] }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) { staged = JSON.parse(String(args[4])) as ApplicationFillTerminalOnlyRecovery; return { rowCount: 1, rows: [] } }
      if (sql.includes('FROM "agent_outbox"') && args[0] === applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId))
        return { rows: staged ? [outboxRow(staged)] : [] }
      throw new Error("unexpected wake arm query")
    })
    await expect(stageApplicationFillTerminalOnlyRecovery({ query } as unknown as Pick<PoolClient, "query">, receipt)).resolves.toBe(true)
    expect(staged).toEqual(expected)
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it("keeps the first legacy claim exact, then recovers the same receipt through repeated lease generations", async () => {
    const fake = stateClient()
    const firstLease = lease(wakePayload.ownerId, 5)
    await expect(claimApplicationFillTerminalOnlyRecovery(fake.client, receipt, wakePayload, firstLease, 3, 13, true)).resolves.toBe(true)
    let current = fake.current()!
    expect(current).toMatchObject({ state: "claimed", dispatchGeneration: 3, turnLeaseVersion: 5, turnRevision: 13 })

    for (const [generation, nextOwner] of [[5, "recovery-A"], [7, "recovery-C"]] as const) {
      const pending = markApplicationFillTerminalOnlyRecoveryPending(current)
      expect(pending).not.toBeNull()
      await expect(compareAndSwapApplicationFillTerminalOnlyRecovery(fake.client, current, pending!)).resolves.toBe(true)
      const armed = rearmApplicationFillTerminalOnlyRecovery(pending!, { ...wakePayload, ownerId: nextOwner },
        pending!.recoveredLeaseVersion!, pending!.recoveredTurnRevision!)
      expect(armed?.dispatchGeneration).toBe(generation)
      expect(armed?.state).toBe("armed")
      await expect(compareAndSwapApplicationFillTerminalOnlyRecovery(fake.client, pending!, armed!)).resolves.toBe(true)
      const currentLease = lease(nextOwner, armed!.turnLeaseVersion + 1)
      await expect(claimApplicationFillTerminalOnlyRecovery(fake.client, receipt, currentLease, currentLease,
        generation, armed!.turnRevision + 1, false)).resolves.toBe(true)
      current = fake.current()!
      expect(await revalidateApplicationFillTerminalOnlyRecovery(fake.client, receipt, currentLease, generation, current.turnRevision)).toBe(true)
    }
  })

  it("rotates an armed generation by two only for the same queued coordinates", async () => {
    const fake = stateClient(recovery("armed"))
    const current = fake.current()!
    const payload = { ...wakePayload, ownerId: "recovery-C" }
    const next = rearmPublishedApplicationFillTerminalOnlyRecovery(current, payload, 4, 12)
    expect(next).toMatchObject({ state: "armed", dispatchGeneration: 5, dispatchOwnerId: "recovery-C",
      turnLeaseVersion: 4, turnRevision: 12 })
    expect(rearmPublishedApplicationFillTerminalOnlyRecovery(current, payload, 4, 13)).toBeNull()
    await expect(compareAndSwapApplicationFillTerminalOnlyRecovery(fake.client, current, next!)).resolves.toBe(true)
    expect(fake.current()).toEqual(next)
  })

  it("rejects missing-companion later generations, stale deliveries, changed receipt scope, and stale CAS", async () => {
    const absent = stateClient()
    await expect(claimApplicationFillTerminalOnlyRecovery(absent.client, receipt, { ...wakePayload, ownerId: "recovery-B" },
      lease("recovery-B", 7), 5, 15, false)).resolves.toBe(false)

    const fake = stateClient(recovery("claimed"))
    await expect(claimApplicationFillTerminalOnlyRecovery(fake.client, receipt, { ...wakePayload, ownerId: "old-owner" },
      lease("old-owner", 5), 3, 13, false)).resolves.toBe(false)
    await expect(claimApplicationFillTerminalOnlyRecovery(fake.client, { ...receipt, constraintHash: "b".repeat(64) }, wakePayload,
      lease(wakePayload.ownerId, 5), 3, 13, false)).resolves.toBe(false)
    const current = fake.current()!
    const pending = markApplicationFillTerminalOnlyRecoveryPending(current)!
    await expect(compareAndSwapApplicationFillTerminalOnlyRecovery(fake.client, current, pending)).resolves.toBe(true)
    await expect(compareAndSwapApplicationFillTerminalOnlyRecovery(fake.client, current, pending)).resolves.toBe(false)
  })
})
