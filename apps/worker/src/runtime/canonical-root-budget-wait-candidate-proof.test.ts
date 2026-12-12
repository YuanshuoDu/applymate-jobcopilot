import type pg from "pg"
import { describe, expect, it } from "vitest"
import { rootBudgetWaitCandidateStepId } from "./subagents/root-budget-wait-protocol.js"
import { lockCanonicalRootBudgetWakeCandidateRoot, rebindCanonicalRootBudgetWaitCandidateRoot,
  validatesCanonicalRootBudgetWaitCandidate } from "./canonical-root-budget-wait-candidate-proof.js"
import type { TurnLease } from "./turns/lease.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const waitId = "root-budget-wait:fixture"
const candidateId = rootBudgetWaitCandidateStepId(waitId)!
const waitStep = { id: "wait-step", taskId: scope.rootTaskId, ordinal: 4, attempt: 1, status: "waiting_for_dependency", inputThroughSequence: "10" }
const candidate = { id: candidateId, taskId: scope.rootTaskId, ordinal: 7, attempt: 1, status: "queued" }
const row = { id: candidateId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, ordinal: 7, attempt: 1,
  status: "queued", errorCode: null, startedAt: null, completedAt: null, finishReason: null, providerResponseId: null,
  providerConversationId: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, inputThroughSequence: "11", consumedInputIds: [],
  profileMatchesTurn: true, cursorWithinSession: true, unbound: true, noEffects: true, latest: true, noCompetingRootStep: true }
const lease: TurnLease = { ...scope, ownerId: "new-worker", leaseVersion: 5,
  leaseStartedAt: new Date("2026-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00.000Z") }
const now = new Date("2026-01-01T00:00:01.000Z")

function client(options: { rows?: readonly Record<string, unknown>[]; liveRows?: readonly Record<string, unknown>[] } = {}) {
  const calls: { sql: string; values: readonly unknown[] }[] = []
  const value = { async query(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    if (sql.includes('AS "leaseLive"')) return { rows: options.liveRows ?? [{ id: scope.turnId, leaseLive: true }], rowCount: (options.liveRows ?? [{ id: scope.turnId }]).length }
    return { rows: options.rows ?? [row], rowCount: (options.rows ?? [row]).length }
  } }
  return { value: value as unknown as Pick<pg.PoolClient, "query">, calls }
}

