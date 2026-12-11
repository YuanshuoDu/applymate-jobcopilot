import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { readSettledApprovedFillDependencyPark, reviewedFillDependencyWaitReceipt } from "../../queue/settled-approved-fill-dependency-park.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"

const resumedApproval = vi.hoisted(() => ({ proof: null as unknown, wake: false, disposition: "blocked" as string,
  calls: [] as Array<{ kind: string; args: unknown[] }> }))
vi.mock("../canonical-approved-application-submit-resume-proof.js", () => ({
  readCanonicalApprovedApplicationSubmitResumeProof: async (...args: unknown[]) => {
    resumedApproval.calls.push({ kind: "canonical", args }); return resumedApproval.proof
  },
}))
vi.mock("../wakeup/application-fill-terminal-only-receipt.js", () => ({
  hasExactApprovedFillWake: async (...args: unknown[]) => {
    resumedApproval.calls.push({ kind: "wake", args }); return resumedApproval.wake
  },
}))
vi.mock("../wakeup/reviewed-fill-wake-disposition.js", () => ({
  readReviewedFillWakeDisposition: async (...args: unknown[]) => {
    resumedApproval.calls.push({ kind: "disposition", args }); return resumedApproval.disposition
  },
}))
import {
  ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA,
  ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC,
  readActiveReviewedFillStepOriginWithClient,
  retainActiveReviewedFillStepOriginWithClient,
  type ActiveReviewedFillStepOriginRecord,
  type LockedReviewedFillTurn,
} from "./active-reviewed-fill-step-origin.js"

const start = new Date("2030-01-01T00:00:00.000Z")
const expiry = new Date("2030-01-01T00:01:00.000Z")
const now = new Date("2030-01-01T00:00:10.000Z")
const owner: TurnExecutionOwnerFence = {
  kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "owner-1", leaseVersion: 3, leaseExpiresAt: expiry,
}
const marker = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source-turn-1",
} }
const turn: LockedReviewedFillTurn = {
  id: owner.turnId, sessionId: owner.sessionId, userId: owner.userId, source: "user", executionMode: "canonical_task_graph",
  input: marker, rootTaskId: owner.rootTaskId, status: "in_progress", completedAt: null, error: null, revision: 7,
  leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: start, leaseExpiresAt: expiry,
}
const root = {
  id: owner.rootTaskId, status: "running", role: "orchestrator", taskType: "root", depth: 0, parentTaskId: null,
  attemptCount: 1, leaseOwner: owner.ownerId, leaseExpiresAt: expiry, absoluteDeadlineAt: null,
  interruptRequestedAt: null, failureReason: null, completedAt: null, closedAt: null, nextAttemptAt: null, result: null,
  leaseStartedAt: start, turnLeaseExpiresAt: expiry,
}
const application = { id: "application-1", userId: owner.userId, sessionId: owner.sessionId, jobId: "job-1",
  fillTurnId: owner.turnId, fillTurnSessionId: owner.sessionId, fillTurnUserId: owner.userId,
  status: "filling", checkpoint: "submission_authorized" }
const resumedProof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  turnOwnerId: owner.ownerId, turnLeaseVersion: owner.leaseVersion, turnRevision: 7,
  applicationTaskId: application.id, jobId: application.jobId, fillerTaskId: "filler-1", fillerAttemptCount: 1,
  graphRevision: 2, graphFingerprint: "a".repeat(64), approvalId: `application-fill:${application.id}:${owner.turnId}`,
  waitItemId: `agent-wait:approval:application-fill:${application.id}:${owner.turnId}`, approvalRevision: 3,
  resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64), approvalScopeHash: "e".repeat(64),
  state: "submission_authorized", workerTaskId: "submit-worker", outboxId: "submit-outbox",
}
const dependencyWaitId = "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a"
const dependencyIdentity = { userId: owner.userId, sessionId: owner.sessionId, fillTurnId: owner.turnId, rootTaskId: owner.rootTaskId,
  applicationTaskId: application.id, jobId: application.jobId, approvalId: `application-fill:${application.id}:${owner.turnId}` }
const dependencyProof = { waitId: dependencyWaitId, stepCount: 2, toolCallCount: 2, fillerTaskId: "filler-1",
  fillerAttemptCount: 1, waitStepId: "wait-step", waitToolCallId: "wait-call" }
