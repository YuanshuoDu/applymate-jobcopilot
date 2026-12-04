import { isDeepStrictEqual } from "node:util"
import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { TurnJobPayload } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey } from "./recovery-scanner-common.js"
import {
  ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA,
  ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC,
  activeReviewedFillDispatchLinkKey,
  activeReviewedFillRecoveryOwner,
  isActiveReviewedFillRecoveryOwner,
  armActiveReviewedFillDispatchLink,
  readActiveReviewedFillDispatchLinkForClaim,
  type ActiveReviewedFillDispatchLink,
  type ActiveReviewedFillReclaimBasis,
} from "./active-reviewed-fill-dispatch-link.js"

it("treats the entire reserved prefix as a routing hint, including malformed suffixes", () => {
  expect(isActiveReviewedFillRecoveryOwner(activeReviewedFillRecoveryOwner("reclaim"))).toBe(true)
  expect(isActiveReviewedFillRecoveryOwner("active-reviewed-fill-recovery:")).toBe(true)
  expect(isActiveReviewedFillRecoveryOwner("active-reviewed-fill-recovery:bad:")).toBe(true)
  expect(isActiveReviewedFillRecoveryOwner("active-reviewed-fill-recovery")).toBe(false)
  expect(isActiveReviewedFillRecoveryOwner("other:active-reviewed-fill-recovery:reclaim")).toBe(false)
})

const publishedAt = new Date("2026-12-03T10:00:00.000Z")
const basis: ActiveReviewedFillReclaimBasis = Object.freeze({
  outboxId: "agent-reclaim-physical-4f2c",
  idempotencyKey: "active-reviewed-fill-reclaim:v1:turn-1:5:execution-1",
  receipt: Object.freeze({
    schemaVersion: "agent-harness.v2.active-reviewed-fill-reclaim.v1",
    userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", turnOwnerId: "worker-old",
    queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
    queuedLeaseVersion: 6, queuedRevision: 20,
    priorDispatchId: "dispatch-physical-1", priorDispatchKey: turnDispatchKey("turn-1"),
    priorDispatchOwnerId: "worker-old", priorDispatchAttemptCount: 11,
    priorDispatchPublishedAt: publishedAt.toISOString(), executionId: "execution-1",
  }),
})
const oldPayload: TurnJobPayload = { turnId: basis.receipt.turnId, sessionId: basis.receipt.sessionId, ownerId: "worker-old" }

function priorRow(overrides: Record<string, unknown> = {}) {
  return { id: basis.receipt.priorDispatchId, topic: TURN_DISPATCH_TOPIC, aggregateId: basis.receipt.sessionId,
    idempotencyKey: basis.receipt.priorDispatchKey, payload: oldPayload, publishedAt, attemptCount: 11, lastError: null, ...overrides }
}

function privateRow(link: ActiveReviewedFillDispatchLink, overrides: Record<string, unknown> = {}) {
  const key = activeReviewedFillDispatchLinkKey(basis.outboxId)
  return { id: "agent-" + key, topic: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC, aggregateId: basis.receipt.sessionId,
    idempotencyKey: key, payload: link, publishedAt: null, attemptCount: 0, lastError: null, ...overrides }
}

