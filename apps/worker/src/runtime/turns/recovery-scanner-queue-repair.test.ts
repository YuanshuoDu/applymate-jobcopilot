import { beforeEach, describe, expect, it, vi } from "vitest"

const dispatchRecovery = vi.hoisted(() => ({ hasVerifiedSubmitted: vi.fn(), nominations: vi.fn() }))

vi.mock("./active-reviewed-fill-dispatch-recovery.js", () => ({
  hasVerifiedActiveReviewedFillSubmission: dispatchRecovery.hasVerifiedSubmitted,
  listActiveReviewedFillDispatchNominations: dispatchRecovery.nominations,
}))

import type { LeasePool } from "./lease.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { ensureQueuedTurnDispatches, prepareActiveReviewedFillDispatch, stageActiveReviewedFillDispatches } from "./recovery-scanner-queue-repair.js"
import { attachTurnDispatchStateProbe, turnJobId, type TurnDispatchQueue } from "./recovery-scanner-common.js"
import { readActiveReviewedFillReclaimReceipt, type ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import { armActiveReviewedFillDispatchLink, type ActiveReviewedFillDispatchLink } from "./active-reviewed-fill-dispatch-link.js"

vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({ readActiveReviewedFillReclaimReceipt: vi.fn() }))
vi.mock("./active-reviewed-fill-dispatch-link.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./active-reviewed-fill-dispatch-link.js")>(),
  armActiveReviewedFillDispatchLink: vi.fn(),
}))

beforeEach(() => {
  dispatchRecovery.hasVerifiedSubmitted.mockReset().mockResolvedValue(true)
  dispatchRecovery.nominations.mockReset().mockResolvedValue([])
  vi.mocked(readActiveReviewedFillReclaimReceipt).mockReset()
  vi.mocked(armActiveReviewedFillDispatchLink).mockReset()
})

type DispatchState = { id: string; idempotencyKey: string; aggregateId: string; attemptCount: number; publishedAt: string | null; payload: unknown }
type ReservedPrivateRow = { idempotencyKey: string; topic: string }

