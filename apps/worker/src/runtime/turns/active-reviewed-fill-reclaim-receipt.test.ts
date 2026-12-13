import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA,
  ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC,
  activeReviewedFillReclaimKeyPrefix,
  readActiveReviewedFillReclaimReceipt,
  recordActiveReviewedFillReclaimReceipt,
  type ActiveReviewedFillReclaimCas,
} from "./active-reviewed-fill-reclaim-receipt.js"
import { ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA } from "../../db/active-reviewed-fill-submit-generation.js"
import { reviewedFillDependencyWaitReceipt } from "../../queue/settled-approved-fill-dependency-park.js"

const start = new Date("2030-01-01T00:00:00.000Z")
const capturedExpiry = "2030-01-01T00:00:30.000Z"
const effectiveExpiry = new Date("2030-01-01T00:02:00.000Z")
const now = new Date("2030-01-01T00:02:05.000Z")
const owner = {
  id: "turn-1", userId: "user-1", sessionId: "session-1", sessionUserId: "user-1", sessionStatus: "running",
  rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph", leaseOwnerId: "worker-1",
  leaseVersion: 4, leaseStartedAt: start, leaseExpiresAt: effectiveExpiry, revision: 7, queuedLeaseVersion: 5, queuedRevision: 8,
} satisfies ActiveReviewedFillReclaimCas
const generation = {
  schemaVersion: ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA, sourceTurnId: "source-1", rootTaskId: "root-1",
  turnOwnerId: "worker-1", turnLeaseVersion: 4, turnLeaseStartedAt: start.toISOString(), turnLeaseExpiresAt: capturedExpiry,
  turnRevision: 7, rootAttemptCount: 1, rootLeaseOwnerId: "worker-1", rootLeaseExpiresAt: capturedExpiry,
  fillerTaskId: "filler-1", fillerAttemptCount: 2, userId: "user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1",
  applicationTaskId: "application-1", jobId: "job-1", workerTaskId: "worker-task-1", approvalId: "approval-1",
  constraintHash: "a".repeat(64), reservationId: "reservation-1", artifactHash: "b".repeat(64), consumedAt: start.toISOString(),
  executionId: "execution-1", startEventId: "evt_execution-1",
}
const application = {
  applicationTaskId: "application-1", userId: "user-1", sessionId: "session-1", jobId: "job-1", fillTurnId: "turn-1",
  fillTurnSessionId: "session-1", fillTurnUserId: "user-1", workerTaskId: "worker-task-1", data: generation,
}
const priorDispatch = {
  id: "dispatch-1", topic: "agent.turn.dispatch", aggregateId: "session-1", idempotencyKey: "turn-dispatch:turn-1",
  payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1" }, attemptCount: 3,
  publishedAt: new Date("2030-01-01T00:00:15.000Z"), lastError: null,
}
const event = { id: "evt_reviewed_submit_generation_execution-1", actor: "worker", body: "Active reviewed Fill submit generation captured", data: generation }
const filler = { id: "filler-1", status: "completed", attemptCount: 2, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null }
const dependencyIdentity = {
  userId: "user-1", sessionId: "session-1", fillTurnId: "turn-1", rootTaskId: "root-1",
  applicationTaskId: "application-1", jobId: "job-1", approvalId: "approval-1",
}
const dependencyProof = {
  waitId: "wait-6cc3d9d4-d4e5-4db4-b4ac-1f948df759a1", stepCount: 2, toolCallCount: 1,
  fillerTaskId: "filler-1", fillerAttemptCount: 2, waitStepId: "step-1", waitToolCallId: "tool-call-1",
}
const dependencyResult = { status: "waiting_for_dependency", waitId: dependencyProof.waitId, stepCount: 2, toolCallCount: 1, finalItemId: null }
const dependencyConsumedAt = new Date("2030-01-01T00:01:00.000Z")
function makeDependencyReceipt(identity = dependencyIdentity, proof = dependencyProof, consumedAt = dependencyConsumedAt) {
  return { ...reviewedFillDependencyWaitReceipt(identity, proof, consumedAt), createdAt: consumedAt }
}
const dependencyReceipt = makeDependencyReceipt()
const dependencyWait = { id: dependencyProof.waitId, userId: dependencyIdentity.userId,
  sessionId: dependencyIdentity.sessionId, consumedAt: dependencyConsumedAt }
const dependencyFiller = { ...filler, taskType: "application_fill_for_review", completedAt: new Date("2030-01-01T00:00:55.000Z"),
  closedAt: null, nextAttemptAt: null, failureReason: null }