const dependencyResult = { status: "waiting_for_dependency", waitId: dependencyWaitId, stepCount: 2, toolCallCount: 2, finalItemId: null }
const dependencyConsumedAt = new Date("2030-01-01T00:00:20.000Z")
const dependencyReceipt = { ...reviewedFillDependencyWaitReceipt(dependencyIdentity, dependencyProof, dependencyConsumedAt), createdAt: dependencyConsumedAt }
const dependencyWait = { id: dependencyWaitId, userId: owner.userId, sessionId: owner.sessionId, consumedAt: dependencyConsumedAt }
const dependencyFiller = { id: dependencyProof.fillerTaskId, attemptCount: dependencyProof.fillerAttemptCount, status: "completed",
  taskType: "application_fill_for_review", leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
  completedAt: dependencyConsumedAt, closedAt: null, nextAttemptAt: null, failureReason: null }
const write = { owner, turn, stepId: "step-1", stepOrdinal: 0, stepAttempt: 1, inputThroughSequence: 4n }

function client(overrides: {
  rootRows?: unknown[]; appRows?: unknown[]; dbClock?: unknown; outboxRows?: unknown[]; insertAck?: boolean
  dependencyReceipts?: unknown[]; dependencyWaitRows?: unknown[]; dependencyFillerRows?: unknown[]
} = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  let stored: unknown[] = overrides.outboxRows ?? []
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes('FROM "sub_agent_tasks" root JOIN "agent_turns"')) return { rows: overrides.rootRows ?? [root], rowCount: (overrides.rootRows ?? [root]).length }
    if (sql.includes('FROM "application_tasks"')) return { rows: overrides.appRows ?? [application], rowCount: (overrides.appRows ?? [application]).length }
    if (sql.includes('FROM "application_task_events"')) return { rows: overrides.dependencyReceipts ?? [], rowCount: (overrides.dependencyReceipts ?? []).length }
    if (sql.includes('FROM "agent_wait_conditions"')) return { rows: overrides.dependencyWaitRows ?? [], rowCount: (overrides.dependencyWaitRows ?? []).length }
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return { rows: overrides.dependencyFillerRows ?? [], rowCount: (overrides.dependencyFillerRows ?? []).length }
    if (sql.includes("clock_timestamp()")) return { rows: [{ now: overrides.dbClock ?? now }], rowCount: 1 }
    if (sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload"')) return { rows: stored, rowCount: stored.length }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      if (overrides.insertAck === false) return { rows: [], rowCount: 0 }
      const [id, topic, aggregateId, idempotencyKey, payload] = values ?? []
      const row = { id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)), publishedAt: null, attemptCount: 0, lastError: null }
      stored = [row]
      return { rows: [{ id }], rowCount: 1 }
    }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as PoolClient, calls, query, rows: () => stored }
}

async function create(fake = client()): Promise<{ fake: ReturnType<typeof client>; saved: ActiveReviewedFillStepOriginRecord }> {
  const saved = await retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" })
  if (!saved) throw new Error("expected reviewed Step origin")
  return { fake, saved }
}