function harness(options: {
  receiptRows?: Record<string, unknown>[]
  dispatchRows?: Record<string, unknown>[]
  existing?: Record<string, unknown>[]
  turn?: Record<string, unknown>
  session?: Record<string, unknown>
  returnedGeneration?: number
  malformedReadback?: boolean
} = {}) {
  const state: {
    receiptRows: Record<string, unknown>[]
    dispatchRows: Record<string, unknown>[]
    privateRows: Record<string, unknown>[]
    session: Record<string, unknown>
    turn: Record<string, unknown>
  } = {
    receiptRows: options.receiptRows ?? [{ id: basis.outboxId, topic: "agent.reviewed-fill.active-reclaim.v1",
      aggregateId: basis.receipt.sessionId, idempotencyKey: basis.idempotencyKey, payload: basis.receipt,
      publishedAt: null, attemptCount: 0, lastError: null }],
    dispatchRows: options.dispatchRows ?? [priorRow()],
    privateRows: options.existing ?? [] as Record<string, unknown>[],
    session: options.session ?? { id: basis.receipt.sessionId, userId: basis.receipt.userId, status: "running" },
    turn: options.turn ?? { id: basis.receipt.turnId, sessionId: basis.receipt.sessionId, userId: basis.receipt.userId,
      rootTaskId: basis.receipt.rootTaskId, status: "queued", source: "user", executionMode: "canonical_task_graph",
      leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 6, revision: 20, completedAt: null },
  }
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [{ transaction_id: "88" }], rowCount: 1 }
    if (sql.includes("pg_current_xact_id()::text AS transaction_id")) return { rows: [{ transaction_id: "88" }], rowCount: 1 }
    if (sql.startsWith("SELECT set_config")) return { rows: [{ set_config: basis.receipt.userId }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")) return { rows: [state.session], rowCount: 1 }
    if (sql.includes('FROM "agent_turns" WHERE') && sql.includes("FOR UPDATE")) return { rows: [state.turn], rowCount: 1 }
    if (sql.includes('FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2') && params[0] === basis.idempotencyKey)
      return { rows: state.receiptRows.slice(0, 2), rowCount: state.receiptRows.length }
    if (sql.includes('FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE') && params[0] === activeReviewedFillDispatchLinkKey(basis.outboxId)) {
      if (options.malformedReadback && state.privateRows[0]) {
        return { rows: [{ ...state.privateRows[0], topic: "agent.turn.dispatch" }], rowCount: 1 }
      }
      return { rows: state.privateRows.slice(0, 2), rowCount: state.privateRows.length }
    }

    if (sql.includes('FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2 FOR UPDATE') && params[0] === basis.receipt.priorDispatchKey)
      return { rows: state.dispatchRows.slice(0, 2), rowCount: state.dispatchRows.length }
    if (sql.startsWith('UPDATE "agent_outbox"') && sql.includes('RETURNING "id","attemptCount"')) {
      const row = state.dispatchRows[0]
      if (!row || row.id !== params[1] || row.attemptCount !== params[6] || !isDeepStrictEqual(row.payload, JSON.parse(String(params[5])))) {
        return { rows: [], rowCount: 0 }
      }
      const next = { ...row, payload: JSON.parse(String(params[0])), publishedAt: null, lastError: null,
        attemptCount: options.returnedGeneration ?? Number(row.attemptCount) + 1 }
      state.dispatchRows = [next]
      return { rows: [{ id: row.id, attemptCount: next.attemptCount }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      if (state.privateRows.length === 0) state.privateRows = [privateRow(JSON.parse(String(params[4])) as ActiveReviewedFillDispatchLink)]
      return { rows: [], rowCount: 1 }
    }

    throw new Error("unexpected SQL: " + sql.slice(0, 80))
  })
  const client = { query, release: vi.fn() } as unknown as PoolClient
  return { client, query, state }
}

function transaction<T>(fake: ReturnType<typeof harness>, work: () => Promise<T>): Promise<T> {
  const before = structuredClone(fake.state)
  return work().then(value => value, error => {
    Object.assign(fake.state, before)
    throw error
  })
}

describe("active reviewed Fill dispatch link", () => {
  it("keeps the companion topic outside the ordinary Turn dispatch allowlist", () => {
    expect(ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC).not.toBe(TURN_DISPATCH_TOPIC)
  })

  it("rejects a reclaim key outside the exact Turn namespace before querying", async () => {
    const fake = harness()
    await expect(armActiveReviewedFillDispatchLink(fake.client, { ...basis, idempotencyKey: "foreign-key" })).resolves.toBeNull()
    expect(fake.query).not.toHaveBeenCalled()
  })

  it("binds the exact immutable reclaim and current queued Turn to the DB-returned generation", async () => {
    const fake = harness()
    const result = await armActiveReviewedFillDispatchLink(fake.client, basis)
    expect(result).toMatchObject({
      schemaVersion: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_SCHEMA, state: "armed",
      reclaimOutboxId: basis.outboxId, reclaimIdempotencyKey: basis.idempotencyKey,
      userId: basis.receipt.userId, sessionId: basis.receipt.sessionId, turnId: basis.receipt.turnId,
      rootTaskId: basis.receipt.rootTaskId, queuedLeaseVersion: 6, queuedRevision: 20,
      dispatchId: basis.receipt.priorDispatchId, dispatchKey: basis.receipt.priorDispatchKey,
      dispatchOwnerId: activeReviewedFillRecoveryOwner(basis.outboxId), dispatchGeneration: 12,
    })
    expect(fake.state.dispatchRows[0]).toMatchObject({
      payload: { ...oldPayload, ownerId: activeReviewedFillRecoveryOwner(basis.outboxId) }, attemptCount: 12,
      publishedAt: null, lastError: null,
    })
    expect(fake.state.privateRows).toHaveLength(1)
    expect(fake.state.privateRows[0]).toMatchObject({ topic: ACTIVE_REVIEWED_FILL_DISPATCH_LINK_TOPIC,
      idempotencyKey: activeReviewedFillDispatchLinkKey(basis.outboxId), publishedAt: null, attemptCount: 0 })
    expect(fake.query.mock.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")))
      .toBeLessThan(fake.query.mock.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns" WHERE') && sql.includes("FOR UPDATE")))
    const update = fake.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))!
    expect(update[0]).toContain('AND "payload"=$6::jsonb AND "attemptCount"=$7 AND "publishedAt"=$8 AND "lastError" IS NULL')
    expect(update[1]?.[6]).toBe(basis.receipt.priorDispatchAttemptCount)
  })

  it("reads only the exact closed companion for the nominated immutable reclaim", async () => {
    const fake = harness()
    const armed = await armActiveReviewedFillDispatchLink(fake.client, basis)
    await expect(readActiveReviewedFillDispatchLinkForClaim(fake.client, basis)).resolves.toEqual(armed)

    const drifted = { ...basis, receipt: { ...basis.receipt, queuedRevision: basis.receipt.queuedRevision + 1 } }
    await expect(readActiveReviewedFillDispatchLinkForClaim(fake.client, drifted)).resolves.toBeNull()

    fake.state.privateRows[0] = { ...fake.state.privateRows[0], payload: { ...armed, extra: true } }
    await expect(readActiveReviewedFillDispatchLinkForClaim(fake.client, basis)).resolves.toBeNull()
  })

  it("reuses the same immutable owner and generation after scanner restart or lost publish acknowledgement", async () => {
    const fake = harness()
    const first = await armActiveReviewedFillDispatchLink(fake.client, basis)
    const updateCount = fake.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE "agent_outbox"')).length
    const second = await armActiveReviewedFillDispatchLink(fake.client, basis)
    expect(second).toEqual(first)
    expect(second?.dispatchOwnerId).toBe(activeReviewedFillRecoveryOwner(basis.outboxId))
    expect(fake.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toHaveLength(updateCount)

    const acked = harness()
    const armed = await armActiveReviewedFillDispatchLink(acked.client, basis)
    acked.state.dispatchRows[0] = { ...acked.state.dispatchRows[0], attemptCount: armed!.dispatchGeneration + 1,
      publishedAt: new Date("2026-12-03T10:01:00.000Z") }
    await expect(armActiveReviewedFillDispatchLink(acked.client, basis)).resolves.toEqual(armed)
    expect(acked.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(true)
  })

  it.each([
    ["missing reclaim", { receiptRows: [] }],
    ["duplicate reclaim", { receiptRows: [{}, {}] }],
    ["foreign dispatch row", { dispatchRows: [priorRow({ id: "new-physical-row" })] }],
    ["changed dispatch owner", { dispatchRows: [priorRow({ payload: { ...oldPayload, ownerId: "worker-new" } })] }],
    ["changed generation", { dispatchRows: [priorRow({ attemptCount: 12 })] }],
    ["changed acknowledgment", { dispatchRows: [priorRow({ publishedAt: new Date("2026-12-03T10:00:01.000Z") })] }],
    ["duplicate dispatch", { dispatchRows: [priorRow(), priorRow({ id: "duplicate" })] }],
    ["null execution mode", { turn: { id: basis.receipt.turnId, sessionId: basis.receipt.sessionId, userId: basis.receipt.userId,
      rootTaskId: basis.receipt.rootTaskId, status: "queued", source: "user", executionMode: null,
      leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 6, revision: 20, completedAt: null } }],
    ["stale queued lease version", { turn: { id: basis.receipt.turnId, sessionId: basis.receipt.sessionId, userId: basis.receipt.userId,
      rootTaskId: basis.receipt.rootTaskId, status: "queued", source: "user", executionMode: "canonical_task_graph",
      leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 7, revision: 20, completedAt: null } }],
  ])("fails closed for %s before it arms a companion", async (_label, options) => {
    const fake = harness(options)
    await expect(armActiveReviewedFillDispatchLink(fake.client, basis)).resolves.toBeNull()
    expect(fake.state.privateRows).toHaveLength(0)
    expect(fake.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("rolls back the dispatch update if companion readback is ambiguous", async () => {
    const fake = harness({ malformedReadback: true })
    await expect(transaction(fake, () => armActiveReviewedFillDispatchLink(fake.client, basis)))
      .rejects.toThrow("active_reviewed_fill_dispatch_link_write_ambiguous")
    expect(fake.state.dispatchRows).toEqual([priorRow()])
    expect(fake.state.privateRows).toHaveLength(0)
  })

  it("does not accept an unlinked later generation as an implicit queue-repair proof", async () => {
    const fake = harness()
    const link = await armActiveReviewedFillDispatchLink(fake.client, basis)
    fake.state.dispatchRows[0] = { ...fake.state.dispatchRows[0], payload: { ...oldPayload, ownerId: "newer-owner" },
      attemptCount: link!.dispatchGeneration + 2, publishedAt: null }
    await expect(armActiveReviewedFillDispatchLink(fake.client, basis)).resolves.toBeNull()
    expect(fake.state.dispatchRows[0]?.attemptCount).toBe(link!.dispatchGeneration + 2)
  })
})
