import { describe, expect, it, vi } from "vitest"

import type { LeasePool } from "./lease.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { ensureQueuedTurnDispatches } from "./recovery-scanner-queue-repair.js"
import { TURN_DISPATCH_LINEAGE_ERROR, attachTurnDispatchStateProbe, turnJobId, type TurnDispatchQueue } from "./recovery-scanner-common.js"

type DispatchState = {
  id: string
  topic: string
  aggregateId: string
  idempotencyKey: string
  attemptCount: number
  publishedAt: string | null
  lastError: string | null
  payload: unknown
}

function fixture(initial: DispatchState | null = {
  id: "dispatch_1", topic: "agent.turn.dispatch", aggregateId: "session_1", idempotencyKey: "turn-dispatch:turn_1",
  attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00", lastError: null, payload: {},
}, turn: { source?: string; executionMode?: string | null } = {}) {
  const state: { dispatch: DispatchState | null } = { dispatch: initial }
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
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
        return {
          rows: modeAllowsRecovery ? [{
            id: "turn_1", sessionId: "session_1", dispatchId: dispatch?.id ?? null,
            dispatchAttemptCount: dispatch?.attemptCount ?? null,
            dispatchPublishedAt: dispatch?.publishedAt ?? null,
          }] : [],
          rowCount: modeAllowsRecovery ? 1 : 0,
        }
      }
      if (sql.includes('SELECT turn."id" FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE OF session, turn")) {
        return { rows: [{ id: "turn_1" }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        if (!state.dispatch) {
          state.dispatch = {
            id: String(params?.[0]), topic: String(params?.[1]), aggregateId: String(params?.[2]),
            idempotencyKey: String(params?.[3]), attemptCount: 0, publishedAt: null, lastError: null,
            payload: typeof params?.[4] === "string" ? JSON.parse(params[4]) as unknown : params?.[4],
          }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        const matchesSnapshot = dispatch !== null && dispatch.id === params?.[1]
          && dispatch.attemptCount === params?.[5]
          && dispatch.publishedAt === params?.[6]
          && dispatch.lastError === null
        if (dispatch && matchesSnapshot) {
          state.dispatch = {
            ...dispatch,
            attemptCount: dispatch.attemptCount + 1,
            publishedAt: null,
            lastError: null,
            payload: typeof params?.[0] === "string" ? JSON.parse(params[0]) as unknown : params?.[0],
          }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP') && sql.includes('"attemptCount" = $5')) {
        const dispatch = state.dispatch
        if (dispatch && dispatch.id === params?.[0] && dispatch.topic === params?.[1]
          && dispatch.idempotencyKey === params?.[2] && dispatch.aggregateId === params?.[3]
          && dispatch.attemptCount === params?.[4] && dispatch.publishedAt === null) {
          state.dispatch = { ...dispatch, attemptCount: dispatch.attemptCount + 1,
            publishedAt: "2026-09-24 01:01:00.000000+00", lastError: null }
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

  it.each([TURN_DISPATCH_LINEAGE_ERROR, "unrecognized_dispatch_error"] as const)(
    "does not re-arm a published row quarantined after the queue-state probe with %s",
    async lastError => {
      const fake = fixture()
      const queue: TurnDispatchQueue = {
        add: vi.fn(),
        getJobState: vi.fn(async () => {
          if (fake.state.dispatch) fake.state.dispatch = { ...fake.state.dispatch, lastError }
          return "unknown" as const
        }),
      }

      await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_race", 50)).resolves.toBe(0)

      expect(queue.getJobState).toHaveBeenCalledWith(turnKey("turn_1", 2))
      expect(fake.state.dispatch).toMatchObject({
        attemptCount: 3,
        publishedAt: "2026-09-24 01:00:00.123456+00",
        lastError,
      })
      const update = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))
      expect(update?.[0]).toContain('dispatch."lastError" IS NULL')
    },
  )

  it("does not re-arm a published row when queue state cannot be inspected", async () => {
    const fake = fixture()
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_3", 50)).resolves.toBe(0)

    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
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