describe("active reviewed Fill Step origin", () => {
  beforeEach(() => {
    resumedApproval.proof = null
    resumedApproval.wake = false
    resumedApproval.disposition = "blocked"
    resumedApproval.calls.length = 0
  })

  it("records a closed identity row after the actual Step insert on the caller's client", async () => {
    const fake = client()
    const saved = await retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" })

    expect(saved).toMatchObject({ origin: {
      schemaVersion: ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA, userId: owner.userId, sessionId: owner.sessionId,
      turnId: owner.turnId, rootTaskId: owner.rootTaskId, turnOwnerId: owner.ownerId, turnLeaseVersion: 3,
      turnLeaseStartedAt: start.toISOString(), rootAttemptCount: 1, rootLeaseOwnerId: owner.ownerId,
      stepId: "step-1", stepOrdinal: 0, stepAttempt: 1, inputThroughSequence: "4", recordedAt: now.toISOString(),
    } })
    expect(fake.calls.map(call => call.sql)).toEqual([
      expect.stringContaining("FOR UPDATE OF root"), expect.stringContaining('FROM "application_tasks"'),
      expect.stringContaining("clock_timestamp()"), expect.stringContaining('FROM "agent_outbox"'),
      expect.stringContaining('INSERT INTO "agent_outbox"'), expect.stringContaining('FROM "agent_outbox"'),
    ])
    expect(fake.calls[0]?.values).toEqual([owner.rootTaskId, owner.ownerId, owner.turnId, owner.sessionId, owner.userId, owner.leaseVersion])
    const insert = fake.calls.find(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))!
    expect(insert.sql).toContain('ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"')
    expect(insert.values?.slice(1, 4)).toEqual([ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC, owner.sessionId, expect.stringMatching(/^active-reviewed-fill-step-origin:v1:[a-f0-9]{64}$/)])
    expect(fake.rows()[0]).toMatchObject({ publishedAt: null, attemptCount: 0, lastError: null })
    const payload = (fake.rows()[0] as { payload: Record<string, unknown> }).payload
    expect(Object.keys(payload).sort()).toEqual([
      "inputThroughSequence", "recordedAt", "rootAttemptCount", "rootLeaseExpiresAt", "rootLeaseOwnerId", "rootTaskId",
      "schemaVersion", "sessionId", "stepAttempt", "stepId", "stepOrdinal", "turnId", "turnLeaseExpiresAt",
      "turnLeaseStartedAt", "turnLeaseVersion", "turnOwnerId", "turnRevision", "userId",
    ].sort())
    expect(payload).not.toHaveProperty("sourceTurnId")
    expect(payload).not.toHaveProperty("applicationTaskId")
    expect(JSON.stringify(payload)).not.toContain("source-turn-1")
  })

  it("accepts the same Step replay only for its immutable owner generation while allowing heartbeat expiry extension", async () => {
    const { saved } = await create()
    const extendedExpiry = new Date("2030-01-01T00:02:00.000Z")
    const replayClient = client({ outboxRows: [clientRow(saved, owner.sessionId)], rootRows: [{ ...root, leaseExpiresAt: extendedExpiry,
      turnLeaseExpiresAt: extendedExpiry }], dbClock: new Date("2030-01-01T00:01:10.000Z") })
    const replay = await retainActiveReviewedFillStepOriginWithClient({ client: replayClient.client, ...write, turn: { ...turn, leaseExpiresAt: extendedExpiry }, mode: "replay" })
    expect(replay).toEqual(saved)
    expect(replayClient.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)

    const foreign = client({ outboxRows: [clientRow(saved, owner.sessionId)], rootRows: [{ ...root, leaseOwner: "other-owner" }] })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: foreign.client, ...write,
      owner: { ...owner, ownerId: "other-owner", leaseVersion: 4 }, turn: { ...turn, leaseOwnerId: "other-owner", leaseVersion: 4 }, mode: "replay" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    expect(foreign.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("does not treat a valid consumed child Wait as a submitted application outcome", async () => {
    const settled = client({ rootRows: [{ ...root, result: dependencyResult }], dependencyReceipts: [dependencyReceipt],
      dependencyWaitRows: [dependencyWait], dependencyFillerRows: [dependencyFiller] })
    await expect(readSettledApprovedFillDependencyPark(settled.client, dependencyIdentity, dependencyResult))
      .resolves.toMatchObject({ waitId: dependencyWaitId, fillerTaskId: "filler-1" })
    const proofReads = settled.calls.length
    let error: unknown
    try { await retainActiveReviewedFillStepOriginWithClient({ client: settled.client, ...write, mode: "created" }) } catch (caught) { error = caught }
    expect(error).toMatchObject({ name: "TurnEnginePersistenceConflict", message: "active_reviewed_fill_step_origin_unconfirmed" })
    const diagnostic = error && typeof error === "object"
      ? Object.getOwnPropertyDescriptor(error, "activeReviewedFillStepOriginDiagnostic") : undefined
    expect(diagnostic).toMatchObject({ value: "active_reviewed_fill_origin_prior_wait_dependency_invalid", enumerable: false })
    expect(settled.calls.slice(proofReads).some(call => call.sql.includes('FROM "application_task_events"'))).toBe(false)
    expect(settled.calls.slice(proofReads).some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(settled.calls.some(call => call.sql.includes('FROM "application_task_events"'))).toBe(true)
  })

  it("does not write when expiry passes while owner locks are acquired", async () => {
    const fake = client({ dbClock: new Date("2030-01-01T00:01:01.000Z") })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    expect(fake.calls.findIndex(call => call.sql.includes("FOR UPDATE OF root"))).toBeLessThan(fake.calls.findIndex(call => call.sql.includes("clock_timestamp()")))
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("accepts only the exact prior reviewed approval-wait result when the Root has resumed", async () => {
    const priorWait = { status: "waiting_for_approval", stepCount: 2, toolCallCount: 1, finalItemId: null,
      waitId: "application-fill:application-1:turn-1" }
    const resumed = client({ rootRows: [{ ...root, result: priorWait }] })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: resumed.client, ...write, mode: "created" }))
      .resolves.toMatchObject({ origin: { rootAttemptCount: 1 } })

    const invalid = [
      ["prior_wait_id_mismatch", { ...priorWait, waitId: "dependency-wait" }],
      ["prior_wait_id_missing", { ...priorWait, waitId: null }],
      ["prior_wait_dependency", { ...priorWait, status: "waiting_for_dependency" }],
      ["prior_wait_shape", { ...priorWait, structuredResult: { arbitrary: true } }],
      ["prior_wait_counts", { ...priorWait, stepCount: -1 }],
      ["prior_wait_final_item", { ...priorWait, finalItemId: "unexpected" }],
    ] as const
    for (const [stage, result] of invalid) {
      const rejected = client({ rootRows: [{ ...root, result }] })
      let error: unknown
      try { await retainActiveReviewedFillStepOriginWithClient({ client: rejected.client, ...write, mode: "created" }) } catch (caught) { error = caught }
      expect(error).toMatchObject({ name: "TurnEnginePersistenceConflict", message: "active_reviewed_fill_step_origin_unconfirmed" })
      const diagnostic = error && typeof error === "object"
        ? Object.getOwnPropertyDescriptor(error, "activeReviewedFillStepOriginDiagnostic") : undefined
      expect(diagnostic)
        .toMatchObject({ value: `active_reviewed_fill_origin_${stage}_invalid`, enumerable: false })
      expect(rejected.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    }
  })

  it("accepts a settled dependency result only after the same approval wake is durably resumed", async () => {
    resumedApproval.proof = resumedProof
    resumedApproval.wake = true
    resumedApproval.disposition = "ordinary"
    const fake = client({ rootRows: [{ ...root, result: dependencyResult }] })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" }))
      .resolves.toMatchObject({ origin: { stepId: write.stepId, rootAttemptCount: 1 } })
    expect(resumedApproval.calls.map(call => call.kind)).toEqual(["canonical", "wake", "disposition"])
    const [canonical, wake, disposition] = resumedApproval.calls
    expect(canonical?.args[1]).toMatchObject({ lease: { userId: owner.userId, sessionId: owner.sessionId,
      turnId: owner.turnId, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion,
      leaseStartedAt: start, leaseExpiresAt: expiry }, rootTaskId: owner.rootTaskId, now })
    expect(wake?.args[1]).toMatchObject({ turnId: owner.turnId, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion })
    expect(disposition?.args[1]).toEqual({ userId: owner.userId, sessionId: owner.sessionId, fillTurnId: owner.turnId,
      rootTaskId: owner.rootTaskId, applicationTaskId: application.id, approvalId: resumedProof.approvalId,
      itemId: resumedProof.waitItemId, toolCallId: `application-submit:${application.id}` })
    expect(disposition?.args[3]).toMatchObject({ approvalRevision: resumedProof.approvalRevision, turnRevision: turn.revision })
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(true)
  })

  it.each([
    ["missing canonical proof", null, true, "ordinary"],
    ["wrong owner", { ...resumedProof, turnOwnerId: "foreign-owner" }, true, "ordinary"],
    ["wrong application", { ...resumedProof, applicationTaskId: "other-application" }, true, "ordinary"],
    ["approval not yet authorized", { ...resumedProof, state: "form_filled" as const }, true, "ordinary"],
    ["missing exact wake lineage", resumedProof, false, "ordinary"],
    ["Stop or Pause denied", resumedProof, true, "blocked"],
    ["dependency remains parked", resumedProof, true, "parked"],
  ])("rejects a dependency result with %s", async (_label, proof, wake, disposition) => {
    resumedApproval.proof = proof
    resumedApproval.wake = wake
    resumedApproval.disposition = disposition
    const fake = client({ rootRows: [{ ...root, result: dependencyResult }] })
    let caught: unknown
    try { await retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" }) }
    catch (error: unknown) { caught = error }
    expect(caught).toMatchObject({ name: "TurnEnginePersistenceConflict", message: "active_reviewed_fill_step_origin_unconfirmed" })
    if (caught && typeof caught === "object") expect(Object.getOwnPropertyDescriptor(caught, "activeReviewedFillStepOriginDiagnostic"))
      .toMatchObject({ value: "active_reviewed_fill_origin_prior_wait_dependency_invalid", enumerable: false })
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("requires a recorded time inside the original Turn lease and a signed-bigint cursor", async () => {
    const beforeStart = client({ dbClock: new Date("2029-12-31T23:59:59.999Z") })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: beforeStart.client, ...write, mode: "created" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    const beyondBigint = client()
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: beyondBigint.client, ...write,
      inputThroughSequence: 9_223_372_036_854_775_808n, mode: "created" })).rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    expect(beyondBigint.calls).toHaveLength(0)
  })

  it.each([
    ["foreign owner", { rootRows: [{ ...root, leaseOwner: "foreign" }] }],
    ["wrong root attempt", { rootRows: [{ ...root, attemptCount: 2 }] }],
    ["interrupted Root", { rootRows: [{ ...root, interruptRequestedAt: now }] }],
    ["terminal Root", { rootRows: [{ ...root, completedAt: now }] }],
    ["expired absolute deadline", { rootRows: [{ ...root, absoluteDeadlineAt: now }] }],
    ["missing ApplicationTask", { appRows: [] }],
    ["ambiguous ApplicationTask", { appRows: [application, application] }],
    ["foreign ApplicationTask", { appRows: [{ ...application, fillTurnUserId: "foreign" }] }],
  ])("fails closed for %s", async (_label, overrides) => {
    const fake = client(overrides)
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("keeps the rejection unchanged while attaching only a fixed non-enumerable stage", async () => {
    const fake = client({ rootRows: [] })
    let caught: unknown
    try { await retainActiveReviewedFillStepOriginWithClient({ client: fake.client, ...write, mode: "created" }) }
    catch (error) { caught = error }
    expect(caught).toMatchObject({ name: "TurnEnginePersistenceConflict", message: "active_reviewed_fill_step_origin_unconfirmed" })
    if (!(caught instanceof Error)) throw new Error("expected persistence conflict")
    const diagnostic = Object.getOwnPropertyDescriptor(caught, "activeReviewedFillStepOriginDiagnostic")
    expect(diagnostic).toMatchObject({ value: "active_reviewed_fill_origin_root_scope_invalid", enumerable: false })
    expect(JSON.stringify(caught)).not.toContain("activeReviewedFillStepOriginDiagnostic")
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("rejects malformed or absent reviewed source and refuses a conflicting preexisting origin", async () => {
    const absent = client()
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: absent.client, ...write,
      turn: { ...turn, input: { goal: "legacy" } }, mode: "created" })).resolves.toBeNull()
    expect(absent.calls).toHaveLength(0)
    const malformed = client()
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: malformed.client, ...write,
      turn: { ...turn, input: { reviewedApplicationMaterialSource: { ...marker.reviewedApplicationMaterialSource, extra: true } } }, mode: "created" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    const conflict = client({ outboxRows: [{ id: "foreign-row" }] })
    await expect(retainActiveReviewedFillStepOriginWithClient({ client: conflict.client, ...write, mode: "created" }))
      .rejects.toThrow("active_reviewed_fill_step_origin_unconfirmed")
    expect(conflict.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("reads only an exact inert row bound to the requested client scope", async () => {
    const { fake, saved } = await create()
    const row = fake.rows()[0]
    await expect(readActiveReviewedFillStepOriginWithClient(fake.client, {
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: write.stepId,
    })).resolves.toEqual(saved)
    expect(fake.query.mock.calls.at(-1)?.[0]).toContain('WHERE "idempotencyKey"=$1 LIMIT 2')
    for (const rows of [[row, row]]) {
      const duplicate = client({ outboxRows: rows })
      await expect(readActiveReviewedFillStepOriginWithClient(duplicate.client, {
        userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: write.stepId,
      })).resolves.toBeNull()
    }
    await expect(readActiveReviewedFillStepOriginWithClient(fake.client, {
      userId: "foreign", sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: write.stepId,
    })).resolves.toBeNull()
  })

  it.each([
    ["unknown payload field", (row: Record<string, unknown>) => ({ ...row, payload: { ...(row.payload as object), prose: "private" } })],
    ["wrong topic", (row: Record<string, unknown>) => ({ ...row, topic: "agent.turn.dispatch" })],
    ["wrong aggregate", (row: Record<string, unknown>) => ({ ...row, aggregateId: "foreign" })],
    ["published", (row: Record<string, unknown>) => ({ ...row, publishedAt: now })],
    ["attempted", (row: Record<string, unknown>) => ({ ...row, attemptCount: 1 })],
    ["errored", (row: Record<string, unknown>) => ({ ...row, lastError: "failure" })],
  ])("rejects a %s row", async (_label, mutate) => {
    const { fake } = await create()
    const row = mutate(fake.rows()[0] as Record<string, unknown>)
    const reader = client({ outboxRows: [row] })
    await expect(readActiveReviewedFillStepOriginWithClient(reader.client, {
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: write.stepId,
    })).resolves.toBeNull()
  })
})

function clientRow(saved: ActiveReviewedFillStepOriginRecord, aggregateId: string): Record<string, unknown> {
  return { id: saved.outboxId, topic: ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC, aggregateId,
    idempotencyKey: saved.idempotencyKey, payload: saved.origin, publishedAt: null, attemptCount: 0, lastError: null }
}
