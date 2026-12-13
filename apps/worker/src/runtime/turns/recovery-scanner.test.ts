import { beforeEach, describe, expect, it, vi } from "vitest"

const sessionControlRecovery = vi.hoisted(() => ({ run: vi.fn() }))

vi.mock("ioredis", () => ({ Redis: vi.fn().mockImplementation(() => ({ disconnect: vi.fn() })) }))
vi.mock("../session-control/pause-recovery.js", () => ({ reconcilePendingSessionControls: sessionControlRecovery.run }))

import { dispatchPendingTurnOutbox, persistTurnDispatch, reclaimExpiredTurns, repairLegacyTurnDispatchAggregates, recoverTurnQueue, turnJobId } from "./recovery-scanner.js"
import { markTurnDispatchClaimed } from "./turn-queue.js"
import * as delivery from "./recovery-scanner-delivery.js"
import * as publishedRedrive from "./active-reviewed-fill-published-redrive.js"
import * as recoveryStorage from "./recovery-scanner-storage.js"

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function deliveryFixtureResponse(sql: string) {
  if (sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0, command: sql }
  if (sql.startsWith('SELECT "userId" FROM "agent_sessions"')) return { rows: [{ userId: "user_1" }], rowCount: 1 }
  if (sql.includes("AS active") && sql.includes("active-reviewed-fill-dispatch-link:v1:")) return { rows: [{ active: false }], rowCount: 1 }
  if (sql.includes("AS reclaim") && sql.includes("AS captured") && sql.includes("AS linked")) {
    return { rows: [{ reclaim: false, captured: false, linked: false }], rowCount: 1 }
  }
  return undefined
}

function deliveryTurn(value: unknown) {
  return { sessionId: "session_1", userId: "user_1", rootTaskId: "root_1", source: "user", executionMode: "canonical_task_graph",
    status: "queued", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 1, revision: 1,
    completedAt: null, error: null, ...record(value) }
}

function matchingLegacyRows(rows: unknown[]): unknown[] {
  return rows.flatMap((value) => {
    const row = record(value)
    const payload = record(row?.payload)
    const id = row?.id
    const aggregateId = row?.aggregateId
    const topic = row?.topic
    const idempotencyKey = row?.idempotencyKey
    const turnId = payload?.turnId
    const sessionId = payload?.sessionId
    if (typeof id !== "string" || aggregateId !== turnId || topic !== "agent.turn.dispatch" || idempotencyKey !== `turn-dispatch:${String(turnId)}` || turnId !== "turn_1" || sessionId !== "session_1") return []
    return [{ id, turnId, sessionId }]
  })
}

