import { describe, expect, it, vi } from "vitest"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"
import { applicationFillTerminalOnlyRecoveryKey } from "../wakeup/application-fill-terminal-only-recovery-schema.js"
import { activeReviewedFillReclaimKeyPrefix } from "./active-reviewed-fill-reclaim-receipt.js"

import {
  claimTurnLease,
  expireTurnLease,
  interruptTurnLease,
  releaseTurnLease,
  renewTurnLease,
  TurnLeaseError,
  TURN_MAX_LEASE_MS,
  TurnActiveReviewedFillClaimRequiredError,
  TurnPrivateCompletionPendingError,
  type LeasePool,
  type TurnLease,
} from "./lease.js"

const now = new Date("2026-09-01T00:00:00.000Z")
const row = {
  id: "turn_1", sessionId: "session_1", userId: "user_1", rootTaskId: null, leaseOwnerId: "owner_1", leaseVersion: 8,
  leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000),
}
function normalizedSql(sql: string): string { return sql.replace(/\s+/g, " ").trim() }

type CapturedGenerationRow = {
  eventType: string; eventTaskId: string; appId: string; userId: string; sessionId: string
  fillTurnId: string; fillTurnSessionId: string; fillTurnUserId: string
}
const capturedGenerationEvent = "reviewed_fill_submit_generation_captured"
function capturedGeneration(overrides: Partial<CapturedGenerationRow> = {}): CapturedGenerationRow {
  return { eventType: capturedGenerationEvent, eventTaskId: "app_1", appId: "app_1", userId: "user_1",
    sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", ...overrides }
}

function fakePool(rows: unknown[] = [row], sessionStatus = "running", sessionUserId = "user_1", rootRows?: unknown[],
  privateReceipt = false, privateKey?: string, activeReclaimKeys: string[] = [], activeReclaimAtCas = false,
  capturedGenerationRows: CapturedGenerationRow[] = [], capturedGenerationAtCas = false) {
  const calls: Array<[string, unknown[]?]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "42" }], rowCount: 1 }
      if (sql.includes('AS "activeReviewedFillReclaim"')) {
        const present = privateReceipt && (!privateKey || params?.slice(0, 2).includes(privateKey))
        const prefix = String(params?.[2] ?? "")
        const activeReviewedFillReclaim = activeReclaimKeys.some(key => key.startsWith(prefix))
        const [turnId, sessionId, userId] = params?.slice(3) ?? []
        const capturedReviewedFillGeneration = capturedGenerationRows.some(event => event.eventType === capturedGenerationEvent
          && event.eventTaskId === event.appId && event.userId === userId && event.sessionId === sessionId
          && event.fillTurnId === turnId && event.fillTurnSessionId === sessionId && event.fillTurnUserId === userId)
        return { rows: [{ privateCompletion: present, activeReviewedFillReclaim, capturedReviewedFillGeneration }], rowCount: 1 }
      }
      if (sql.includes('SELECT session."userId"')) {
        return ["missing", "aborted", "archived"].includes(sessionStatus) ? { rows: [], rowCount: 0 } : { rows: [{ userId: sessionUserId }], rowCount: 1 }
      }
      if (sql.includes('SELECT session."id" FROM "agent_sessions"')) {
        return sessionStatus === "running" ? { rows: [{ id: "session_1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "sub_agent_tasks"')) return { rows: rootRows ?? rows, rowCount: (rootRows ?? rows).length }
      if (sql.includes('UPDATE "agent_turns"') && (activeReclaimAtCas || capturedGenerationAtCas)) return { rows: [], rowCount: 0 }
      if (sql.includes('UPDATE "agent_turns"') && ["missing", "aborted", "archived"].includes(sessionStatus)) return { rows: [], rowCount: 0 }
      if (sql.includes('UPDATE "agent_turns"') && sessionUserId !== "user_1") return { rows: [], rowCount: 0 }
      return { rows, rowCount: rows.length }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, client, calls }
}

type PersistedFailure = {
  turnId: string; sessionId: string; userId: string; leaseVersion: number
  turnStatus: string; turnError: string; rootStatus: string; rootFailureReason: string; terminalEvents: boolean
}

const persistedNoProgress: PersistedFailure = {
  turnId: row.id, sessionId: row.sessionId, userId: row.userId, leaseVersion: row.leaseVersion,
  turnStatus: "failed", turnError: "no_progress", rootStatus: "failed", rootFailureReason: "no_progress", terminalEvents: true,
}

function noProgressReceiptPool(overrides: Partial<PersistedFailure> = {}) {
  const persisted = { ...persistedNoProgress, ...overrides }
  const calls: Array<[string, unknown[]?]> = []
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push([sql, values])
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "42" }], rowCount: 1 }
      if (sql.includes('SELECT session."id" FROM "agent_sessions"')) {
        return values?.[0] === persisted.sessionId && values?.[1] === persisted.userId
          ? { rows: [{ id: persisted.sessionId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "agent_turns"')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_turns" AS turn')) {
        const sameIdentity = values?.[0] === persisted.turnId && values?.[1] === persisted.sessionId
          && values?.[2] === persisted.userId && values?.[3] === persisted.leaseVersion
        const exactFailure = persisted.turnStatus === "failed" && persisted.turnError === "no_progress"
          && persisted.rootStatus === "failed" && persisted.rootFailureReason === "no_progress" && persisted.terminalEvents
        return sameIdentity && exactFailure ? { rows: [{ id: persisted.turnId }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT "rootTaskId" FROM "agent_turns"')) return { rows: [{ rootTaskId: "root-turn-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_events"')) {
        const event = { id: "event-turn-failed", sessionId: persisted.sessionId, turnId: persisted.turnId, taskId: "root-turn-1",
          itemId: "final-item", sequence: "12", type: "turn.failed", actor: "orchestrator", correlationId: persisted.turnId,
          causationId: "event-final", idempotencyKey: `turn:${persisted.turnId}:event:turn-failed:no_progress`,
          payload: { turnId: persisted.turnId, taskId: "root-turn-1", errorCode: "no_progress", finalItemId: "final-item", final: {} } }
        if (sql.includes('WHERE "id"=$1 AND "sessionId"=$2')) return values?.[0] === event.id ? { rows: [event], rowCount: 1 } : { rows: [], rowCount: 0 }
        return values?.[2] === event.idempotencyKey ? { rows: [{ id: event.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_outbox"')) {
        const eventId = "event-turn-failed"
        const outbox = { id: `agent-outbox-${eventId}`, topic: "agent.events", aggregateId: persisted.sessionId,
          idempotencyKey: `agent-event:${eventId}`, payload: { eventId, sessionId: persisted.sessionId, turnId: persisted.turnId,
            taskId: "root-turn-1", itemId: "final-item", sequence: "12", type: "turn.failed", actor: "orchestrator",
            correlationId: persisted.turnId, causationId: "event-final", idempotencyKey: `turn:${persisted.turnId}:event:turn-failed:no_progress`,
            payload: { turnId: persisted.turnId, taskId: "root-turn-1", errorCode: "no_progress", finalItemId: "final-item", final: {} } } }
        return values?.[0] === outbox.idempotencyKey || values?.[1] === outbox.id ? { rows: [outbox], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, client, calls }
}

const payload = { turnId: "turn_1", sessionId: "session_1", ownerId: "owner_1" }

describe("database Turn lease", () => {
  it("claims through one conditional UPDATE and returns a fencing token", async () => {
    const fake = fakePool()
    const result = await claimTurnLease(fake.pool, payload, now)
    expect(result).toMatchObject({ ...payload, userId: "user_1", leaseVersion: 8 })
    expect(fake.calls.filter(([sql]) => sql.includes('UPDATE "agent_turns"')).length).toBe(1)
    const claimUpdate = fake.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))
    expect(claimUpdate?.[0]).toContain("status\" = 'queued'")
    expect(normalizedSql(claimUpdate?.[0] ?? "")).toContain(
      'AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" IN ($6, $7) OR left("idempotencyKey", length($8)) = $8)',
    )
    expect(claimUpdate?.[1]?.[5]).toBe(applicationFillTerminalOnlyReceiptKey(payload.turnId))
    expect(claimUpdate?.[1]?.[6]).toBe(applicationFillTerminalOnlyRecoveryKey(payload.turnId))
    expect(claimUpdate?.[1]?.[7]).toBe(activeReviewedFillReclaimKeyPrefix(payload.turnId))
    expect(fake.calls.find(([sql]) => sql.includes('SELECT session."userId"'))?.[0]).toContain("status\" NOT IN ('aborted', 'archived')")
    expect(fake.calls.find(([sql]) => sql.includes('SELECT session."userId"'))?.[0]).not.toContain('controlGate')
    expect(fake.calls.find(([sql]) => sql.includes('SELECT session."userId"'))?.[0]).toContain("FOR UPDATE")
    expect(fake.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))?.[0]).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
    expect(fake.calls[0][0]).toBe("BEGIN")
    expect(fake.calls.findIndex(([sql]) => sql.includes('SELECT session."userId"'))).toBeLessThan(fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_turns"')))
  })

  it("defers a private completion receipt after owner scoping and before ordinary claim", async () => {
    const fake = fakePool([row], "running", "user_1", undefined, true)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toBeInstanceOf(TurnPrivateCompletionPendingError)
    const ownerFence = fake.calls.findIndex(([sql]) => sql.includes('SELECT session."userId"'))
    const tenant = fake.calls.findIndex(([sql]) => sql.includes("set_config('app.user_id'"))
    const marker = fake.calls.findIndex(([sql]) => sql.includes('AS "activeReviewedFillReclaim"'))
    expect(fake.calls[marker]?.[1]).toEqual([applicationFillTerminalOnlyReceiptKey(payload.turnId),
      applicationFillTerminalOnlyRecoveryKey(payload.turnId), activeReviewedFillReclaimKeyPrefix(payload.turnId),
      payload.turnId, payload.sessionId, "user_1"])
    expect(ownerFence).toBeGreaterThan(-1)
    expect(tenant).toBeGreaterThan(ownerFence)
    expect(marker).toBeGreaterThan(tenant)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("blocks an ordinary claim when only the reserved private companion row exists", async () => {
    const companionKey = applicationFillTerminalOnlyRecoveryKey(payload.turnId)
    const fake = fakePool([row], "running", "user_1", undefined, true, companionKey)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toBeInstanceOf(TurnPrivateCompletionPendingError)
    const marker = fake.calls.findIndex(([sql]) => sql.includes('AS "activeReviewedFillReclaim"'))
    expect(fake.calls[marker]?.[1]).toEqual([applicationFillTerminalOnlyReceiptKey(payload.turnId), companionKey,
      activeReviewedFillReclaimKeyPrefix(payload.turnId), payload.turnId, payload.sessionId, "user_1"])
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("reserves any turn-scoped active reclaim marker before ordinary claim", async () => {
    const prefix = activeReviewedFillReclaimKeyPrefix(payload.turnId)
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined,
      [`${prefix}4:execution-1`, `${prefix}5:execution-2`])

    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toBeInstanceOf(TurnActiveReviewedFillClaimRequiredError)

    const ownerFence = fake.calls.findIndex(([sql]) => sql.includes('SELECT session."userId"'))
    const tenant = fake.calls.findIndex(([sql]) => sql.includes("set_config('app.user_id'"))
    const marker = fake.calls.findIndex(([sql]) => sql.includes('AS "activeReviewedFillReclaim"'))
    const query = fake.calls[marker]?.[0] ?? ""
    expect(fake.calls[marker]?.[1]).toEqual([applicationFillTerminalOnlyReceiptKey(payload.turnId),
      applicationFillTerminalOnlyRecoveryKey(payload.turnId), prefix, payload.turnId, payload.sessionId, "user_1"])
    expect(query).toContain('left("idempotencyKey", length($3)) = $3')
    expect(query).not.toContain('"topic"')
    expect(query).not.toContain('"aggregateId"')
    expect(ownerFence).toBeGreaterThan(-1)
    expect(tenant).toBeGreaterThan(ownerFence)
    expect(marker).toBeGreaterThan(tenant)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("does not reserve a different Turn's active reclaim namespace", async () => {
    const otherTurnMarker = `${activeReviewedFillReclaimKeyPrefix("turn_2")}5:execution-1`
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined, [otherTurnMarker])

    await expect(claimTurnLease(fake.pool, payload, now)).resolves.toMatchObject({ turnId: payload.turnId })

    const marker = fake.calls.find(([sql]) => sql.includes('AS "activeReviewedFillReclaim"'))
    expect(marker?.[1]?.[2]).toBe(activeReviewedFillReclaimKeyPrefix(payload.turnId))
  })

  it("keeps the active reclaim prefix in the atomic lease CAS", async () => {
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined, [], true)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available" })

    const update = fake.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))
    expect(normalizedSql(update?.[0] ?? "")).toContain('OR left("idempotencyKey", length($8)) = $8')
    expect(update?.[1]?.[7]).toBe(activeReviewedFillReclaimKeyPrefix(payload.turnId))
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("reserves a captured reviewed-submit origin before any reclaim receipt exists", async () => {
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined, [], false,
      [capturedGeneration(), capturedGeneration()])

    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toBeInstanceOf(TurnActiveReviewedFillClaimRequiredError)

    const sessionLock = fake.calls.findIndex(([sql]) => sql.includes('SELECT session."userId"'))
    const tenant = fake.calls.findIndex(([sql]) => sql.includes("set_config('app.user_id'"))
    const markerIndex = fake.calls.findIndex(([sql]) => sql.includes('AS "capturedReviewedFillGeneration"'))
    const marker = fake.calls[markerIndex]?.[0] ?? ""
    expect(marker).toContain('JOIN "application_tasks" AS app ON app."id"=event."taskId"')
    expect(marker).toContain('event."type"=\'reviewed_fill_submit_generation_captured\'')
    expect(marker).toContain('app."userId"=$6 AND app."sessionId"=$5 AND app."fillTurnId"=$4')
    expect(marker).toContain('app."fillTurnSessionId"=$5 AND app."fillTurnUserId"=$6')
    expect(marker).not.toContain('"data"')
    expect(fake.calls[markerIndex]?.[1]).toEqual([applicationFillTerminalOnlyReceiptKey(payload.turnId),
      applicationFillTerminalOnlyRecoveryKey(payload.turnId), activeReviewedFillReclaimKeyPrefix(payload.turnId),
      payload.turnId, payload.sessionId, "user_1"])
    expect(sessionLock).toBeGreaterThan(-1)
    expect(tenant).toBeGreaterThan(sessionLock)
    expect(markerIndex).toBeGreaterThan(tenant)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it.each([
    ["different owner", { userId: "user_2" }],
    ["different session", { sessionId: "session_2" }],
    ["different Fill Turn", { fillTurnId: "turn_2" }],
    ["different Fill Turn session", { fillTurnSessionId: "session_2" }],
    ["different Fill Turn owner", { fillTurnUserId: "user_2" }],
    ["unrelated event task", { eventTaskId: "other-app" }],
    ["different event type", { eventType: "submission_execution_started" }],
  ])("does not reserve a captured-generation event with a mismatched %s", async (_label, mismatch) => {
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined, [], false, [capturedGeneration(mismatch)])

    await expect(claimTurnLease(fake.pool, payload, now)).resolves.toMatchObject({ turnId: payload.turnId })
    expect(fake.calls.some(([sql]) => sql.includes('AS "capturedReviewedFillGeneration"'))).toBe(true)
  })

  it("keeps the captured-generation presence predicate in the atomic lease CAS", async () => {
    const fake = fakePool([row], "running", "user_1", undefined, false, undefined, [], false, [], true)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available" })

    const update = fake.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))
    const sql = normalizedSql(update?.[0] ?? "")
    expect(sql).toContain('JOIN "application_tasks" AS app ON app."id"=event."taskId"')
    expect(sql).toContain('event."type"=\'reviewed_fill_submit_generation_captured\'')
    expect(sql).toContain('app."userId"="agent_turns"."userId" AND app."sessionId"="agent_turns"."sessionId"')
    expect(sql).toContain('app."fillTurnId"="agent_turns"."id" AND app."fillTurnSessionId"="agent_turns"."sessionId"')
    expect(sql).toContain('app."fillTurnUserId"="agent_turns"."userId"')
    expect(fake.calls.some(([statement]) => statement === "ROLLBACK")).toBe(true)
  })

  it.each(["missing", "aborted", "archived"])("does not claim a Turn whose session is %s", async (sessionStatus) => {
    const fake = fakePool([row], sessionStatus)

    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available", recoverable: true })
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("does not claim a Turn across a session owner boundary", async () => {
    const fake = fakePool([row], "running", "user-2")

    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available" })
    expect(fake.calls.some(([sql]) => sql.includes('SELECT session."userId"'))).toBe(true)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })

  it("claims a Turn when its session is running", async () => {
    const fake = fakePool([row], "running")

    await expect(claimTurnLease(fake.pool, payload, now)).resolves.toMatchObject({ turnId: payload.turnId, sessionId: payload.sessionId, userId: row.userId })
    const sql = fake.calls.find(([text]) => text.includes('UPDATE "agent_turns"'))?.[0] ?? ""
    expect(sql).not.toContain('session."source"')
  })

  it.each(["queued", "paused", "waiting_for_user", "waiting_for_approval", "waiting_for_dependency", "pausing", "resuming"])("does not claim a Turn while its session is %s", async (sessionStatus) => {
    const fake = fakePool([row], sessionStatus)

    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available" })
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it.each(["pausing", "resuming"])("does not claim a Turn while Session control is %s", async sessionStatus => {
    const fake = fakePool([row], sessionStatus)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available" })
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    const gateIndex = fake.calls.findIndex(([sql]) => sql.includes("pause_request"))
    expect(fake.calls.findIndex(([sql]) => sql.includes('SELECT session."userId"'))).toBeLessThan(gateIndex)
  })

  it("keeps in-flight lease cleanup on the open-session fence", async () => {
    const fake = fakePool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(releaseTurnLease(fake.pool, current, "completed", now)).resolves.toBe(true)
    const sql = fake.calls.find(([text]) => text.includes('SET "status" = $5'))?.[0] ?? ""
    expect(sql).not.toContain('session."controlGate"')
    expect(fake.calls.some(([text]) => text.includes('session."status" NOT IN (\'aborted\', \'archived\')'))).toBe(true)
  })

  it("returns a typed recoverable error to a duplicate claimant", async () => {
    const fake = fakePool([])
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toBeInstanceOf(TurnLeaseError)
    await expect(claimTurnLease(fake.pool, payload, now)).rejects.toMatchObject({ code: "lease_not_available", recoverable: true })
  })

  it("allows exactly one winner across 100 concurrent claim attempts", async () => {
    let claimed = false
    const clients = Array.from({ length: 100 }, () => ({
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE "agent_turns"')) {
          if (claimed) return { rows: [], rowCount: 0 }
          claimed = true
          return { rows: [row], rowCount: 1 }
        }
        if (sql.includes('SELECT session."userId"')) return { rows: [{ userId: "user_1" }], rowCount: 1 }
        if (sql.includes('SELECT session."id" FROM "agent_sessions"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      }),
      release: vi.fn(),
    }))
    const fake = { connect: vi.fn(async () => clients.shift()!) } as unknown as LeasePool
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, index) => claimTurnLease(
      fake,
      { ...payload, ownerId: `owner_${index}` },
      now,
    )))
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof TurnLeaseError && result.reason.code === "lease_not_available")).toHaveLength(99)
  })

  it("renews a startup Turn without a Root and fences the owner/version/deadlines", async () => {
    const fake = fakePool([{ ...row, leaseExpiresAt: new Date(now.getTime() + 120_000) }])
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }
    const result = await renewTurnLease(fake.pool, current, new Date(now.getTime() + 20_000))
    expect(result).not.toBeNull()
    expect(row.rootTaskId).toBeNull()
    expect(result?.leaseVersion).toBe(row.leaseVersion)
    const sql = fake.calls.find(([text]) => text.includes('UPDATE "agent_turns"'))?.[0] ?? ""
    expect(sql).toContain('"leaseOwnerId" = $3')
    expect(sql).toContain('"leaseVersion" = $4')
    expect(sql).toContain('"status" = \'in_progress\'')
    expect(sql).toContain('"leaseExpiresAt" > $6')
    expect(sql).toContain('"leaseStartedAt" + ($7 * INTERVAL \'1 millisecond\') > $6')
    expect(sql).toContain("LEAST")
    expect(sql).not.toContain('"rootTaskId" =')
    expect(fake.calls.find(([text]) => text.includes('UPDATE "agent_turns"'))?.[1]).toContain(TURN_MAX_LEASE_MS)
    expect(fake.calls.some(([text]) => text.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
  })

  it("syncs only the exact running Root to the bounded renewed Turn expiry after locking the Turn", async () => {
    const rootTaskId = "root_turn_1"
    const renewedExpiry = new Date(now.getTime() + 80_000)
    const linkedTurn = { ...row, rootTaskId, leaseExpiresAt: renewedExpiry }
    const fake = fakePool([linkedTurn], "running", "user_1", [{ id: rootTaskId }])
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    const result = await renewTurnLease(fake.pool, current, new Date(now.getTime() + 20_000))
    const sessionLock = fake.calls.findIndex(([sql]) => sql.includes('SELECT session."id" FROM "agent_sessions"'))
    const turnWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_turns"'))
    const rootWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "sub_agent_tasks"'))
    const [sql, params] = fake.calls[rootWrite] ?? ["", []]

    expect(result?.leaseExpiresAt).toEqual(renewedExpiry)
    expect(sessionLock).toBeGreaterThan(-1)
    expect(turnWrite).toBeGreaterThan(sessionLock)
    expect(turnWrite).toBeGreaterThan(-1)
    expect(rootWrite).toBeGreaterThan(turnWrite)
    expect(fake.calls.at(-1)?.[0]).toBe("COMMIT")
    expect(sql).toContain('SET "leaseExpiresAt" = turn."leaseExpiresAt"')
    expect(sql).toContain('turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3')
    expect(sql).toContain('turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5 AND turn."status" = \'in_progress\'')
    expect(sql).toContain('turn."rootTaskId" = $6')
    expect(sql).toContain('root."id" = turn."rootTaskId" AND root."sessionId" = $2 AND root."turnId" = $1')
    expect(sql).toContain('root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL')
    expect(sql).toContain('root."role" = \'orchestrator\' AND root."taskType" = \'root\'')
    expect(sql).toContain('root."leaseOwner" = $4 AND root."attemptCount" = 1')
    expect(sql).toContain('root."status" = \'running\'')
    expect(sql).toContain('root."leaseExpiresAt" IS NOT NULL')
    expect(sql).toContain('root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL')
    expect(sql).toContain('root."completedAt" IS NULL AND root."closedAt" IS NULL')
    expect(sql).toContain('root."nextAttemptAt" IS NULL')
    expect(params).toEqual([current.turnId, current.sessionId, current.userId, current.ownerId, current.leaseVersion,
      rootTaskId, new Date(now.getTime() + 20_000)])
  })

  it("rolls back Turn renewal when its linked Root no longer passes the running owner and attempt fence", async () => {
    const linkedTurn = { ...row, rootTaskId: "root_turn_1" }
    const fake = fakePool([linkedTurn], "running", "user_1", [])
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(renewTurnLease(fake.pool, current, now)).resolves.toBeNull()
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "sub_agent_tasks"'))).toBe(true)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(([sql]) => sql === "COMMIT")).toBe(false)
  })

  it("does not release a lease after another owner fenced it", async () => {
    const fake = fakePool([])
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }
    await expect(releaseTurnLease(fake.pool, current, "completed", now)).resolves.toBe(false)
    await expect(releaseTurnLease(fake.pool, current, "waiting_for_approval", now)).resolves.toBe(false)
    await expect(expireTurnLease(fake.pool, current, now)).resolves.toBe(false)
  })

  it("releases a matching persisted user wait with the same live fence", async () => {
    const fake = fakePool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }
    await expect(releaseTurnLease(fake.pool, current, "waiting_for_user", now)).resolves.toBe(true)
    const [sql, params] = fake.calls.find(([text]) => text.includes('SET "status"=$5')) ?? ["", []]
    const statement = normalizedSql(sql)
    expect(statement).toContain('"status"=\'in_progress\' OR ("status"=\'waiting_for_user\' AND $5=\'waiting_for_user\')')
    expect(statement).toContain('"revision"="revision"+CASE WHEN "status"=$5 THEN 0 ELSE 1 END')
    expect(statement).toContain('"userId"=$7')
    expect(statement).toContain('"leaseExpiresAt">$6')
    expect(params).toEqual([current.turnId, current.sessionId, current.ownerId, current.leaseVersion, "waiting_for_user", now, current.userId])
  })

  it("releases a matching persisted approval wait with the same live fence", async () => {
    const fake = fakePool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }
    await expect(releaseTurnLease(fake.pool, current, "waiting_for_approval", now)).resolves.toBe(true)
    const [sql, params] = fake.calls.find(([text]) => text.includes('SET "status"=$5')) ?? ["", []]
    const statement = normalizedSql(sql)
    expect(statement).toContain('"status"=\'waiting_for_approval\' AND $5=\'waiting_for_approval\'')
    expect(statement).toContain('"revision"="revision"+CASE WHEN "status"=$5 THEN 0 ELSE 1 END')
    expect(statement).toContain('"leaseOwnerId"=$3')
    expect(statement).toContain('"leaseVersion"=$4')
    expect(statement).toContain('"leaseExpiresAt">$6')
    expect(params).toEqual([current.turnId, current.sessionId, current.ownerId, current.leaseVersion, "waiting_for_approval", now, current.userId])
  })

  it("cancels accepted, queued, and consumed follow-ups in the same failed Turn release", async () => {
    const fake = fakePool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(releaseTurnLease(fake.pool, current, "failed", now)).resolves.toBe(true)

    const turnWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_turns"'))
    const inputWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_inputs"'))
    expect(turnWrite).toBeGreaterThan(-1)
    expect(inputWrite).toBeGreaterThan(turnWrite)
    const statement = normalizedSql(fake.calls[inputWrite]?.[0] ?? "")
    expect(statement).toContain('"delivery"=\'follow_up\'')
    expect(statement).toContain('"status" IN (\'accepted\',\'queued\',\'consumed\')')
    expect(statement).not.toContain('"consumedByStepId" IS NULL')
    expect(fake.calls[inputWrite]?.[1]).toEqual([current.sessionId, current.userId, current.turnId, now])
  })

  it("cancels already-claimed follow-ups in the fenced shutdown interruption", async () => {
    const fake = fakePool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(interruptTurnLease(fake.pool, current, now)).resolves.toBe(true)

    const turnWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_turns"'))
    const inputWrite = fake.calls.findIndex(([sql]) => sql.includes('UPDATE "agent_inputs"'))
    expect(inputWrite).toBeGreaterThan(turnWrite)
    expect(fake.calls[inputWrite]?.[0]).toContain('"status" IN (\'accepted\', \'queued\', \'consumed\')')
    expect(fake.calls[inputWrite]?.[0]).toContain('"cancelledAt" IS NULL')
  })

  it("treats release as idempotent after an atomic completed Turn receipt", async () => {
    const calls: string[] = []
    const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push(sql)
      if (sql.includes('SELECT session."id"')) return { rows: [{ id: "session_1" }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_turns"')) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT "id" FROM "agent_turns"') && sql.includes(`"status"='completed'`)
        && sql.includes('"leaseOwnerId" IS NULL') && sql.includes('"leaseExpiresAt" IS NULL')) {
        const exactIdentity = values?.[0] === row.id && values[1] === row.sessionId && values[2] === row.userId && values[3] === row.leaseVersion
        return exactIdentity ? { rows: [{ id: row.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn(async () => client) } as unknown as LeasePool
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(releaseTurnLease(pool, current, "completed", now)).resolves.toBe(true)

    expect(calls.filter(sql => sql.includes('UPDATE "agent_turns"'))).toHaveLength(1)
    expect(calls.some(sql => sql.includes('UPDATE "agent_inputs"'))).toBe(false)
    const receipt = calls.find(sql => sql.includes('SELECT "id" FROM "agent_turns"'))
    expect(normalizedSql(receipt ?? "")).toContain('"status"=\'completed\' AND "leaseOwnerId" IS NULL AND "leaseExpiresAt" IS NULL')
  })

  it("treats a failed release as idempotent only for the exact persisted no-progress terminal receipt", async () => {
    const fake = noProgressReceiptPool()
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    await expect(releaseTurnLease(fake.pool, current, "failed", now)).resolves.toBe(true)

    const [sql, values] = fake.calls.find(([text]) => text.includes('FROM "agent_turns" AS turn')) ?? ["", []]
    expect(values).toEqual([current.turnId, current.sessionId, current.userId, current.leaseVersion])
    expect(sql).toContain('JOIN "sub_agent_tasks" AS root')
    expect(sql).toContain('JOIN "agent_events" AS no_progress')
    expect(sql).toContain('JOIN "agent_events" AS turn_failed')
    expect(sql).toContain('turn."status" = \'failed\' AND turn."error" = \'no_progress\'')
    expect(sql).toContain('root."status" = \'failed\' AND root."failureReason" = \'no_progress\'')
    expect(fake.calls.at(-1)?.[0]).toBe("COMMIT")
  })

  type LeaseIdentityOverrides = Partial<Pick<TurnLease, "turnId" | "sessionId" | "userId" | "leaseVersion">>
  type PersistedFailureOverrides = Partial<PersistedFailure>
  const mismatchCases: ReadonlyArray<readonly [string, LeaseIdentityOverrides, PersistedFailureOverrides]> = [
    ["Turn id", { turnId: "turn_other" }, {}],
    ["session id", { sessionId: "session_other" }, {}],
    ["user id", { userId: "user_other" }, {}],
    ["lease version", { leaseVersion: row.leaseVersion + 1 }, {}],
    ["Turn status", {}, { turnStatus: "completed" }],
    ["Turn failure reason", {}, { turnError: "provider_failure" }],
    ["root status", {}, { rootStatus: "running" }],
    ["root failure reason", {}, { rootFailureReason: "other_failure" }],
    ["terminal event receipt", {}, { terminalEvents: false }],
  ]
  it.each(mismatchCases)("rejects a no-progress retry with a mismatched %s", async (_name, currentOverrides, persistedOverrides) => {
    const fake = noProgressReceiptPool(persistedOverrides)
    const current: TurnLease = {
      ...payload, ...currentOverrides, userId: currentOverrides.userId ?? row.userId,
      leaseVersion: currentOverrides.leaseVersion ?? row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt,
    }

    await expect(releaseTurnLease(fake.pool, current, "failed", now)).resolves.toBe(false)
    expect(fake.calls.at(-1)?.[0]).toBe("ROLLBACK")
  })

  it("can fence an already-expired heartbeat before a scanner reclaims it", async () => {
    const fake = fakePool([row])
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }
    await expect(interruptTurnLease(fake.pool, current, now)).resolves.toBe(true)
    expect(fake.calls.some(([sql]) => sql.includes("leaseOwnerId\" IS NULL"))).toBe(true)
  })

  it.each(["renew", "expire", "release", "interrupt"] as const)("fails closed without a Turn write when the session is archived (%s)", async (operation) => {
    const fake = fakePool([row], "archived")
    const current: TurnLease = { ...payload, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: now, leaseExpiresAt: row.leaseExpiresAt }

    if (operation === "renew") await expect(renewTurnLease(fake.pool, current, now)).resolves.toBeNull()
    if (operation === "expire") await expect(expireTurnLease(fake.pool, current, now)).resolves.toBe(false)
    if (operation === "release") await expect(releaseTurnLease(fake.pool, current, "completed", now)).resolves.toBe(false)
    if (operation === "interrupt") await expect(interruptTurnLease(fake.pool, current, now)).resolves.toBe(false)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
  })
})
