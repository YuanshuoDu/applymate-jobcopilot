import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LeasePool } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"

const mocks = vi.hoisted(() => ({ reclaim: vi.fn(), link: vi.fn(), generation: vi.fn(), fence: vi.fn() }))
vi.mock("../../db/source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.fence }))
vi.mock("../../db/active-reviewed-fill-submit-generation.js", () => ({ readActiveReviewedFillSubmitGenerationReceipt: mocks.generation }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({ readActiveReviewedFillReclaimReceipt: mocks.reclaim }))
vi.mock("./active-reviewed-fill-dispatch-link.js", () => ({
  activeReviewedFillRecoveryOwner: (id: string) => "active-reviewed-fill-recovery:" + id,
  readActiveReviewedFillDispatchLinkForClaim: mocks.link,
}))

import { redriveActiveReviewedFillPublishedDispatches } from "./active-reviewed-fill-published-redrive.js"

const candidate = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", dispatchId: "dispatch-1" }
const receipt = {
  userId: candidate.userId, sessionId: candidate.sessionId, turnId: candidate.turnId, rootTaskId: "root-1",
  fillTurnId: candidate.turnId, applicationTaskId: "application-1", jobId: "job-1", workerTaskId: "worker-task-1",
  approvalId: "approval-1", constraintHash: "a".repeat(64), executionId: "execution-1", sourceTurnId: "source-turn-1",
  reservationId: "reservation-1", artifactHash: "b".repeat(64), consumedAt: "2026-12-01T10:00:00.000Z",
  rootAttemptCount: 1, turnOwnerId: "old-owner", turnLeaseVersion: 4, turnLeaseStartedAt: "2026-12-01T10:00:00.000Z",
  generationLeaseExpiresAt: "2026-12-01T10:01:00.000Z", turnRevision: 7, rootLeaseOwnerId: "old-owner",
  rootLeaseExpiresAt: "2026-12-01T10:01:00.000Z", fillerTaskId: "filler-1", fillerAttemptCount: 1, startEventId: "evt_execution-1",
}
const reclaim = { outboxId: "reclaim-1", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn-1:4:execution-1", receipt }
const link = {
  userId: candidate.userId, sessionId: candidate.sessionId, turnId: candidate.turnId, rootTaskId: "root-1",
  queuedLeaseVersion: 5, queuedRevision: 8, dispatchId: candidate.dispatchId, dispatchKey: "turn-dispatch:turn-1",
  dispatchOwnerId: "active-reviewed-fill-recovery:reclaim-1", dispatchGeneration: 2,
}
const payload = { turnId: candidate.turnId, sessionId: candidate.sessionId, ownerId: link.dispatchOwnerId }

function makePool(options: {
  stopped?: boolean; paused?: boolean; wrongOwner?: boolean; leaseVersion?: number; commitFailure?: boolean
  nominationRows?: (cursor: unknown) => unknown[]
} = {}) {
  const calls: string[] = []
  const bindings: Array<{ sql: string; count: number; values?: readonly unknown[] }> = []
  let commits = 0
  const client = {
    query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
      calls.push(sql)
      bindings.push({ sql, count: values?.length ?? 0, values })
      if (sql === "COMMIT") {
        commits += 1
        if (options.commitFailure && commits === 2) throw new Error("commit acknowledgement unavailable")
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("set_config")) return { rows: [], rowCount: 1 }
      if (sql.includes("public.nominate_active_reviewed_fill_redrive_candidates")) {
        const rows = options.nominationRows?.(values?.[0]) ?? [{ ...candidate }]
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: candidate.sessionId, userId: candidate.userId, status: "running" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"')) return { rows: [{
        id: candidate.turnId, sessionId: candidate.sessionId, userId: options.wrongOwner ? "other-user" : candidate.userId,
        rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph", status: "queued", error: null, completedAt: null,
        leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: options.leaseVersion ?? 5, revision: 8,
      }], rowCount: 1 }
      if (sql.includes('FROM "agent_events"') && sql.includes("turn.interrupted")) return { rows: options.stopped ? [{ ok: 1 }] : [], rowCount: options.stopped ? 1 : 0 }
      if (sql.includes('FROM "agent_events"')) return { rows: options.paused ? [{ ok: 1 }] : [], rowCount: options.paused ? 1 : 0 }
      if (sql.includes('FROM "agent_outbox"') && sql.includes("IN ($1,$2)")) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_outbox"') && sql.includes('WHERE "id"=$1')) return { rows: [{
        id: link.dispatchId, topic: "agent.turn.dispatch", aggregateId: candidate.sessionId, idempotencyKey: link.dispatchKey,
        payload, publishedAt: new Date("2026-12-01T10:02:00.000Z"), attemptCount: link.dispatchGeneration + 1, lastError: null,
      }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  return { pool, client, calls, bindings }
}

function configureProofs() {
  mocks.reclaim.mockResolvedValue(reclaim)
  mocks.link.mockResolvedValue(link)
  mocks.generation.mockResolvedValue({
    userId: receipt.userId, sessionId: receipt.sessionId, turnId: receipt.turnId, rootTaskId: receipt.rootTaskId,
    rootAttemptCount: receipt.rootAttemptCount, turnOwnerId: receipt.turnOwnerId, turnLeaseVersion: receipt.turnLeaseVersion,
    turnLeaseStartedAt: receipt.turnLeaseStartedAt, turnLeaseExpiresAt: receipt.generationLeaseExpiresAt,
    turnRevision: receipt.turnRevision, rootLeaseOwnerId: receipt.rootLeaseOwnerId, rootLeaseExpiresAt: receipt.rootLeaseExpiresAt,
    fillerTaskId: receipt.fillerTaskId, fillerAttemptCount: receipt.fillerAttemptCount, startEventId: receipt.startEventId,
  })
}

describe("published active reviewed Fill dispatch redrive", () => {
  beforeEach(() => {
    mocks.reclaim.mockReset()
    mocks.link.mockReset()
    mocks.generation.mockReset()
    mocks.fence.mockReset().mockResolvedValue(undefined)
    configureProofs()
  })

  it("advances past malformed nomination rows using the raw ordered dispatch cursor", async () => {
    const nominationRows = (cursor: unknown) => cursor === "dispatch-0"
      ? [{ ...candidate, dispatchId: "dispatch-1" }]
      : [{ ...candidate, userId: " ", dispatchId: "dispatch-0" }]
    const poisonedPage = makePool({ nominationRows })
    const queue = { getJob: vi.fn().mockResolvedValue(undefined), add: vi.fn() }
    await expect(redriveActiveReviewedFillPublishedDispatches(poisonedPage.pool, queue, 1)).resolves.toBe(0)
    expect(queue.add).not.toHaveBeenCalled()

    const nextPage = makePool({ nominationRows })
    await expect(redriveActiveReviewedFillPublishedDispatches(nextPage.pool, queue, 1)).resolves.toBe(1)
    const nomination = nextPage.bindings.find(({ sql }) => sql.includes("public.nominate_active_reviewed_fill_redrive_candidates"))
    expect(nomination?.sql).not.toContain('"payload"')
    expect(nomination?.values).toEqual(["dispatch-0", 1])
    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId(candidate.turnId, 2), attempts: 5 })
  })

  it("re-adds only the same generation after exact absence and is idempotent on replay", async () => {
    const fake = makePool()
    let job: { id: string; data: unknown } | undefined
    const queue = {
      getJob: vi.fn(async () => job),
      add: vi.fn(async (_name: string, data: unknown, opts: { jobId?: string }) => {
        job = { id: opts.jobId!, data }
      }),
    }

    await expect(redriveActiveReviewedFillPublishedDispatches(fake.pool, queue)).resolves.toBe(1)
    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId(candidate.turnId, 2), attempts: 5 })
    expect(fake.calls.some(sql => sql.startsWith("UPDATE") || sql.startsWith("INSERT"))).toBe(false)
    for (const { sql, count } of fake.bindings) {
      const positions = [...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1]))
      expect(Math.max(0, ...positions), sql.slice(0, 100)).toBeLessThanOrEqual(count)
    }

    const replay = makePool()
    await expect(redriveActiveReviewedFillPublishedDispatches(replay.pool, queue)).resolves.toBe(0)
    expect(queue.add).toHaveBeenCalledOnce()
  })

  it.each([
    ["Stop", { stopped: true }],
    ["pause", { paused: true }],
    ["foreign owner", { wrongOwner: true }],
    ["stale queued lease", { leaseVersion: 6 }],
  ] as const)("does not redrive after %s", async (_label, options) => {
    const fake = makePool(options)
    const queue = { getJob: vi.fn().mockResolvedValue(undefined), add: vi.fn() }
    await expect(redriveActiveReviewedFillPublishedDispatches(fake.pool, queue)).resolves.toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it("rejects a missing reclaim receipt, a drifted queued link, or a stale submission generation", async () => {
    const cases = [
      () => mocks.reclaim.mockResolvedValueOnce(null),
      () => mocks.link.mockResolvedValueOnce({ ...link, queuedRevision: link.queuedRevision + 1 }),
      () => mocks.generation.mockResolvedValueOnce({ userId: "foreign-user" }),
    ]
    for (const configureInvalidProof of cases) {
      configureInvalidProof()
      const fake = makePool()
      const queue = { getJob: vi.fn().mockResolvedValue(undefined), add: vi.fn() }
      await expect(redriveActiveReviewedFillPublishedDispatches(fake.pool, queue)).resolves.toBe(0)
      expect(queue.add).not.toHaveBeenCalled()
    }
  })

  it("does not treat a present, malformed, or unavailable Bull lookup as absence", async () => {
    for (const getJob of [
      vi.fn().mockResolvedValue({ id: turnJobId(candidate.turnId, 2), data: payload }),
      vi.fn().mockResolvedValue(null),
      vi.fn().mockRejectedValue(new Error("opaque")),
    ]) {
      const fake = makePool()
      const queue = { getJob, add: vi.fn() }
      await expect(redriveActiveReviewedFillPublishedDispatches(fake.pool, queue)).resolves.toBe(0)
      expect(queue.add).not.toHaveBeenCalled()
    }
  })

  it("keeps the generation idempotent when Redis accepted the job but the database commit acknowledgement is lost", async () => {
    const failed = makePool({ commitFailure: true })
    let job: { id: string; data: unknown } | undefined
    const queue = {
      getJob: vi.fn(async () => job),
      add: vi.fn(async (_name: string, data: unknown, opts: { jobId?: string }) => {
        job = { id: opts.jobId!, data }
      }),
    }
    await expect(redriveActiveReviewedFillPublishedDispatches(failed.pool, queue)).resolves.toBe(0)
    const retry = makePool()
    await expect(redriveActiveReviewedFillPublishedDispatches(retry.pool, queue)).resolves.toBe(0)
    expect(queue.add).toHaveBeenCalledOnce()
    expect(job?.id).toBe(turnJobId(candidate.turnId, link.dispatchGeneration))
  })

  it("retries an uncertain Redis acknowledgement with the same id and payload", async () => {
    const first = makePool()
    const second = makePool()
    let job: { id: string; data: unknown } | undefined
    const queue = {
      getJob: vi.fn(async () => job),
      add: vi.fn(async (_name: string, data: unknown, opts: { jobId?: string }) => {
        if (queue.add.mock.calls.length === 1) throw new Error("acknowledgement lost before acceptance")
        job = { id: opts.jobId!, data }
      }),
    }
    await expect(redriveActiveReviewedFillPublishedDispatches(first.pool, queue)).resolves.toBe(0)
    await expect(redriveActiveReviewedFillPublishedDispatches(second.pool, queue)).resolves.toBe(1)
    expect(queue.add).toHaveBeenNthCalledWith(1, "turn", payload, { jobId: turnJobId(candidate.turnId, 2), attempts: 5 })
    expect(queue.add).toHaveBeenNthCalledWith(2, "turn", payload, { jobId: turnJobId(candidate.turnId, 2), attempts: 5 })
  })
})
