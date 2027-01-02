import type pg from "pg"
import { isDeepStrictEqual } from "node:util"
import { describe, expect, it } from "vitest"
import { rootBudgetWaitCandidateStepId } from "./subagents/root-budget-wait-protocol.js"
import { lockCanonicalRootBudgetWakeCandidateRoot, rebindCanonicalRootBudgetWaitCandidateRoot,
  validatesCanonicalRootBudgetWaitCandidate } from "./canonical-root-budget-wait-candidate-proof.js"
import type { TurnLease } from "./turns/lease.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const waitId = "root-budget-wait:fixture"
const candidateId = rootBudgetWaitCandidateStepId(waitId)!
const profile = { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: 512, costClass: "unknown" }
const previous = { id: "previous-step", sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  ordinal: 3, attempt: 1, status: "completed", errorCode: null, modelProfileSnapshot: profile }
const waitStep = { id: "wait-step", sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  ordinal: 4, attempt: 1, status: "waiting_for_dependency", inputThroughSequence: "10", modelProfileSnapshot: profile }
const candidate = { id: candidateId, taskId: scope.rootTaskId, ordinal: 7, attempt: 1, status: "queued" }
const row = { id: candidateId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, ordinal: 7, attempt: 1,
  status: "queued", errorCode: null, startedAt: null, completedAt: null, finishReason: null, providerResponseId: null,
  providerConversationId: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, inputThroughSequence: "11", consumedInputIds: [],
  profileMatchesTurn: true, turnProfileSnapshot: profile, candidateProfileSnapshot: profile,
  cursorWithinSession: true, unbound: true, noEffects: true, latest: true, noCompetingRootStep: true }
const lease: TurnLease = { ...scope, ownerId: "new-worker", leaseVersion: 5,
  leaseStartedAt: new Date("2026-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00.000Z") }