const root = {
  id: "root-1", status: "running", role: "orchestrator", taskType: "root", attemptCount: 1, leaseOwner: "worker-1",
  leaseExpiresAt: effectiveExpiry, interruptRequestedAt: null, failureReason: null, completedAt: null, closedAt: null,
  nextAttemptAt: null, result: null,
}

function client(overrides: {
  appRows?: unknown[]; generationRows?: unknown[]; root?: Record<string, unknown> | null; fillerRows?: unknown[]
  stopped?: boolean; paused?: boolean; prior?: unknown[]; dispatchRows?: unknown[]; inserted?: boolean
  dependencyReceiptRows?: unknown[]; dependencyWaitRows?: unknown[]; dependencyFillerRows?: unknown[]; priorAppUserId?: string | null
  insertError?: Error
} = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  let insertedPayload: unknown
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.startsWith(`SELECT current_setting('app.user_id', true)`)) return { rows: [{ userId: overrides.priorAppUserId ?? null }], rowCount: 1 }
    if (sql.startsWith(`SELECT set_config('app.user_id'`)) return { rows: [{ set_config: values?.[0] }], rowCount: 1 }
    if (sql.startsWith('SELECT "id","type","actor","body","data","createdAt" FROM "application_task_events"'))
      return { rows: overrides.dependencyReceiptRows ?? [], rowCount: (overrides.dependencyReceiptRows ?? []).length }
    if (sql.startsWith('SELECT "id","userId","sessionId","consumedAt" FROM "agent_wait_conditions"'))
      return { rows: overrides.dependencyWaitRows ?? [], rowCount: (overrides.dependencyWaitRows ?? []).length }
    if (sql.includes('JOIN "agent_steps"')) return { rows: overrides.dependencyFillerRows ?? [], rowCount: (overrides.dependencyFillerRows ?? []).length }
    if (sql.includes('SELECT app."id" AS "applicationTaskId"')) return { rows: overrides.appRows ?? [application], rowCount: (overrides.appRows ?? [application]).length }
    if (sql.includes('SELECT "id","actor","body","data" FROM "application_task_events"')) return { rows: overrides.generationRows ?? [event], rowCount: (overrides.generationRows ?? [event]).length }
    if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("application_filler")) return { rows: overrides.fillerRows ?? [filler], rowCount: (overrides.fillerRows ?? [filler]).length }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: overrides.root === null ? [] : [overrides.root ?? root], rowCount: overrides.root === null ? 0 : 1 }
    if (sql.includes("turn.interrupted")) return { rows: overrides.stopped ? [{ ok: 1 }] : [], rowCount: overrides.stopped ? 1 : 0 }
    if (sql.includes("session.pause_requested")) return { rows: overrides.paused ? [{ ok: 1 }] : [], rowCount: overrides.paused ? 1 : 0 }
    if (sql.startsWith('SELECT 1 FROM "agent_outbox"')) return { rows: overrides.prior ?? [], rowCount: (overrides.prior ?? []).length }
    if (sql.includes('"publishedAt","lastError"') && sql.includes('FROM "agent_outbox"')) return { rows: overrides.dispatchRows ?? [priorDispatch], rowCount: (overrides.dispatchRows ?? [priorDispatch]).length }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      if (overrides.insertError) throw overrides.insertError
      if (overrides.inserted === false) return { rows: [], rowCount: 0 }
      insertedPayload = JSON.parse(String(values?.[4])) as unknown
      return { rows: [{ id: values?.[0] }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload"')) return { rows: [], rowCount: 0 }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as PoolClient, calls, query, get insertedPayload() { return insertedPayload } }
}

describe("active reviewed Fill reclaim receipt", () => {
  it("exports the exact turn-scoped private namespace as a literal prefix", () => {
    expect(activeReviewedFillReclaimKeyPrefix("turn_%")).toBe("active-reviewed-fill-reclaim:v1:turn_%:")
  })

  it("captures the effective heartbeat expiry and exact queued CAS tuple", async () => {
    const fake = client()

    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(true)

    const write = fake.calls.find(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))
    expect(write?.sql).toContain('ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"')
    expect(write?.values?.slice(1, 4)).toEqual([
      ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC, "session-1", expect.stringContaining("active-reviewed-fill-reclaim:v1:turn-1:4:execution-1"),
    ])
    expect(fake.insertedPayload).toMatchObject({
      schemaVersion: ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA, generationEventId: event.id, startEventId: "evt_execution-1",
      turnOwnerId: "worker-1", turnLeaseVersion: 4, turnLeaseStartedAt: start.toISOString(),
      generationLeaseExpiresAt: capturedExpiry, effectiveLeaseExpiresAt: effectiveExpiry.toISOString(),
      effectiveRootLeaseExpiresAt: effectiveExpiry.toISOString(), queuedStatus: "queued", queuedLeaseVersion: 5,
      priorDispatchId: "dispatch-1", priorDispatchKey: "turn-dispatch:turn-1", priorDispatchOwnerId: "worker-1",
      priorDispatchAttemptCount: 3, priorDispatchPublishedAt: priorDispatch.publishedAt.toISOString(),
      queuedRevision: 8, reclaimedAt: now.toISOString(),
    })
    expect(fake.insertedPayload).not.toHaveProperty("body")
    expect(fake.insertedPayload).not.toHaveProperty("reviewedCoverLetter")
  })

  it("reclaims a running Root with an old dependency result only after its exact Wait is consumed", async () => {
    const fake = client({ root: { ...root, result: dependencyResult }, dependencyReceiptRows: [dependencyReceipt],
      dependencyWaitRows: [dependencyWait], dependencyFillerRows: [dependencyFiller], priorAppUserId: "previous-owner" })

    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(true)

    expect(fake.calls.some(call => call.sql.includes('FROM "agent_wait_conditions"')
      && call.values?.[0] === dependencyIdentity.userId && call.values?.[1] === dependencyIdentity.sessionId
      && call.values?.[2] === dependencyProof.waitId)).toBe(true)
    expect(fake.calls.filter(call => call.sql.startsWith(`SELECT set_config('app.user_id'`)).map(call => call.values?.[0]))
      .toEqual(["user-1", "previous-owner"])
    expect(fake.insertedPayload).toMatchObject({ rootTaskId: "root-1", rootAttemptCount: 1, fillerTaskId: "filler-1", fillerAttemptCount: 2 })
  })

  it.each([
    ["different owner", { turnOwnerId: "other-worker", rootLeaseOwnerId: "other-worker" }],
    ["different lease version", { turnLeaseVersion: 3 }],
    ["different lease start", { turnLeaseStartedAt: "2030-01-01T00:00:01.000Z" }],
    ["different revision", { turnRevision: 6 }],
  ])("rejects a generation with %s", async (_label, patch) => {
    const fake = client({ generationRows: [{ ...event, data: { ...generation, ...patch } }] })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it.each([
    ["missing dispatch", []], ["duplicate dispatch", [priorDispatch, priorDispatch]],
    ["unacknowledged dispatch", [{ ...priorDispatch, publishedAt: null }]],
    ["empty acknowledgement count", [{ ...priorDispatch, attemptCount: 0 }]],
    ["dispatch error", [{ ...priorDispatch, lastError: "queue_add_failed" }]],
    ["foreign owner", [{ ...priorDispatch, payload: { ...priorDispatch.payload, ownerId: "other-worker" } }]],
    ["malformed payload", [{ ...priorDispatch, payload: { ...priorDispatch.payload, extra: true } }]],
  ])("does not grant a private receipt for %s", async (_label, dispatchRows) => {
    const fake = client({ dispatchRows })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it.each([
    ["missing", { appRows: [] }],
    ["duplicate", { appRows: [application, application] }],
    ["malformed", { generationRows: [{ ...event, data: { ...generation, extra: true } }] }],
    ["stopped", { stopped: true }],
    ["paused", { paused: true }],
    ["missing settled dependency proof", { root: { ...root, result: dependencyResult } }],
    ["still parked Root", { root: { ...root, status: "waiting", result: dependencyResult } }],
    ["wrong Root attempt", { root: { ...root, attemptCount: 2 } }],
    ["wrong filler attempt", { fillerRows: [{ ...filler, attemptCount: 1 }] }],
    ["prior private receipt", { prior: [{ id: "prior" }] }],
  ])("does not write for %s evidence", async (_label, overrides) => {
    const fake = client(overrides)
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it.each([
    ["duplicate consumed receipt", { dependencyReceiptRows: [dependencyReceipt, dependencyReceipt] }],
    ["missing Wait row", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [], dependencyFillerRows: [dependencyFiller] }],
    ["duplicate Wait row", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [dependencyWait, dependencyWait],
      dependencyFillerRows: [dependencyFiller] }],
    ["unconsumed Wait", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [{ ...dependencyWait, consumedAt: null }],
      dependencyFillerRows: [dependencyFiller] }],
    ["wrong Filler attempt", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [dependencyWait],
      dependencyFillerRows: [{ ...dependencyFiller, attemptCount: 1 }] }],
    ["wrong Filler identity", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [dependencyWait],
      dependencyFillerRows: [{ ...dependencyFiller, id: "other-filler" }] }],
    ["stopped Turn", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [dependencyWait],
      dependencyFillerRows: [dependencyFiller], stopped: true }],
    ["paused Session", { dependencyReceiptRows: [dependencyReceipt], dependencyWaitRows: [dependencyWait],
      dependencyFillerRows: [dependencyFiller], paused: true }],
  ])("fails closed for a running Root's dependency result with %s", async (_label, overrides) => {
    const fake = client({ root: { ...root, result: dependencyResult }, ...overrides })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.calls.filter(call => call.sql.startsWith(`SELECT set_config('app.user_id'`)).map(call => call.values?.[0]))
      .toEqual(["user-1", ""])
  })

  it.each([
    ["owner", { userId: "other-user" }], ["Session", { sessionId: "other-session" }],
    ["Turn", { fillTurnId: "other-turn" }], ["Root", { rootTaskId: "other-root" }],
    ["application", { applicationTaskId: "other-application" }], ["Job", { jobId: "other-job" }],
    ["approval", { approvalId: "other-approval" }],
  ])("rejects a settled dependency receipt bound to another %s", async (_label, patch) => {
    const fake = client({ root: { ...root, result: dependencyResult },
      dependencyReceiptRows: [makeDependencyReceipt({ ...dependencyIdentity, ...patch })],
      dependencyWaitRows: [dependencyWait], dependencyFillerRows: [dependencyFiller] })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).resolves.toBe(false)
    expect(fake.calls.some(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("does not nominate rows without an owned expired lease or exact queued successor", async () => {
    for (const patch of [
      { leaseOwnerId: null }, { leaseStartedAt: null }, { leaseExpiresAt: null },
      { leaseExpiresAt: new Date("2030-01-01T00:03:00.000Z") }, { queuedLeaseVersion: 6 }, { queuedRevision: 9 },
    ]) {
      const fake = client()
      await expect(recordActiveReviewedFillReclaimReceipt(fake.client, { ...owner, ...patch }, now)).resolves.toBe(false)
      expect(fake.calls.some(call => call.sql.includes('SELECT app."id"'))).toBe(false)
    }
  })

  it("rolls back the caller transaction when an exact eligible receipt cannot be inserted", async () => {
    const fake = client({ inserted: false })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).rejects.toMatchObject({
      name: "ActiveReviewedFillReclaimReceiptWriteError", message: "active_reviewed_fill_reclaim_receipt_unconfirmed",
    })
  })

  it("types only candidate-local database receipt INSERT failures", async () => {
    const insertFailure = Object.assign(new Error("synthetic candidate-local receipt failure"), { code: "P0001" })
    const fake = client({ insertError: insertFailure })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).rejects.toMatchObject({
      name: "ActiveReviewedFillReclaimReceiptWriteError", message: "active_reviewed_fill_reclaim_receipt_write_failed",
    })
  })

  it.each([
    ["missing schema", "42P01"],
    ["missing privilege", "42501"],
    ["connection loss", "08006"],
    ["query cancellation", "57014"],
  ])("preserves a receipt INSERT %s as an infrastructure failure", async (_label, code) => {
    const insertFailure = Object.assign(new Error("database operation failed"), { code })
    const fake = client({ insertError: insertFailure })
    await expect(recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)).rejects.toBe(insertFailure)
  })

  it("reads only one exact versioned private row", async () => {
    const fake = client()
    await recordActiveReviewedFillReclaimReceipt(fake.client, owner, now)
    const write = fake.calls.find(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))!
    const payload = JSON.parse(String(write.values?.[4])) as unknown
    const row = { id: write.values?.[0], topic: write.values?.[1], aggregateId: write.values?.[2], idempotencyKey: write.values?.[3], payload }
    const reader = client({ prior: [row] })
    reader.query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload"')) return { rows: [row], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })
    await expect(readActiveReviewedFillReclaimReceipt(reader.client, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })).resolves.toMatchObject({
      outboxId: write.values?.[0], idempotencyKey: write.values?.[3],
      receipt: { schemaVersion: ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA, turnId: "turn-1", queuedLeaseVersion: 5, effectiveLeaseExpiresAt: effectiveExpiry.toISOString() },
    })
    await expect(readActiveReviewedFillReclaimReceipt(reader.client, { userId: "foreign", sessionId: "session-1", turnId: "turn-1" })).resolves.toBeNull()
    await expect(readActiveReviewedFillReclaimReceipt(reader.client, { userId: "user-1", sessionId: "foreign", turnId: "turn-1" })).resolves.toBeNull()
    const duplicate = client()
    duplicate.query.mockImplementation(async () => ({ rows: [row, row], rowCount: 2 }))
    await expect(readActiveReviewedFillReclaimReceipt(duplicate.client, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })).resolves.toBeNull()
  })
})
