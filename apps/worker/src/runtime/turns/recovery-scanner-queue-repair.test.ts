import { describe, expect, it, vi } from "vitest"

import type { LeasePool } from "./lease.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { ensureQueuedTurnDispatches } from "./recovery-scanner-queue-repair.js"
import { attachTurnDispatchStateProbe, turnJobId, type TurnDispatchQueue } from "./recovery-scanner-common.js"

type DispatchState = { id: string; attemptCount: number; publishedAt: string | null; payload: unknown; topic?: string; aggregateId?: string; idempotencyKey?: string }

function fixture(initial: DispatchState | null = {
  id: "dispatch_1", attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00", payload: {},
}, turn: { source?: string; executionMode?: string | null } = {}, captured = false) {
  const state: { dispatch: DispatchState | null; captured: boolean; captureAtLateCas: boolean } = {
    dispatch: initial, captured, captureAtLateCas: false,
  }
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT") && sql.includes('FROM "application_tasks" AS app') && sql.includes('"application_task_events"')) {
        return { rows: [{ found: state.captured }], rowCount: 1 }
      }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"') && sql.includes('FROM "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        return dispatch && dispatch.publishedAt === null
          ? { rows: [{ ...dispatch, aggregateId: "session_1" }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT dispatch."id" FROM "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        return dispatch && dispatch.publishedAt === null ? { rows: [{ id: dispatch.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT turn."id"') && sql.includes('FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE OF turn, turnSession")) {
        return { rows: [{ id: "turn_1" }], rowCount: 1 }
      }
      if (sql.includes('SELECT session."id" FROM "agent_sessions" AS session')) return { rows: [{ id: "session_1" }], rowCount: 1 }
      if (sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        const modeAllowsRecovery = turn.source !== "automation" || turn.executionMode === "canonical_task_graph"
        const malformedReservedKey = dispatch?.idempotencyKey === "turn-dispatch:turn_1"
          && typeof dispatch.payload === "object" && dispatch.payload !== null
          && "ownerId" in dispatch.payload && typeof dispatch.payload.ownerId === "string"
          && dispatch.payload.ownerId.startsWith("active-reviewed-fill-recovery:")
        const exactKeyGuard = sql.includes('reservedDispatch."idempotencyKey" = \'turn-dispatch:\' || turn."id"')
        if (malformedReservedKey && exactKeyGuard) return { rows: [], rowCount: 0 }
        const joinMatches = !dispatch || ((dispatch.topic ?? "agent.turn.dispatch") === "agent.turn.dispatch"
          && (dispatch.aggregateId ?? "session_1") === "session_1"
          && (dispatch.idempotencyKey ?? "turn-dispatch:turn_1") === "turn-dispatch:turn_1")
        return {
          rows: modeAllowsRecovery ? [{
            id: "turn_1", sessionId: "session_1", userId: "user_1", dispatchId: joinMatches ? dispatch?.id ?? null : null,
            dispatchAttemptCount: joinMatches ? dispatch?.attemptCount ?? null : null,
            dispatchPublishedAt: joinMatches ? dispatch?.publishedAt ?? null : null,
            dispatchPayload: joinMatches ? dispatch?.payload ?? null : null,
          }] : [],
          rowCount: modeAllowsRecovery ? 1 : 0,
        }
      }
      if (sql.includes('SELECT turn."id" FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE OF session, turn")) {
        return { rows: [{ id: "turn_1" }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        if (!state.dispatch) {
          state.dispatch = { id: String(params?.[0]), attemptCount: 0, publishedAt: null, payload: params?.[4] }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) {
        if (state.captureAtLateCas) {
          state.captured = true
          return { rows: [], rowCount: 0 }
        }
        const dispatch = state.dispatch
        const matchesSnapshot = dispatch !== null && dispatch.id === params?.[1]
          && dispatch.attemptCount === params?.[5]
          && dispatch.publishedAt === params?.[6]
        if (dispatch && matchesSnapshot) {
          state.dispatch = {
            ...dispatch,
            attemptCount: dispatch.attemptCount + 1,
            publishedAt: null,
            payload: typeof params?.[0] === "string" ? JSON.parse(params[0]) as unknown : params?.[0],
          }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP') && sql.includes('WHERE "id" = $1 AND "publishedAt" IS NULL')) {
        const dispatch = state.dispatch
        if (dispatch && dispatch.id === params?.[0] && dispatch.publishedAt === null) {
          state.dispatch = { ...dispatch, attemptCount: dispatch.attemptCount + 1, publishedAt: "2026-09-24 01:01:00.000000+00" }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  return { pool, state, client }
}

const turnKey = (turnId: string, generation?: number) => turnJobId(turnId, generation)

function queueWithBullMqState(state: string) {
  const getState = vi.fn().mockResolvedValue(state)
  const getJob = vi.fn().mockResolvedValue({ getState })
  const source = { add: vi.fn(), getJob }
  const queue = attachTurnDispatchStateProbe(source)
  return { queue, getJob, getState }
}

describe("queued Turn dispatch repair", () => {
  // BullMQ's getStateV2 maps both the normal wait and global paused Redis lists to "waiting".
  it.each(["waiting", "active", "delayed", "prioritized", "waiting-children"] as const)(
    "preserves the published generation while BullMQ reports %s",
    async state => {
      const fake = fixture()
      const probe = queueWithBullMqState(state)
      const queue: TurnDispatchQueue = probe.queue

      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_1", 50)).resolves.toBe(0)
      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_1", 50)).resolves.toBe(0)

      expect(probe.getJob).toHaveBeenCalledWith(turnKey("turn_1", 2))
      expect(probe.getState).toHaveBeenCalledTimes(2)
      expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
      expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
    },
  )

  it.each(["unknown", "completed", "failed"] as const)(
    "re-arms a published generation when BullMQ reports %s and the queued Turn remains eligible",
    async state => {
      const fake = fixture()
      const probe = queueWithBullMqState(state)
      const queue: TurnDispatchQueue = probe.queue

      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_2", 50)).resolves.toBe(1)

      expect(probe.getJob).toHaveBeenCalledWith(turnKey("turn_1", 2))
      expect(probe.getState).toHaveBeenCalledOnce()
      expect(fake.state.dispatch).toMatchObject({ attemptCount: 4, publishedAt: null })
      expect(turnKey("turn_1", Number(fake.state.dispatch?.attemptCount))).toBe(turnKey("turn_1", 4))
      const update = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))
      expect(update?.[0]).toContain('dispatch."attemptCount" = $6 AND dispatch."publishedAt" = $7::timestamptz')
      expect(update?.[0]).toContain('turn."status" = \'queued\' AND turn."leaseOwnerId" IS NULL')
      expect(update?.[1]).toEqual(expect.arrayContaining(["dispatch_1", 3, "2026-09-24 01:00:00.123456+00"]))
      const turnLock = fake.client.query.mock.calls.find(([sql]) => String(sql).includes("FOR UPDATE OF session, turn"))
      expect(turnLock?.[0]).toContain('turn."status" = \'queued\' AND turn."leaseOwnerId" IS NULL')
      expect(turnLock?.[0]).not.toContain('controlGate')
    },
  )

  it("re-arms an exhausted retained job under a new runnable generation", async () => {
    const fake = fixture()
    const probe = queueWithBullMqState("failed")

    await expect(ensureQueuedTurnDispatches(fake.pool, probe.queue, "recovery_4", 50)).resolves.toBe(1)
    await expect(dispatchPendingTurnOutbox(fake.pool, probe.queue)).resolves.toBe(1)

    expect(probe.getJob).toHaveBeenCalledWith(turnKey("turn_1", 2))
    expect(probe.queue.add).toHaveBeenCalledWith(
      "turn",
      { turnId: "turn_1", sessionId: "session_1", ownerId: "recovery_4" },
      { jobId: turnKey("turn_1", 4), attempts: 5 },
    )
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 5, publishedAt: "2026-09-24 01:01:00.000000+00" })
  })

  it("uses the dispatch snapshot CAS so concurrent missing-job scans re-arm only once", async () => {
    const fake = fixture()
    let releaseProbes!: () => void
    const bothProbed = new Promise<void>(resolve => { releaseProbes = resolve })
    let probes = 0
    const queue: TurnDispatchQueue = {
      add: vi.fn(),
      getJobState: vi.fn(async () => {
        probes += 1
        if (probes === 2) releaseProbes()
        await bothProbed
        return "unknown" as const
      }),
    }

    const outcomes = await Promise.all([
      ensureQueuedTurnDispatches(fake.pool, queue, "recovery_a", 50),
      ensureQueuedTurnDispatches(fake.pool, queue, "recovery_b", 50),
    ])

    expect(outcomes.sort()).toEqual([0, 1])
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 4, publishedAt: null })
    expect(fake.client.query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toHaveLength(2)
  })

  it("does not re-arm if the Turn becomes claimed before the CAS transaction", async () => {
    const fake = fixture()
    fake.client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) {
        return { rows: [{ id: "turn_1", sessionId: "session_1", dispatchId: "dispatch_1", dispatchAttemptCount: 3, dispatchPublishedAt: "2026-09-24 01:00:00.123456+00" }], rowCount: 1 }
      }
      if (sql.includes("FOR UPDATE OF session, turn")) return { rows: [], rowCount: 0 }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("unknown") }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_1", 50)).resolves.toBe(0)

    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
  })

  it("does not re-arm a published row when queue state cannot be inspected", async () => {
    const fake = fixture()
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_3", 50)).resolves.toBe(0)

    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
  })

  it("does not generically re-arm a captured Turn when the private receipt is unavailable", async () => {
    const fake = fixture(undefined, {}, true)
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

    const result = await ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10, true)
    expect(result).toBe(0)

    expect(queue.getJobState).toHaveBeenCalledWith(turnKey("turn_1", 2))
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
    const captureRead = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('"application_task_events"'))
    expect(captureRead?.[1]).toEqual(["turn_1", "session_1", "user_1", "reviewed_fill_submit_generation_captured"])
  })

  it("does not create a generic dispatch for a captured queued Turn with no exact outbox row", async () => {
    const fake = fixture(null, {}, true)
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10, true)).resolves.toBe(0)

    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('"application_task_events"'))).toBe(true)
  })

  it("keeps the opt-in capture check in the late re-arm CAS", async () => {
    const fake = fixture()
    fake.state.captureAtLateCas = true
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10, true)).resolves.toBe(0)

    const update = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))
    expect(update?.[0]).toContain('NOT EXISTS (SELECT 1 FROM "application_tasks" AS app')
    expect(update?.[0]).toContain('event."type" = $10')
    expect(update?.[1]?.[9]).toBe("reviewed_fill_submit_generation_captured")
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
  })

  it("excludes even a malformed reserved owner prefix before ordinary recovery", async () => {
    const fake = fixture({
      id: "dispatch_1", attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00",
      payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "active-reviewed-fill-recovery:" },
    })
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10)).resolves.toBe(0)

    expect(queue.getJobState).not.toHaveBeenCalled()
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('"application_task_events"'))).toBe(false)
    const scan = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('FROM "agent_turns" AS turn'))?.[0] ?? ""
    expect(scan).toContain('reservedDispatch."idempotencyKey" = \'turn-dispatch:\' || turn."id"')
    expect(scan).toContain('reservedDispatch."payload"->>\'ownerId\'')
    expect(scan).not.toContain('reservedDispatch."topic"')
    expect(scan).not.toContain('reservedDispatch."aggregateId"')
    expect(scan.indexOf('reservedDispatch."idempotencyKey"')).toBeLessThan(scan.indexOf("LIMIT $2"))
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
  })

  it("does not create a generic dispatch when a reserved key has malformed topic or aggregate metadata", async () => {
    const fake = fixture({
      id: "dispatch_1", attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00",
      payload: { turnId: "turn_1", sessionId: "session_1", ownerId: "active-reviewed-fill-recovery:reclaim_1" },
      topic: "malformed-topic", aggregateId: "foreign-session", idempotencyKey: "turn-dispatch:turn_1",
    })
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10)).resolves.toBe(0)

    const select = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('LEFT JOIN "agent_outbox" AS dispatch'))?.[0] ?? ""
    expect(select).toContain('reservedDispatch."idempotencyKey" = \'turn-dispatch:\' || turn."id"')
    expect(select).not.toContain('reservedDispatch."topic"')
    expect(select).not.toContain('reservedDispatch."aggregateId"')
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it.each([null, "legacy_pipeline_adapter"] as const)(
    "does not synthesize or re-arm an automation Turn with mode %s",
    async executionMode => {
      const fake = fixture(null, { source: "automation", executionMode })
      const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_automation", 10)).resolves.toBe(0)

      expect(queue.getJobState).not.toHaveBeenCalled()
      expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_outbox"'))).toBe(false)
      expect(fake.client.query.mock.calls[1]?.[0]).toContain('(turn."source" <> \'automation\' OR turn."executionMode" = \'canonical_task_graph\')')
    },
  )

  it.each([null, "legacy_pipeline_adapter"] as const)(
    "does not re-arm a published automation dispatch with mode %s",
    async executionMode => {
      const fake = fixture(undefined, { source: "automation", executionMode })
      const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_automation", 10)).resolves.toBe(0)

      expect(queue.getJobState).not.toHaveBeenCalled()
      expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
      expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
    },
  )

  it("repairs only an automation Turn already pinned canonical", async () => {
    const fake = fixture(null, { source: "automation", executionMode: "canonical_task_graph" })
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_automation", 10)).resolves.toBe(1)

    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('(turn."source" <> \'automation\' OR turn."executionMode" = \'canonical_task_graph\')'))).toBe(true)
  })

  it("re-arms only a canonical-pinned automation dispatch", async () => {
    const fake = fixture(undefined, { source: "automation", executionMode: "canonical_task_graph" })
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("failed") }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_automation", 10)).resolves.toBe(1)

    expect(queue.getJobState).toHaveBeenCalledOnce()
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 4, publishedAt: null })
    for (const [sql] of fake.client.query.mock.calls) {
      if (String(sql).includes("FOR UPDATE OF session, turn") || String(sql).includes('UPDATE "agent_outbox" AS dispatch')) {
        expect(sql).toContain('(turn."source" <> \'automation\' OR turn."executionMode" = \'canonical_task_graph\')')
      }
    }
  })
})