const now = new Date("2026-01-01T00:00:01.000Z")
function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function client(options: { rows?: readonly Record<string, unknown>[]; liveRows?: readonly Record<string, unknown>[] } = {}) {
  const calls: { sql: string; values: readonly unknown[] }[] = []
  const value = { async query(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    if (sql.includes('AS "leaseLive"')) return { rows: options.liveRows ?? [{ id: scope.turnId, leaseLive: true }], rowCount: (options.liveRows ?? [{ id: scope.turnId }]).length }
    if (sql.includes('AS "candidateProfileMatchesPriorWait"')) {
      const source = options.rows ?? [row]
      const rows = source.map(item => ({ ...item, candidateProfileMatchesPriorWait:
        isDeepStrictEqual(item.candidateProfileSnapshot, parsedJson(values[7]))
        && isDeepStrictEqual(item.candidateProfileSnapshot, parsedJson(values[8])) }))
      return { rows, rowCount: rows.length }
    }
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
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, previous, waitStep, candidate })).resolves.toBe(true)
    const query = db.calls[0]?.sql ?? ""
    expect(query).toContain('step."modelProfileSnapshot" = turn."modelProfileSnapshot"')
    expect(query).toContain('turn."modelProfileSnapshot" AS "turnProfileSnapshot"')
    expect(query).toContain('step."modelProfileSnapshot" AS "candidateProfileSnapshot"')
    expect(query).toContain('(step."modelProfileSnapshot" = $8::jsonb AND step."modelProfileSnapshot" = $9::jsonb) AS "candidateProfileMatchesPriorWait"')
    expect(query).toContain('FROM "agent_root_budget_wait_bindings"')
    expect(query).toContain('binding."stepId" = step."id"')
    expect(query).toContain('step."inputThroughSequence" <= session."eventSequence"')
    expect(query).toContain('later."ordinal" >= step."ordinal"')
    expect(query).toContain('competing."ordinal" > $6')
    expect(query).toContain('FROM "agent_events" AS event')
    expect(db.calls[0]?.values).toEqual([candidateId, scope.sessionId, scope.userId, waitId, scope.turnId,
      waitStep.ordinal, scope.rootTaskId, JSON.stringify(profile), JSON.stringify(profile)])
  })

  it("permits idempotent crash re-entry without writes or binding", async () => {
    const db = client()
    const proof = () => validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, previous, waitStep, candidate })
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
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, previous, waitStep,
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
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, previous, waitStep, candidate })).resolves.toBe(false)
  })

  it("rejects missing and duplicate candidate rows", async () => {
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [] }).value, scope, waitId, previous, waitStep, candidate })).resolves.toBe(false)
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [row, { ...row }] }).value, scope, waitId, previous, waitStep, candidate })).resolves.toBe(false)
  })

  it("keeps a legitimate cursor advanced by a newly accepted steer within the live Session sequence", async () => {
    const advanced = { ...row, inputThroughSequence: "14", cursorWithinSession: true }
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [advanced] }).value,
      scope, waitId, previous, waitStep, candidate })).resolves.toBe(true)
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: client({ rows: [{ ...advanced, cursorWithinSession: false }] }).value,
      scope, waitId, previous, waitStep, candidate })).resolves.toBe(false)
  })

  it("keeps exact Turn pinning and rejects any nonempty pinned-profile mismatch", async () => {
    const mismatched = client({ rows: [{ ...row, profileMatchesTurn: false, candidateProfileSnapshot: { ...profile, model: "other-model" } }] })
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: mismatched.value, scope, waitId, previous, waitStep, candidate })).resolves.toBe(false)
    expect(mismatched.calls[0]?.sql).toContain('(step."modelProfileSnapshot" = turn."modelProfileSnapshot") AS "profileMatchesTurn"')
  })

  it("accepts a blank Turn only when the locked prior, Wait, and candidate share one valid adapter profile", async () => {
    const reordered = { costClass: "unknown", maxOutputTokens: 512, maxContextTokens: null, supportsBackgroundResponse: false,
      supportsProviderConversation: false, supportsResponseContinuation: false, supportsReasoningSummary: false,
      supportsStreamingToolArgs: false, supportsParallelTools: false, continuationCursor: false, streaming: true,
      structuredOutput: true, nativeTools: true, model: "fixture-model", provider: "fixture" }
    const blankTurn = client({ rows: [{ ...row, profileMatchesTurn: false, turnProfileSnapshot: {}, candidateProfileSnapshot: profile }] })
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: blankTurn.value, scope, waitId,
      previous: { ...previous, modelProfileSnapshot: reordered }, waitStep, candidate })).resolves.toBe(true)
    expect(blankTurn.calls[0]?.sql).toContain('step."modelProfileSnapshot" = turn."modelProfileSnapshot"')
    expect(blankTurn.calls[0]?.values.slice(7)).toEqual([JSON.stringify(reordered), JSON.stringify(profile)])
  })

  it.each([
    { turnProfileSnapshot: {}, previousProfile: {}, waitProfileSnapshot: {}, candidateProfileSnapshot: {}, profileMatchesTurn: false },
    { turnProfileSnapshot: null, candidateProfileSnapshot: profile, profileMatchesTurn: false },
    { turnProfileSnapshot: [], candidateProfileSnapshot: profile, profileMatchesTurn: true },
    { turnProfileSnapshot: undefined, candidateProfileSnapshot: profile, profileMatchesTurn: true },
    { turnProfileSnapshot: {}, previousProfile: profile, waitProfileSnapshot: profile,
      candidateProfileSnapshot: { ...profile, model: "other-model" }, profileMatchesTurn: false, candidateProfileMatchesPriorWait: false },
    { turnProfileSnapshot: {}, previousProfile: profile, waitProfileSnapshot: { ...profile, model: "wait-drift" },
      candidateProfileSnapshot: profile, profileMatchesTurn: false, candidateProfileMatchesPriorWait: false },
    { turnProfileSnapshot: {}, previousProfile: profile, waitProfileSnapshot: profile,
      candidateProfileSnapshot: undefined, profileMatchesTurn: false, candidateProfileMatchesPriorWait: false },
    { turnProfileSnapshot: {}, previousProfile: { ...profile, provider: "   " }, waitProfileSnapshot: { ...profile, provider: "   " },
      candidateProfileSnapshot: { ...profile, provider: "   " }, profileMatchesTurn: false },
    { turnProfileSnapshot: {}, previousProfile: { ...profile, costClass: ["unknown"] }, waitProfileSnapshot: { ...profile, costClass: ["unknown"] },
      candidateProfileSnapshot: { ...profile, costClass: ["unknown"] }, profileMatchesTurn: false },
    { turnProfileSnapshot: {}, previousProfile: { ...profile, maxOutputTokens: 0 }, waitProfileSnapshot: { ...profile, maxOutputTokens: 0 },
      candidateProfileSnapshot: { ...profile, maxOutputTokens: 0 }, profileMatchesTurn: false },
  ])("rejects blank Turn profile fallback unless all three snapshots are valid and equal", async patch => {
    const db = client({ rows: [{ ...row, turnProfileSnapshot: patch.turnProfileSnapshot,
      candidateProfileSnapshot: patch.candidateProfileSnapshot, profileMatchesTurn: patch.profileMatchesTurn,
    }] })
    const prior = "previousProfile" in patch ? { ...previous, modelProfileSnapshot: patch.previousProfile } : previous
    const waited = "waitProfileSnapshot" in patch ? { ...waitStep, modelProfileSnapshot: patch.waitProfileSnapshot } : waitStep
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId, previous: prior, waitStep: waited, candidate })).resolves.toBe(false)
  })

  it.each([
    { previous: { ...previous, taskId: "foreign-root" } },
    { previous: { ...previous, status: "streaming" } },
    { previous: { ...previous, errorCode: "failed" } },
    { waitStep: { ...waitStep, status: "streaming" } },
    { waitStep: { ...waitStep, sessionId: "foreign-session" } },
  ])("rejects an imprecise prior Model Step or server Wait Step before candidate lookup", async patch => {
    const db = client()
    await expect(validatesCanonicalRootBudgetWaitCandidate({ client: db.value, scope, waitId,
      previous: patch.previous ?? previous, waitStep: patch.waitStep ?? waitStep, candidate })).resolves.toBe(false)
    expect(db.calls).toHaveLength(0)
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