function pool(rows: unknown[] = [], sessionStatus: string | null = "running", queuedRows: unknown[] = [], legacyRows: unknown[] = [], lineageRows: readonly unknown[] = [{ id: "turn_1" }]) {
  const calls: Array<[string, unknown[]?]> = []
  const open = sessionStatus !== null && !["aborted", "archived"].includes(sessionStatus)
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const deliveryResponse = deliveryFixtureResponse(sql)
      if (deliveryResponse) return deliveryResponse
      calls.push([sql, params])
      if (sql.includes("JOIN LATERAL")) return { rows: [], rowCount: 0 }
      if (sql.includes("WITH stale")) return open ? { rows: [{ id: "turn_1", sessionId: "session_1", userId: "user_1",
        rootTaskId: null, source: "user", executionMode: null, leaseOwnerId: "owner_1", leaseVersion: 8,
        leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:00:00.000Z"),
        revision: 0, updatedAt: new Date("2026-09-01T00:00:00.000Z"), scanUpdatedAt: "2026-09-01T00:00:00.000", hasReviewedGenerationCandidate: false,
        ordinaryTurnId: "turn_1", ordinarySessionId: "session_1", queuedLeaseVersion: 9, queuedRevision: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.includes("WITH candidates AS")) {
        const candidates = matchingLegacyRows(legacyRows)
        return open ? { rows: candidates, rowCount: candidates.length } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_outbox" AS receipt') && sql.includes('JOIN "agent_outbox" AS recovery')) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT TRUE AS "privateCompletion" FROM "agent_outbox" WHERE "idempotencyKey" IN ($1, $2) LIMIT 1')) {
        if (typeof params?.[0] !== "string" || !params[0].startsWith("reviewed-fill-terminal-only:")
          || typeof params[1] !== "string" || !params[1].startsWith("reviewed-fill-terminal-only-recovery:")) {
          throw new Error("Unexpected private completion scope in recovery scanner fixture")
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"')
        && sql.includes('WHERE "idempotencyKey"=$1 LIMIT 2')
        && typeof params?.[0] === "string"
        && (params[0].startsWith("reviewed-fill-terminal-only:") || params[0].startsWith("reviewed-fill-terminal-only-recovery:"))) {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "agent_outbox"') && sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')
        && sql.includes('RETURNING "id"')) return { rows: [{ id: params?.[0] }], rowCount: 1 }
      if (sql.includes('WHERE turn."id" = $1') && sql.includes("FOR UPDATE OF turn, session")) return { rows: lineageRows, rowCount: lineageRows.length }
      if (sql.includes('WHERE turn."id" = $1') && sql.includes("FOR UPDATE OF turn, turnSession")) return { rows: lineageRows.map(deliveryTurn), rowCount: lineageRows.length }
      if (sql.includes('FROM "agent_turns" AS turn')) return open ? { rows: queuedRows, rowCount: queuedRows.length } : { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('SELECT')) return open ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_sessions"')) return open ? { rows: [{ id: "session_1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_turns"')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, client, calls }
}

function prepareUnprovenReviewedCandidate(fake: ReturnType<typeof pool>) {
  const original = fake.client.query.getMockImplementation()
  if (!original) throw new Error("Recovery scanner fixture query is unavailable")
  fake.client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes("WITH stale")) return { rows: [{ id: "turn_1", userId: "user_1", sessionId: "session_1",
      sessionUserId: "user_1", sessionStatus: "running", rootTaskId: "root_1", source: "user",
      executionMode: "canonical_task_graph", leaseOwnerId: "owner_1", leaseVersion: 8,
      leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:00:00.000Z"),
      revision: 0, updatedAt: new Date("2026-09-01T00:00:00.000Z"), scanUpdatedAt: "2026-09-01T00:00:00.000", hasReviewedGenerationCandidate: true,
      ordinaryTurnId: null, ordinarySessionId: null, queuedLeaseVersion: null, queuedRevision: null }], rowCount: 1 }
    if (sql.startsWith('UPDATE "agent_turns" AS turn')) return { rows: [{ id: "turn_1", sessionId: "session_1",
      queuedLeaseVersion: 9, queuedRevision: 1 }], rowCount: 1 }
    return original(sql, params)
  })
}