function fixture(initial: DispatchState | null = {
  id: "dispatch_1", idempotencyKey: "turn-dispatch:turn_1", aggregateId: "session_1",
  attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00", payload: {},
}, turn: { source?: string; executionMode?: string | null } = {}, privateRows: ReservedPrivateRow[] = []) {
  const state: { dispatch: DispatchState | null; privateRows: ReservedPrivateRow[] } = { dispatch: initial, privateRows }
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0, command: sql }
      if (sql.includes("AS reclaim") && sql.includes("AS captured") && sql.includes("AS linked")) {
        return { rows: [{ reclaim: false, captured: false, linked: false }], rowCount: 1 }
      }
      if (sql.includes('SELECT dispatch."id", dispatch."aggregateId"') && sql.includes('FROM "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        return dispatch && dispatch.publishedAt === null
          ? { rows: [{ ...dispatch }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT dispatch."id" FROM "agent_outbox" AS dispatch')) {
        const dispatch = state.dispatch
        return dispatch && dispatch.publishedAt === null ? { rows: [{ id: dispatch.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT turn."id"') && sql.includes('FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE OF turn, turnSession")) {
        return { rows: [{ id: "turn_1", sessionId: "session_1", userId: "user_1", rootTaskId: "root_1",
          source: "user", executionMode: "canonical_task_graph", status: "queued", leaseOwnerId: null,
          leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 1, revision: 1, completedAt: null, error: null }], rowCount: 1 }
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
        const reserved = ["reviewed-fill-terminal-only:turn_1", "reviewed-fill-terminal-only-recovery:turn_1"]
        if (state.privateRows.some(row => reserved.includes(row.idempotencyKey))) return { rows: [], rowCount: 0 }
        if (!state.dispatch) {
          state.dispatch = { id: String(params?.[0]), idempotencyKey: String(params?.[3]), aggregateId: "session_1",
            attemptCount: 0, publishedAt: null, payload: params?.[4] }
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) {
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
      if (sql.includes('SET "publishedAt" = CURRENT_TIMESTAMP') && sql.includes('RETURNING "id"')) {
        const dispatch = state.dispatch
        const matches = dispatch && dispatch.id === params?.[0] && dispatch.aggregateId === params?.[1]
          && dispatch.idempotencyKey === params?.[3] && dispatch.attemptCount === params?.[4]
          && JSON.stringify(dispatch.payload) === params?.[5] && dispatch.publishedAt === null
        if (matches && dispatch) {
          state.dispatch = { ...dispatch, attemptCount: dispatch.attemptCount + 1, publishedAt: "2026-09-24 01:01:00.000000+00" }
          return { rows: [{ id: dispatch.id }], rowCount: 1 }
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

function activePreparationPool(ownerRows: Array<{ id: string; sessionId: string; userId: string }> = [
  { id: "turn_1", sessionId: "session_1", userId: "user_1" },
]) {
  const events: string[] = []
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql === "BEGIN") events.push("begin")
      else if (sql.includes('FROM "agent_turns" AS turn')) {
        events.push("discover-owner")
        return { rows: ownerRows, rowCount: ownerRows.length }
      } else if (sql.includes("set_config('app.user_id'")) events.push("set-tenant")
      else if (sql.includes("pg_advisory_xact_lock")) events.push("source-fence")
      else if (sql.includes("pg_current_xact_id()::text AS transaction_id")) events.push("verify-fence")
      else if (sql === "COMMIT") events.push("commit")
      else if (sql === "ROLLBACK") events.push("rollback")
      else throw new Error("unexpected SQL in active preparation harness")
      return { rows: [{ transaction_id: "77" }], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  return { pool, client, events }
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

  it.each([
    { label: "an exact private receipt", row: { idempotencyKey: "reviewed-fill-terminal-only:turn_1", topic: "agent.reviewed-fill.terminal-only-resume.v1" } },
    { label: "a malformed private companion topic", row: { idempotencyKey: "reviewed-fill-terminal-only-recovery:turn_1", topic: "agent.reviewed-fill.invalid.v1" } },
  ])("does not synthesize a replacement dispatch for $label", async ({ row }) => {
    const fake = fixture(null, {}, [row])
    const queue: TurnDispatchQueue = { add: vi.fn() }

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "recovery_private", 10)).resolves.toBe(0)

    const insert = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "agent_outbox"'))
    expect(insert?.[0]).toContain('private_receipt."idempotencyKey" IN')
    expect(insert?.[0]).not.toContain('private_receipt."topic"')
    expect(fake.state.dispatch).toBeNull()
  })

  it("prepares one exact active generation under the source fence without publishing it", async () => {
    const fake = activePreparationPool()
    const reclaim = { outboxId: "reclaim-physical", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn_1:5:exec_1",
      receipt: { userId: "user_1", sessionId: "session_1", turnId: "turn_1" } } as ActiveReviewedFillReclaimRecord
    const link = { schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed",
      reclaimOutboxId: reclaim.outboxId, reclaimIdempotencyKey: reclaim.idempotencyKey, userId: "user_1",
      sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", turnOwnerId: "worker_old",
      queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
      queuedLeaseVersion: 6, queuedRevision: 20, priorDispatchId: "dispatch_1", priorDispatchKey: "turn-dispatch:turn_1",
      priorDispatchOwnerId: "worker_old", priorDispatchAttemptCount: 11, priorDispatchPublishedAt: new Date(0).toISOString(),
      dispatchId: "dispatch_1", dispatchKey: "turn-dispatch:turn_1", dispatchOwnerId: `active-reviewed-fill-recovery:${reclaim.outboxId}`,
      dispatchGeneration: 12 } as ActiveReviewedFillDispatchLink
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockImplementation(async (_client, scope) => {
      fake.events.push("read-reclaim")
      expect(scope).toEqual({ userId: "user_1", sessionId: "session_1", turnId: "turn_1" })
      return reclaim
    })
    vi.mocked(armActiveReviewedFillDispatchLink).mockImplementation(async (_client, basis) => {
      fake.events.push("arm-companion")
      expect(basis).toBe(reclaim)
      return link
    })

    const result = await prepareActiveReviewedFillDispatch(fake.pool, { sessionId: "session_1", turnId: "turn_1" })

    expect(result).toEqual({ link, payload: { turnId: "turn_1", sessionId: "session_1", ownerId: link.dispatchOwnerId },
      jobId: turnJobId("turn_1", 12) })
    expect(fake.events).toEqual(["begin", "discover-owner", "set-tenant", "source-fence", "verify-fence", "read-reclaim", "arm-companion", "commit"])
    expect(dispatchRecovery.hasVerifiedSubmitted).toHaveBeenCalledWith(expect.anything(), reclaim.receipt)
    expect(fake.client.release).toHaveBeenCalledOnce()
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes("queue.add"))).toBe(false)
  })

  it.each([
    { label: "missing", rows: [] as Array<{ id: string; sessionId: string; userId: string }> },
    { label: "ambiguous", rows: [
      { id: "turn_1", sessionId: "session_1", userId: "user_1" },
      { id: "turn_1", sessionId: "session_1", userId: "user_2" },
    ] },
  ])("does not arm when the initial owner lookup is $label", async ({ rows }) => {
    const fake = activePreparationPool(rows)

    await expect(prepareActiveReviewedFillDispatch(fake.pool, { sessionId: "session_1", turnId: "turn_1" })).resolves.toBeNull()

    expect(readActiveReviewedFillReclaimReceipt).not.toHaveBeenCalled()
    expect(armActiveReviewedFillDispatchLink).not.toHaveBeenCalled()
    expect(fake.events).toEqual(["begin", "discover-owner", "commit"])
  })

  it("does not arm a missing private reclaim receipt", async () => {
    const fake = activePreparationPool()
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockImplementation(async () => {
      fake.events.push("read-reclaim")
      return null
    })

    await expect(prepareActiveReviewedFillDispatch(fake.pool, { sessionId: "session_1", turnId: "turn_1" })).resolves.toBeNull()

    expect(armActiveReviewedFillDispatchLink).not.toHaveBeenCalled()
    expect(fake.events).toEqual(["begin", "discover-owner", "set-tenant", "source-fence", "verify-fence", "read-reclaim", "commit"])
  })

  it("does not reserve a dispatch when the exact submitted checkpoint has drifted", async () => {
    const fake = activePreparationPool()
    const reclaim = { outboxId: "reclaim-physical", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn_1:5:exec_1",
      receipt: { userId: "user_1", sessionId: "session_1", turnId: "turn_1" } } as ActiveReviewedFillReclaimRecord
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockResolvedValue(reclaim)
    dispatchRecovery.hasVerifiedSubmitted.mockResolvedValue(false)

    await expect(prepareActiveReviewedFillDispatch(fake.pool, { sessionId: "session_1", turnId: "turn_1" })).resolves.toBeNull()

    expect(armActiveReviewedFillDispatchLink).not.toHaveBeenCalled()
    expect(fake.events).toEqual(["begin", "discover-owner", "set-tenant", "source-fence", "verify-fence", "commit"])
  })

  it("retries a crash cut before link staging and reserves only one deterministic generation", async () => {
    const fake = activePreparationPool()
    const reclaim = { outboxId: "reclaim-physical", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn_1:5:exec_1",
      receipt: { userId: "user_1", sessionId: "session_1", turnId: "turn_1" } } as ActiveReviewedFillReclaimRecord
    const link = { schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed",
      reclaimOutboxId: reclaim.outboxId, reclaimIdempotencyKey: reclaim.idempotencyKey, userId: "user_1",
      sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", turnOwnerId: "worker_old",
      queuedStatus: "queued", queuedLeaseOwnerId: null, queuedLeaseStartedAt: null, queuedLeaseExpiresAt: null,
      queuedLeaseVersion: 6, queuedRevision: 20, priorDispatchId: "dispatch_1", priorDispatchKey: "turn-dispatch:turn_1",
      priorDispatchOwnerId: "worker_old", priorDispatchAttemptCount: 11, priorDispatchPublishedAt: new Date(0).toISOString(),
      dispatchId: "dispatch_1", dispatchKey: "turn-dispatch:turn_1", dispatchOwnerId: `active-reviewed-fill-recovery:${reclaim.outboxId}`,
      dispatchGeneration: 12 } as ActiveReviewedFillDispatchLink
    dispatchRecovery.nominations.mockResolvedValue([{ sessionId: "session_1", turnId: "turn_1" }])
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockResolvedValue(reclaim)
    vi.mocked(armActiveReviewedFillDispatchLink).mockResolvedValueOnce(null).mockResolvedValueOnce(link)

    await expect(stageActiveReviewedFillDispatches(fake.pool, 10)).resolves.toBe(0)
    await expect(stageActiveReviewedFillDispatches(fake.pool, 10)).resolves.toBe(1)

    expect(dispatchRecovery.nominations).toHaveBeenNthCalledWith(1, fake.pool, 10)
    expect(armActiveReviewedFillDispatchLink).toHaveBeenCalledTimes(2)
    expect(turnKey("turn_1", 12)).toBe("agent-turn-dHVybl8x-12")
  })

  it("rolls back if the armed link contradicts its tenant or Turn scope", async () => {
    const fake = activePreparationPool()
    const reclaim = { outboxId: "reclaim-physical", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn_1:5:exec_1",
      receipt: { userId: "user_1", sessionId: "session_1", turnId: "turn_1" } } as ActiveReviewedFillReclaimRecord
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockImplementation(async () => {
      fake.events.push("read-reclaim")
      return reclaim
    })
    vi.mocked(armActiveReviewedFillDispatchLink).mockImplementation(async () => {
      fake.events.push("arm-companion")
      return { userId: "foreign_user", sessionId: "session_1", turnId: "turn_1" } as ActiveReviewedFillDispatchLink
    })

    await expect(prepareActiveReviewedFillDispatch(fake.pool, { sessionId: "session_1", turnId: "turn_1" }))
      .rejects.toThrow("active_reviewed_fill_dispatch_link_scope_mismatch")

    expect(fake.events).toEqual(["begin", "discover-owner", "set-tenant", "source-fence", "verify-fence", "read-reclaim", "arm-companion", "rollback"])
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("keeps the preparation seam dormant in ordinary queue repair", async () => {
    vi.mocked(readActiveReviewedFillReclaimReceipt).mockClear()
    vi.mocked(armActiveReviewedFillDispatchLink).mockClear()
    const fake = fixture()
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("active") }

    await ensureQueuedTurnDispatches(fake.pool, queue, "ordinary_recovery", 10)

    expect(readActiveReviewedFillReclaimReceipt).not.toHaveBeenCalled()
    expect(armActiveReviewedFillDispatchLink).not.toHaveBeenCalled()
    expect(queue.add).not.toHaveBeenCalled()
  })

  it("does not inspect or re-arm captured active origins through generic repair", async () => {
    const fake = fixture()
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("unknown") }
    fake.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 0 }
    })

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10)).resolves.toBe(0)

    const scan = fake.client.query.mock.calls.find(([sql]) => String(sql).includes('LEFT JOIN "agent_outbox" AS dispatch'))?.[0] ?? ""
    expect(scan).toContain("reviewed_fill_submit_generation_captured")
    expect(scan).toContain("active-reviewed-fill-reclaim:v1:")
    expect(scan).toContain("active-dispatch-link.v1")
    expect(queue.getJobState).not.toHaveBeenCalled()
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
  })

  it("keeps the active-origin reservation in the final lost-published repair CAS", async () => {
    const fake = fixture()
    const queue: TurnDispatchQueue = { add: vi.fn(), getJobState: vi.fn().mockResolvedValue("unknown") }
    fake.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) return { rows: [{ id: "turn_1", sessionId: "session_1",
        dispatchId: "dispatch_1", dispatchAttemptCount: 3, dispatchPublishedAt: "2026-09-24 01:00:00.123456+00" }], rowCount: 1 }
      if (sql.includes("FOR UPDATE OF session, turn")) return { rows: [{ id: "turn_1" }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) {
        expect(sql).toContain("reviewed_fill_submit_generation_captured")
        expect(sql).toContain("active-reviewed-fill-reclaim:v1:")
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    })

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10)).resolves.toBe(0)

    expect(queue.getJobState).toHaveBeenCalledOnce()
    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "agent_outbox" AS dispatch'))).toBe(true)
    expect(fake.state.dispatch).toMatchObject({ attemptCount: 3, publishedAt: "2026-09-24 01:00:00.123456+00" })
  })

  it("keeps the active-origin reservation in the final missing-dispatch INSERT CAS", async () => {
    const fake = fixture(null)
    const queue: TurnDispatchQueue = { add: vi.fn() }
    fake.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('LEFT JOIN "agent_outbox" AS dispatch')) return { rows: [{ id: "turn_1", sessionId: "session_1",
        dispatchId: null, dispatchAttemptCount: null, dispatchPublishedAt: null }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        expect(sql).toContain("reviewed_fill_submit_generation_captured")
        expect(sql).toContain("active-reviewed-fill-reclaim:v1:")
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    })

    await expect(ensureQueuedTurnDispatches(fake.pool, queue, "generic-owner", 10)).resolves.toBe(0)

    expect(fake.client.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.state.dispatch).toBeNull()
    expect(queue.add).not.toHaveBeenCalled()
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
