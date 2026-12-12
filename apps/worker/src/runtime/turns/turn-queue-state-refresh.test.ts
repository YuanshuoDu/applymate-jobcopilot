import { describe, expect, it, vi } from "vitest"
import { TurnQuestionSteeringRefreshCommittedError } from "./turn-question-contract.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
import { assertCanonicalAutomationMode, releaseCommittedQuestionSteeringRefresh } from "./turn-queue-state-refresh.js"
import type { TurnLease } from "./lease.js"

const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "owner-1", leaseVersion: 3,
  leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:01:00.000Z") }

function pool(releaseCount = 1) {
  const calls: Array<[string, unknown[] | undefined]> = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      return sql.includes('SET "status"=$5') ? { rows: [], rowCount: releaseCount } : { rows: [{ id: lease.sessionId }], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, calls, client }
}

describe("Turn queue state refresh", () => {
  it("recognizes only the committed question-steering receipt", async () => {
    const fake = pool()
    await expect(releaseCommittedQuestionSteeringRefresh(new TurnStateRefreshRetryError(), fake.pool as never, lease, new Date()))
      .resolves.toBeNull()
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("releases the exact current lease to queued after the committed refresh", async () => {
    const fake = pool()
    const now = new Date("2026-09-01T00:00:30.000Z")
    await expect(releaseCommittedQuestionSteeringRefresh(new TurnQuestionSteeringRefreshCommittedError(), fake.pool as never, lease, now))
      .resolves.toEqual({ status: "requeued", reasonCode: "question_steering_refresh_committed" })
    const release = fake.calls.find(([sql]) => sql.includes('SET "status"=$5'))
    expect(release?.[0]).toContain('WHERE "id"=$1 AND "sessionId"=$2 AND "leaseOwnerId"=$3 AND "leaseVersion"=$4')
    expect(release?.[1]).toEqual([lease.turnId, lease.sessionId, lease.ownerId, lease.leaseVersion, "queued", now, lease.userId])
    expect(fake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("does not claim requeue when the exact lease release CAS loses", async () => {
    const fake = pool(0)
    await expect(releaseCommittedQuestionSteeringRefresh(new TurnQuestionSteeringRefreshCommittedError(), fake.pool as never, lease, new Date()))
      .resolves.toEqual({ status: "skipped", reasonCode: "lease_lost" })
    expect(fake.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(true)
  })

  it("keeps the automation execution-mode admission fence intact", async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      return { rows: [{ source: "automation", executionMode: "legacy_pipeline_adapter" }], rowCount: 1 }
    })
    const release = vi.fn()
    const fakePool = { connect: vi.fn().mockResolvedValue({ query, release }) }
    await expect(assertCanonicalAutomationMode(fakePool as never, { turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId }))
      .rejects.toMatchObject({ name: "AgentRunModeQueueError", code: "automation_mode_not_canonical" })
    expect(release).toHaveBeenCalledOnce()
    expect(calls[0]?.[1]).toEqual([lease.turnId, lease.sessionId])
  })
})