describe("Turn recovery scanner", () => {
  beforeEach(() => {
    sessionControlRecovery.run.mockReset().mockResolvedValue({ scanned: 0, reconciled: 0, failed: 0 })
  })

  it("includes pause and resume reconciliation in each root recovery pass", async () => {
    const fake = pool()

    await expect(recoverTurnQueue(fake.pool, { add: vi.fn() }, "owner_1")).resolves.toMatchObject({ reclaimed: 1 })

    expect(sessionControlRecovery.run).toHaveBeenCalledWith(fake.pool)
  })

  it("keeps normal turn recovery running when session-control scan fails", async () => {
    const fake = pool()
    const error = new Error("pause scan unavailable")
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    sessionControlRecovery.run.mockReset().mockRejectedValueOnce(error)

    await expect(recoverTurnQueue(fake.pool, { add: vi.fn() }, "owner_1")).resolves.toMatchObject({ reclaimed: 1 })

    expect(log).toHaveBeenCalledWith("[turn-recovery] session control scan failed:", error)
    log.mockRestore()
  })

  it("rejects an invalid dispatch batch size before touching the database", async () => {
    const fake = pool()
    await expect(dispatchPendingTurnOutbox(fake.pool, { add: vi.fn() }, 0)).rejects.toThrow("Turn dispatch limit must be positive")
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("reclaims only stale in-progress rows and increments their fence", async () => {
    const fake = pool([{ id: "turn_1", sessionId: "session_1", leaseVersion: 9 }])
    const result = await reclaimExpiredTurns(fake.pool, new Date("2026-09-01T00:00:00.000Z"), 50)
    expect(result).toEqual([{ turnId: "turn_1", sessionId: "session_1", previousLeaseVersion: 8 }])
    const sql = fake.calls.find(([text]) => text.includes("WITH stale"))?.[0] ?? ""
    expect(sql).toContain("status\" = 'in_progress'")
    expect(sql).toMatch(/ORDER BY turn\."updatedAt" ASC, turn\."id" ASC\s+LIMIT \$2 FOR UPDATE OF turn, session SKIP LOCKED/)
    expect(sql).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
    expect(sql).not.toContain('controlGate')
    expect(sql.match(/session\."status" NOT IN/g)?.length).toBeGreaterThanOrEqual(2)
  })

  it("does not reclaim a captured reviewed-submit origin without its exact receipt proof", async () => {
    const fake = pool()
    prepareUnprovenReviewedCandidate(fake)

    await expect(reclaimExpiredTurns(fake.pool, new Date("2026-09-01T00:00:00.000Z"), 50)).resolves.toEqual([])
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"')
      && sql.includes("active-reviewed-fill-reclaim"))).toBe(false)
  })

  it("does not run queue dispatch when an active reviewed-fill receipt is unavailable", async () => {
    const fake = pool()
    prepareUnprovenReviewedCandidate(fake)
    const queue = { add: vi.fn() }

    await expect(recoverTurnQueue(fake.pool, queue, "generic-owner", new Date("2026-09-01T00:00:00.000Z")))
      .resolves.toMatchObject({ reclaimed: 0 })

    expect(fake.calls.some(([sql]) => sql === "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"') && sql.includes("turn-dispatch:turn_1"))).toBe(false)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_outbox"') && sql.includes("turn-dispatch:turn_1"))).toBe(false)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it("runs bounded active nominations only with the explicit private scanner option", async () => {
    const disabled = pool()
    await recoverTurnQueue(disabled.pool, { add: vi.fn() }, "owner", new Date("2026-09-01T00:00:00.000Z"))
    expect(disabled.calls.some(([sql]) => sql.includes('FROM "agent_outbox" AS reclaim'))).toBe(false)

    const enabled = pool()
    await recoverTurnQueue(enabled.pool, { add: vi.fn() }, "owner", new Date("2026-09-01T00:00:00.000Z"),
      { activeReviewedFillDispatchRecovery: true })
    expect(enabled.calls.some(([sql]) => sql.includes('FROM "agent_outbox" AS reclaim')
      && sql.includes("submission_terminal_observed") && sql.includes("LIMIT $2"))).toBe(true)
  })

  it("maps only the explicit private scanner option to the linked delivery lane", async () => {
    const dispatch = vi.spyOn(delivery, "dispatchPendingTurnOutbox").mockResolvedValue(0)
    const redrive = vi.spyOn(publishedRedrive, "redrivePublishedActiveReviewedFillDispatches").mockResolvedValue(0)
    try {
      const disabled = pool(), queue = { add: vi.fn() }, now = new Date("2026-09-01T00:00:00.000Z")
      await recoverTurnQueue(disabled.pool, queue, "owner", now)
      expect(dispatch).toHaveBeenLastCalledWith(disabled.pool, queue)
      await recoverTurnQueue(disabled.pool, queue, "owner", now, { activeReviewedFillDispatchRecovery: false })
      expect(dispatch).toHaveBeenLastCalledWith(disabled.pool, queue)
      expect(redrive).not.toHaveBeenCalled()
      const enabled = pool()
      await recoverTurnQueue(enabled.pool, queue, "owner", now, { activeReviewedFillDispatchRecovery: true })
      expect(dispatch).toHaveBeenLastCalledWith(enabled.pool, queue, 50, { activeReviewedFill: true })
      expect(redrive).toHaveBeenCalledOnce()
      expect(redrive).toHaveBeenCalledWith(enabled.pool, queue, 50)
      expect(enabled.calls.some(([sql]) => sql.includes('FROM "agent_outbox" AS reclaim') && sql.includes("submission_terminal_observed"))).toBe(true)
    } finally { dispatch.mockRestore(); redrive.mockRestore() }
  })

  it("keeps a confirmed active reviewed-fill reclaim on its reserved dispatch lane", async () => {
    const reclaim = vi.spyOn(recoveryStorage, "reclaimExpiredTurns").mockResolvedValue([
      { turnId: "turn_1", sessionId: "session_1", previousLeaseVersion: 8, dispatchLane: "active_reviewed_fill" },
    ])
    const fake = pool(), queue = { add: vi.fn() }
    try {
      await recoverTurnQueue(fake.pool, queue, "generic-owner", new Date("2026-09-01T00:00:00.000Z"))
      expect(fake.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
      expect(queue.add).not.toHaveBeenCalled()
    } finally { reclaim.mockRestore() }
  })

  it("persists a deduplicated dispatch intent before queueing", async () => {
    const fake = pool()
    await persistTurnDispatch(fake.pool, { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" })
    expect(fake.calls.some(([sql]) => sql.includes("ON CONFLICT (\"idempotencyKey\") DO NOTHING"))).toBe(true)
    expect(fake.calls.some(([, params]) => params?.includes("agent.turn.dispatch"))).toBe(true)
    const insert = fake.calls.find(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))
    expect(insert?.[1]).toEqual(expect.arrayContaining(["session_1", "turn-dispatch:turn_1"]))
    expect(insert?.[1]?.[2]).toBe("session_1")
    expect(insert?.[1]?.[2]).not.toBe("turn_1")

    const resetFake = pool()
    await persistTurnDispatch(resetFake.pool, { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, true)
    expect(resetFake.calls.some(([sql]) => sql.includes('WHERE "agent_outbox"."topic" = EXCLUDED."topic"') && sql.includes('"agent_outbox"."aggregateId" = EXCLUDED."aggregateId"'))).toBe(true)
    const closedFake = pool([], "archived")
    await persistTurnDispatch(closedFake.pool, { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, true)
    expect(closedFake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("repairs an open legacy aggregate from canonical session and turn rows", async () => {
    const fake = pool([], "running", [], [{ id: "dispatch_legacy", aggregateId: "turn_1", topic: "agent.turn.dispatch", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, publishedAt: null }])
    const repaired = await repairLegacyTurnDispatchAggregates(fake.pool, 50)

    expect(repaired).toBe(1)
    const repair = fake.calls.find(([sql]) => sql.includes("WITH candidates AS"))?.[0] ?? ""
    expect(repair).toContain('FROM "agent_sessions" AS session')
    expect(repair).toContain('JOIN "agent_turns" AS turn')
    expect(repair).toContain('JOIN "agent_outbox" AS dispatch')
    expect(repair).toContain('turn."userId" = session."userId"')
    expect(repair).toContain('dispatch."aggregateId" = turn."id"')
    expect(repair).toContain('dispatch."aggregateId" <> session."id"')
    expect(repair).toContain('dispatch."payload"->>\'turnId\' = turn."id"')
    expect(repair).toContain('dispatch."payload"->>\'sessionId\' = session."id"')
    expect(repair).toMatch(/LIMIT \$2 FOR UPDATE OF session, turn, dispatch SKIP LOCKED/)
    expect(repair).toContain('UPDATE "agent_outbox" AS dispatch')
    expect(repair).toContain('dispatch."topic" = $1')
    expect(repair).toContain('dispatch."aggregateId" = candidates."turnId"')
    expect(repair).not.toContain('dispatch."publishedAt" IS NULL')
    expect(repair).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
    expect(repair).not.toContain('session."controlGate"')
  })

  it("is reentrant and does not update a repaired legacy row twice", async () => {
    let aggregateId = "turn_1"
    let updateCount = 0
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        calls.push([sql, params])
        if (sql.includes("WITH candidates AS")) {
          if (aggregateId !== "turn_1") return { rows: [], rowCount: 0 }
          aggregateId = "session_1"
          updateCount += 1
          return { rows: [{ id: "dispatch_legacy", turnId: "turn_1", sessionId: "session_1" }], rowCount: 1 }
        }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }

    await expect(repairLegacyTurnDispatchAggregates(fakePool, 50)).resolves.toBe(1)
    await expect(repairLegacyTurnDispatchAggregates(fakePool, 50)).resolves.toBe(0)
    expect(updateCount).toBe(1)
  })

  it("leaves a canonical session aggregate unchanged", async () => {
    const fake = pool([], "running", [], [{ id: "dispatch_canonical", aggregateId: "session_1", topic: "agent.turn.dispatch", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, publishedAt: null }])

    await expect(repairLegacyTurnDispatchAggregates(fake.pool, 50)).resolves.toBe(0)
  })

  it("includes legacy aggregate repairs in recovery before reclaim and queue repair", async () => {
    const fake = pool([], "running", [{ id: "turn_1", sessionId: "session_1" }], [{ id: "dispatch_legacy", aggregateId: "turn_1", topic: "agent.turn.dispatch", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, publishedAt: null }])
    const report = await recoverTurnQueue(fake.pool, { add: vi.fn().mockResolvedValue(undefined) }, "owner_1", new Date("2026-09-01T00:00:00.000Z"))

    expect(report.repaired).toBe(2)
    const legacyIndex = fake.calls.findIndex(([sql]) => sql.includes("WITH candidates AS"))
    const reclaimIndex = fake.calls.findIndex(([sql]) => sql.includes("WITH stale"))
    const queuedIndex = fake.calls.findIndex(([sql]) => sql.includes('LEFT JOIN "agent_outbox" AS dispatch'))
    expect(legacyIndex).toBeGreaterThanOrEqual(0)
    expect(legacyIndex).toBeLessThan(reclaimIndex)
    expect(legacyIndex).toBeLessThan(queuedIndex)
  })

  it("repairs a published legacy aggregate before rearming an expired Turn", async () => {
    const publishedLegacy = {
      id: "dispatch_legacy", aggregateId: "turn_1", topic: "agent.turn.dispatch",
      idempotencyKey: "turn-dispatch:turn_1",
      payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "old-owner" },
      publishedAt: new Date("2026-08-31T23:59:00.000Z"),
    }
    const pendingCanonical = {
      ...publishedLegacy,
      aggregateId: "session_1",
      payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "recovery-owner" },
      attemptCount: 2,
      publishedAt: null,
    }
    const fake = pool([pendingCanonical], "running", [], [publishedLegacy])
    const queue = { add: vi.fn().mockResolvedValue(undefined) }

    const report = await recoverTurnQueue(fake.pool, queue, "recovery-owner", new Date("2026-09-01T00:00:00.000Z"))

    expect(report).toMatchObject({ reclaimed: 1, repaired: 1, dispatched: 1 })
    expect(queue.add).toHaveBeenCalledWith(
      "turn",
      { turnId: "turn_1", sessionId: "session_1", ownerId: "recovery-owner" },
      { jobId: turnJobId("turn_1", 2), attempts: 5 },
    )
    const repair = fake.calls.find(([sql]) => sql.includes("WITH candidates AS"))?.[0] ?? ""
    expect(repair).toContain('turn."userId" = session."userId"')
    expect(repair).toContain('dispatch."payload"->>\'turnId\' = turn."id"')
    expect(repair).toContain('dispatch."payload"->>\'sessionId\' = session."id"')
    expect(repair).not.toContain('dispatch."publishedAt" IS NULL')
  })

  it("repairs a queued automation Turn when the Redis handoff lost turn.started", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        calls.push([sql, params])
        if (sql.includes("WITH stale") || sql.includes("WITH candidates AS")) return { rows: [], rowCount: 0 }
        if (sql.includes('FROM "agent_turns" AS turn') && sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) {
          return sql.includes(`event."type" = 'turn.started'`)
            ? { rows: [], rowCount: 0 }
            : { rows: [{ id: "turn_automation", sessionId: "session_1" }], rowCount: 1 }
        }
        if (sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('SELECT dispatch."id"')) return { rows: [], rowCount: 0 }
        if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }
    const report = await recoverTurnQueue(fakePool, { add: vi.fn() }, "recovery-owner", new Date("2026-09-01T00:00:00.000Z"))

    expect(report).toEqual({ reclaimed: 0, repaired: 1, dispatched: 0 })
    const insert = calls.find(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))
    expect(insert?.[1]).toEqual(expect.arrayContaining(["session_1", "turn-dispatch:turn_automation"]))
    const queuedScan = calls.find(([sql]) => sql.includes('LEFT JOIN "agent_outbox" AS dispatch'))?.[0] ?? ""
    expect(queuedScan).not.toContain(`event."type" = 'turn.started'`)
  })

  it.each([
    ["aggregate/payload session mismatch", { turnId: "turn_1", sessionId: "session_2", ownerId: "owner_1" }, [{ id: "turn_1" }]],
    ["turn/session mismatch", { turnId: "turn_other", sessionId: "session_1", ownerId: "owner_1" }, []],
  ] as const)("quarantines a poisoned %s dispatch without queueing it", async (_kind, payload, lineageRows) => {
    const fake = pool([{ id: "outbox_poison", aggregateId: "session_1", idempotencyKey: `turn-dispatch:${String(payload.turnId)}`, payload }], "running", [], [], lineageRows)
    const queue = { add: vi.fn() }

    await expect(dispatchPendingTurnOutbox(fake.pool, queue)).resolves.toBe(0)

    expect(queue.add).not.toHaveBeenCalled()
    const quarantine = fake.calls.find(([sql]) => sql.includes('"lastError" = $2') && sql.includes('"publishedAt" = CURRENT_TIMESTAMP'))
    expect(quarantine?.[1]).toEqual(["outbox_poison", "turn_dispatch_lineage_mismatch"])
  })

  it.each([
    ["aborted", "archived", { turnId: "turn_1", sessionId: "session_1" }],
    ["archived", "archived", { turnId: "turn_1", sessionId: "session_1" }],
    ["missing", "running", { turnId: "missing-turn", sessionId: "missing-session" }],
    ["corrupt", "running", { turnId: "wrong-turn", sessionId: "session_1" }],
  ] as const)("does not queue a %s legacy row", async (_kind, sessionStatus, payload) => {
    const fake = pool([], sessionStatus, [], [{ id: "dispatch_legacy", aggregateId: payload.turnId, topic: "agent.turn.dispatch", idempotencyKey: `turn-dispatch:${payload.turnId}`, payload: { ...payload, ownerId: "owner_1" }, publishedAt: null }])
    const queue = { add: vi.fn() }
    const report = await recoverTurnQueue(fake.pool, queue, "owner_1", new Date("2026-09-01T00:00:00.000Z"))

    expect(report.repaired).toBe(0)
    expect(report.dispatched).toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it("uses a colon-free generation id so a resumed Turn is not hidden by a completed job", async () => {
    const completedJobIds = new Set<string>()
    const addedJobIds: string[] = []
    const state = { attemptCount: 0, published: false }
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        if (sql.includes('WHERE turn."id" = $1') && (sql.includes("FOR UPDATE OF turn, session") || sql.includes("FOR UPDATE OF turn, turnSession"))) return { rows: [deliveryTurn({ id: "turn:1" })], rowCount: 1 }
        if (sql.includes('SELECT TRUE AS "privateCompletion" FROM "agent_outbox" WHERE "idempotencyKey" IN ($1, $2) LIMIT 1')) {
          if (params?.[0] !== "reviewed-fill-terminal-only:turn:1" || params[1] !== "reviewed-fill-terminal-only-recovery:turn:1") {
            throw new Error("Unexpected private completion scope in generation fixture")
          }
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('FROM "agent_outbox"') && sql.includes("SELECT")) {
          return state.published ? { rows: [], rowCount: 0 } : {
            rows: [{ id: "dispatch_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn:1", payload: { turnId: "turn:1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: state.attemptCount }], rowCount: 1,
          }
        }
        if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP') && !sql.includes('WHERE "id" = $1 AND "publishedAt" IS NULL')) {
          if (!state.published) {
            state.published = true
            state.attemptCount += 1
          }
          return { rows: [{ id: "dispatch_1" }], rowCount: 1 }
        }
        if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
        if (sql.includes('ON CONFLICT ("idempotencyKey") DO UPDATE')) {
          state.published = false
          state.attemptCount += 1
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }
    const queue = {
      add: vi.fn(async (_name: string, _payload: unknown, options?: { jobId?: string }) => {
        if (options?.jobId && !completedJobIds.has(options.jobId)) {
          completedJobIds.add(options.jobId)
          addedJobIds.push(options.jobId)
        }
      }),
    }

    await dispatchPendingTurnOutbox(fakePool, queue)
    await markTurnDispatchClaimed(fakePool, { turnId: "turn:1", sessionId: "session_1", ownerId: "owner_1" })
    await persistTurnDispatch(fakePool, { turnId: "turn:1", sessionId: "session_1", ownerId: "owner_1" }, true)
    await dispatchPendingTurnOutbox(fakePool, queue)
    await dispatchPendingTurnOutbox(fakePool, queue)

    expect(addedJobIds).toEqual([turnJobId("turn:1", 0), turnJobId("turn:1", 2)])
    expect(addedJobIds.every((id) => !id.includes(":"))).toBe(true)
    expect(queue.add).toHaveBeenCalledWith("turn", expect.anything(), expect.objectContaining({ jobId: turnJobId("turn:1", 2) }))
    expect(client.query.mock.calls.filter(([sql]) => sql.includes('UPDATE "agent_outbox"')
      && sql.includes('WHERE "id" = $1 AND "aggregateId" = $2') && sql.includes('"publishedAt" IS NULL')).length).toBeGreaterThanOrEqual(2)
  })

  it("re-enqueues pending DB intents with a deterministic BullMQ job id", async () => {
    const fake = pool([{ id: "outbox_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 4 }])
    const queue = { add: vi.fn().mockResolvedValue({ id: turnJobId("turn_1") }) }
    await dispatchPendingTurnOutbox(fake.pool, queue)
    const outboxScan = fake.calls.find(([sql]) => sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('SELECT dispatch."id"'))?.[0] ?? ""
    expect(outboxScan).toMatch(/ORDER BY dispatch\."createdAt" ASC, dispatch\."id" ASC\s+LIMIT \$2 FOR UPDATE OF dispatch, session SKIP LOCKED/)
    expect(outboxScan).toContain('session."id" = dispatch."aggregateId"')
    expect(outboxScan).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
    expect(queue.add).toHaveBeenCalledWith("turn", { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, { jobId: turnJobId("turn_1", 4), attempts: 5 })
  })

  it("records queue add failures without publishing the outbox row", async () => {
    const fake = pool([{ id: "outbox_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 4 }])
    const queue = { add: vi.fn().mockRejectedValue(new Error("redis unavailable")) }
    await expect(dispatchPendingTurnOutbox(fake.pool, queue)).rejects.toThrow("redis unavailable")
    const failure = fake.calls.find(([sql]) => sql.includes('SET "attemptCount" = "attemptCount" + 1'))
    expect(failure?.[0]).toContain('"publishedAt" = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE "publishedAt" END')
    expect(failure?.[1]).toEqual(["outbox_1", "queue_add_failed", false, "session_1", "agent.turn.dispatch", "turn-dispatch:turn_1", 4,
      JSON.stringify({ turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }), "turn_1"])
  })

  it("keeps the generation unchanged when publish bookkeeping fails after enqueue", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        calls.push([sql, params])
        if (sql.includes('FROM "agent_outbox"') && sql.includes("SELECT")) return { rows: [{ id: "outbox_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 4 }], rowCount: 1 }
        if (sql.includes('WHERE turn."id" = $1') && sql.includes("FOR UPDATE OF turn, turnSession")) return { rows: [deliveryTurn({ id: "turn_1" })], rowCount: 1 }
        if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP')) throw new Error("database unavailable")
        if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    await expect(dispatchPendingTurnOutbox(fakePool, queue)).rejects.toThrow("turn_dispatch_delivery_uncertain")
    expect(queue.add).toHaveBeenCalledWith("turn", expect.anything(), expect.objectContaining({ jobId: turnJobId("turn_1", 4) }))
    expect(calls.filter(([sql]) => sql.includes('SET "attemptCount" = "attemptCount" + 1')).length).toBe(0)
  })

  it("repairs queued or reclaimed work even when the queue add is unavailable", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        calls.push([sql, params])
        if (sql.includes("JOIN LATERAL")) return { rows: [], rowCount: 0 }
        if (sql.includes("WITH stale")) return { rows: [{ id: "turn_1", sessionId: "session_1", userId: "user_1",
          rootTaskId: null, source: "user", executionMode: null, leaseOwnerId: "owner_2", leaseVersion: 1,
          leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:00:00.000Z"),
          revision: 0, updatedAt: new Date("2026-09-01T00:00:00.000Z"), scanUpdatedAt: "2026-09-01T00:00:00.000", hasReviewedGenerationCandidate: false,
          ordinaryTurnId: "turn_1", ordinarySessionId: "session_1", queuedLeaseVersion: 2, queuedRevision: 1 }], rowCount: 1 }
        if (sql.includes('FROM "agent_turns" AS turn') && sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) return { rows: [{ id: "turn_1", sessionId: "session_1" }], rowCount: 1 }
        if (sql.includes('WHERE turn."id" = $1') && (sql.includes("FOR UPDATE OF turn, session") || sql.includes("FOR UPDATE OF turn, turnSession"))) return { rows: [deliveryTurn({ id: "turn_1" })], rowCount: 1 }
        if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
        if (sql.includes('FROM "agent_outbox" AS receipt') && sql.includes('JOIN "agent_outbox" AS recovery')) return { rows: [], rowCount: 0 }
        if (sql.includes('SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"')
          && sql.includes('WHERE "idempotencyKey"=$1 LIMIT 2') && typeof params?.[0] === "string"
          && (params[0].startsWith("reviewed-fill-terminal-only:") || params[0].startsWith("reviewed-fill-terminal-only-recovery:"))) {
          return { rows: [], rowCount: 0 }
        }
        if (sql.includes('FROM "agent_outbox"') && sql.includes("SELECT")) return { rows: [{ id: "dispatch_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_2" }, attemptCount: 0 }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const fake = { pool: { connect: vi.fn().mockResolvedValue(client) }, calls }
    const queue = { add: vi.fn().mockRejectedValue(new Error("redis unavailable")) }
    await expect(recoverTurnQueue(fake.pool, queue, "owner_2", new Date("2026-09-01T00:00:00.000Z"))).rejects.toThrow("redis unavailable")
    expect(fake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    const queuedDispatchScan = fake.calls.find(([sql]) => sql.includes('FROM "agent_turns" AS turn') && sql.includes('LEFT JOIN "agent_outbox" AS dispatch'))?.[0] ?? ""
    expect(queuedDispatchScan).toMatch(/ORDER BY turn\."createdAt" ASC, turn\."id" ASC\s+LIMIT \$2 FOR UPDATE OF turn, session SKIP LOCKED/)
    expect(queuedDispatchScan).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
    expect(queuedDispatchScan).toContain('dispatch."aggregateId" = turn."sessionId"')
    expect(queuedDispatchScan).toContain('dispatch."idempotencyKey" = \'turn-dispatch:\' || turn."id"')
    expect(queuedDispatchScan).not.toContain('dispatch."aggregateId" = turn."id"')
    const dispatchInserts = fake.calls.filter(([sql, params]) => sql.includes('INSERT INTO "agent_outbox"') && params?.[1] === "agent.turn.dispatch")
    expect(dispatchInserts.length).toBeGreaterThan(0)
    expect(dispatchInserts.every(([, params]) => params?.[2] === "session_1")).toBe(true)
    const guardedDispatchInserts = dispatchInserts.filter(([sql]) => sql.includes("SELECT $1, $2, $3, $4, $5::jsonb"))
    expect(guardedDispatchInserts.length).toBeGreaterThan(0)
    expect(guardedDispatchInserts.every(([sql]) => sql.includes('turn."sessionId" = $3') && sql.includes('session."status" NOT IN'))).toBe(true)
  })

  it.each(["aborted", "archived", null] as const)("does not reclaim, repair, or queue a %s session", async (sessionStatus) => {
    const fake = pool([{ id: "outbox_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 0 }], sessionStatus)
    const queue = { add: vi.fn() }
    const report = await recoverTurnQueue(fake.pool, queue, "owner_1", new Date("2026-09-01T00:00:00.000Z"))

    expect(report).toEqual({ reclaimed: 0, repaired: 0, dispatched: 0 })
    expect(queue.add).not.toHaveBeenCalled()
    expect(fake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("rechecks the session fence after selecting an outbox row", async () => {
    let scanCompleted = false
    const calls: string[] = []
    const client = {
      query: vi.fn(async (sql: string) => {
        const deliveryResponse = deliveryFixtureResponse(sql)
        if (deliveryResponse) return deliveryResponse
        calls.push(sql)
        if (sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes("SELECT dispatch.")) {
          scanCompleted = true
          return { rows: [{ id: "dispatch_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 0 }], rowCount: 1 }
        }
        if (scanCompleted && sql.includes('FROM "agent_sessions"')) return { rows: [], rowCount: 0 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }
    const queue = { add: vi.fn() }
    const fakePool = { connect: vi.fn().mockResolvedValue(client) }

    await expect(dispatchPendingTurnOutbox(fakePool, queue)).resolves.toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
    expect(calls.some((sql) => sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP'))).toBe(false)
  })

  it.each(["running", "paused", "waiting_for_user"] as const)("keeps recovery compatible with an open %s session", async (sessionStatus) => {
    const fake = pool([{ id: "dispatch_1", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1", payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, attemptCount: 0 }], sessionStatus, [{ id: "turn_1", sessionId: "session_1" }])
    const queue = { add: vi.fn().mockResolvedValue(undefined) }
    const report = await recoverTurnQueue(fake.pool, queue, "owner_1", new Date("2026-09-01T00:00:00.000Z"))

    expect(report.repaired).toBe(1)
    expect(report.dispatched).toBe(1)
    expect(queue.add).toHaveBeenCalledWith("turn", { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }, expect.objectContaining({ attempts: 5 }))
  })

})