describe("canonical Root budget Wait queued candidate proof", () => {
  it("locks only the exact Root reached through the current user, Session, and Turn fence", async () => {
    const db = client({ rows: [{ id: scope.rootTaskId }] })
    await expect(lockCanonicalRootBudgetWakeCandidateRoot({ client: db.value, scope, lease, steps: [candidate], now })).resolves.toBe(true)
    expect(db.calls[0]?.sql).toContain('FOR UPDATE OF candidate_root')
    expect(db.calls[0]?.sql).toContain('turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6')
    expect(db.calls[0]?.sql).toContain('session."status" NOT IN')
    expect(db.calls[0]?.values).toEqual([scope.turnId, scope.sessionId, scope.userId, scope.rootTaskId,
      lease.ownerId, lease.leaseVersion, lease.leaseStartedAt])
    expect(db.calls[1]?.sql).toContain('GREATEST($6::timestamptz, clock_timestamp())')
    expect(db.calls[1]?.values).toEqual([scope.turnId, scope.sessionId, scope.userId, lease.ownerId,
      lease.leaseVersion, now, lease.leaseStartedAt])
  })

  it("rejects a lease that expires while waiting for the Root row lock", async () => {
    const db = client({ rows: [{ id: scope.rootTaskId }], liveRows: [{ id: scope.turnId, leaseLive: false }] })
    await expect(lockCanonicalRootBudgetWakeCandidateRoot({ client: db.value, scope, lease, steps: [candidate], now })).resolves.toBe(false)
    expect(db.calls).toHaveLength(2)
    expect(db.calls[0]?.sql).toContain("FOR UPDATE OF candidate_root")
    expect(db.calls[1]?.sql).toContain("clock_timestamp()")
  })

  it.each([
    { lease: { ...lease, ownerId: "foreign-owner" }, rows: [] },
    { lease: { ...lease, leaseVersion: lease.leaseVersion + 1 }, rows: [] },
    { scope: { ...scope, userId: "foreign-user" }, rows: [] },
    { rows: [] }, { rows: [{ id: "foreign-root" }] },
  ])("fails closed without a matching current Root scope", async patch => {
    const db = client({ rows: patch.rows ?? [{ id: scope.rootTaskId }] })
    await expect(lockCanonicalRootBudgetWakeCandidateRoot({ client: db.value, scope: patch.scope ?? scope,
      lease: patch.lease ?? lease, steps: [candidate], now })).resolves.toBe(false)
  })

  it("keeps non-candidate Wait recovery on its existing lock path", async () => {
    const db = client()
    await expect(lockCanonicalRootBudgetWakeCandidateRoot({ client: db.value, scope, lease,
      steps: [{ id: "ordinary-root-step", taskId: scope.rootTaskId }], now })).resolves.toBe(true)
    expect(db.calls).toHaveLength(0)
  })

  it("admits the exact latest attempt-one candidate while its Wait remains unbound", async () => {
    const db = client()
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, waitStep, candidate })).resolves.toBe(true)
    const query = db.calls[0]?.sql ?? ""
    expect(query).toContain('step."modelProfileSnapshot" = turn."modelProfileSnapshot"')
    expect(query).toContain('FROM "agent_root_budget_wait_bindings"')
    expect(query).toContain('binding."stepId" = step."id"')
    expect(query).toContain('step."inputThroughSequence" <= session."eventSequence"')
    expect(query).toContain('later."ordinal" >= step."ordinal"')
    expect(query).toContain('competing."ordinal" > $6')
    expect(query).toContain('FROM "agent_events" AS event')
    expect(db.calls[0]?.values).toEqual([candidateId, scope.sessionId, scope.userId, waitId, scope.turnId, waitStep.ordinal, scope.rootTaskId])
  })

  it("permits idempotent crash re-entry without writes or binding", async () => {
    const db = client()
    const proof = () => validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, waitStep, candidate })
    await expect(proof()).resolves.toBe(true)
    await expect(proof()).resolves.toBe(true)
    expect(db.calls).toHaveLength(2)
    expect(db.calls.every(call => !/^\s*(INSERT|UPDATE|DELETE)/i.test(call.sql))).toBe(true)
  })

  it.each([
    { candidate: { ...candidate, id: "root-budget-wake:foreign" } },
    { candidate: { ...candidate, taskId: "other-root" } },
    { candidate: { ...candidate, attempt: 2 } },
    { candidate: { ...candidate, status: "streaming" } },
    { candidate: { ...candidate, ordinal: waitStep.ordinal } },
    { waitStep: { ...waitStep, taskId: "other-root" } },
  ] satisfies readonly Readonly<{ candidate?: typeof candidate; waitStep?: typeof waitStep }>[]) ("rejects a malformed caller candidate before database admission", async options => {
    const db = client()
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, waitStep,
      candidate, ...options })).resolves.toBe(false)
    expect(db.calls).toHaveLength(0)
  })

  it.each([
    { status: "streaming" }, { attempt: 2 }, { taskId: "other-root" }, { profileMatchesTurn: false }, { unbound: false },
    { noEffects: false }, { latest: false }, { noCompetingRootStep: false }, { cursorWithinSession: false }, { startedAt: new Date(0) },
    { completedAt: new Date(0) }, { errorCode: "failed" }, { inputTokens: 1 }, { inputThroughSequence: "9" },
    { consumedInputIds: ["input"] },
  ])("rejects stale, started, consumed, or foreign persisted candidate state", async patch => {
    const db = client({ rows: [{ ...row, ...patch }] })
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, waitStep, candidate })).resolves.toBe(false)
  })

  it("rejects missing and duplicate candidate rows", async () => {
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [] }).value, scope, waitId, waitStep, candidate })).resolves.toBe(false)
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [row, { ...row }] }).value, scope, waitId, waitStep, candidate })).resolves.toBe(false)
  })

  it("keeps a legitimate cursor advanced by a newly accepted steer within the live Session sequence", async () => {
    const advanced = { ...row, inputThroughSequence: "14", cursorWithinSession: true }
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [advanced] }).value,
      scope, waitId, waitStep, candidate })).resolves.toBe(true)
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [{ ...advanced, cursorWithinSession: false }] }).value,
      scope, waitId, waitStep, candidate })).resolves.toBe(false)
  })

  it("rebinds only the exact expired Root lease under the current versioned Turn lease", async () => {
    const db = client({ rows: [{ id: scope.rootTaskId }] })
    const started = lease.leaseStartedAt, expires = new Date("2026-01-01T00:02:00.000Z")
    await expect(rebindCanonicalRootBudgetWaitCandidateRoot({ client: db.value, scope, lease, now,
      turnStartedAt: started, turnExpiresAt: expires, priorRootOwner: "old-worker", priorRootExpiresAt: started })).resolves.toBe(true)
    expect(db.calls[0]?.sql).toContain('root."leaseExpiresAt" <= $7')
    expect(db.calls[0]?.sql).toContain('turn."leaseVersion" = $6')
    expect(db.calls[0]?.sql).toContain('turn."leaseExpiresAt" = $8')
    expect(db.calls[0]?.sql).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(db.calls[0]?.values).toEqual([scope.rootTaskId, scope.sessionId, scope.turnId, scope.userId, lease.ownerId,
      lease.leaseVersion, started, expires, "old-worker", started])
  })

  it.each([
    { priorRootExpiresAt: new Date("2026-01-01T00:00:00.001Z") },
    { turnStartedAt: new Date("2026-01-01T00:00:00.001Z") },
    { priorRootOwner: "" },
    { now: new Date("2026-01-01T00:02:00.000Z") },
  ])("rejects a stale-Root rebind outside the live claim window", async patch => {
    const db = client()
    await expect(rebindCanonicalRootBudgetWaitCandidateRoot({ client: db.value, scope, lease, now,
      turnStartedAt: lease.leaseStartedAt, turnExpiresAt: new Date("2026-01-01T00:02:00.000Z"),
      priorRootOwner: "old-worker", priorRootExpiresAt: lease.leaseStartedAt, ...patch })).resolves.toBe(false)
    expect(db.calls).toHaveLength(0)
  })

  it("fails closed if the exact stale Root compare-and-set loses a race", async () => {
    const db = client({ rows: [] })
    await expect(rebindCanonicalRootBudgetWaitCandidateRoot({ client: db.value, scope, lease, now,
      turnStartedAt: lease.leaseStartedAt, turnExpiresAt: lease.leaseExpiresAt,
      priorRootOwner: "old-worker", priorRootExpiresAt: lease.leaseStartedAt })).resolves.toBe(false)
  })
})
