import { createHash } from "node:crypto"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { protocolScope } from "../runtime/approval/types.js"
import { completedFillDispatchKeys } from "./application-completed-fill-outbox.js"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { readGuardedCompletedFillTarget } from "./application-task-full-loop.completed-fill-target.fixture.mjs"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { REVIEWED_COMPLETED_FILL_URL, REVIEWED_MULTIPART_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const userId = "full-loop-user-synthetic"
const sessionId = "synthetic-session", fillTurnId = "synthetic-fill", rootTaskId = "synthetic-original-root"
const jobId = "synthetic-job", applicationTaskId = "synthetic-application-task", sourceTurnId = "synthetic-reviewed-source"
const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`
const coordinates = { userId, sessionId, fillTurnId, rootTaskId, jobId, applicationTaskId, approvalId, sourceTurnId }
const approvalScope = { resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: "c".repeat(64),
  nonceHash: "d".repeat(64), revision: 1, expiresAt: new Date("2099-01-01T00:00:00.000Z") }
const constraintHash = await hashApprovalScope(protocolScope({
  ...approvalScope, userId, sessionId, turnId: fillTurnId, jobId,
  toolCallId: `application-submit:${applicationTaskId}`, action: "submit_application",
}, approvalScope.nonceHash))
const digest = createHash("sha256").update(JSON.stringify([applicationTaskId, fillTurnId, approvalId])).digest("hex")
const workerTaskId = `apply-submit-${digest}`
const outboxId = `application-submit-outbox-${digest}`, idempotencyKey = `application-submit:${digest}`
const topic = "application.submit.dispatch"
const turnDigest = createHash("sha256").update(fillTurnId).digest("hex")
const stepId = `approved-fill-resume:${turnDigest}:3:2`
const finalItemId = `turn:${fillTurnId}:item:final:${stepId}`
const terminalEventId = `turn:${fillTurnId}:event:turn-completed`

const privateTopic = "application.completed-fill.dispatch.v1"
const reads = {
  tenant: "current_setting('app.user_id', true)",
  root: 'FROM "agent_sessions" AS session',
  approval: 'FROM "agent_approvals"',
  selection: 'SELECT "input" FROM "agent_turns"',
  queued: 'FROM "application_tasks" AS task',
  outbox: 'FROM "agent_outbox"',
  privateLock: "completed_fill_execution_private_source_lock_v1",
  dispatch: "completed_fill_execution_dispatch_state_v1",
}
type Read = keyof typeof reads
type Rows = Record<Read, Record<string, unknown>[]>

function witness(applyUrl: string = REVIEWED_MULTIPART_URL as string) {
  const identity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId: approvalId, constraintHash }
  const submitPayload = { ...identity, operation: "submit", applyUrl, personaId: "server-side", resumePath: "" }
  const storedPayload = { ...identity, workerTaskId, submitPayload }
  const usage = { inputTokens: 7, outputTokens: 9, estimatedCostUsd: 0.0001 }
  const final = { schemaVersion: "agent-harness.v2.final", completed: true, terminalReason: "goal_satisfied",
    evidenceRefs: ["approved-application-fill-completed"], response: "Task-reported results: synthetic Fill completed.",
    stepCount: 2, toolCallCount: 1, usage }
  const rows: Rows = {
    tenant: [{ bound: true }],
    root: [{ rootTaskId, result: { status: "completed", finalItemId, stepCount: 2, toolCallCount: 1, waitId: null },
      finalResponse: JSON.stringify(final), leaseVersion: 3, finalItemId, content: { text: final.response, final },
      stepId, ordinal: 2, terminalPayload: { turnId: fillTurnId, taskId: rootTaskId, finalItemId, usage },
      rootCompleted: true, terminalCompleted: true }],
    approval: [{ ...approvalScope, id: approvalId, jobId, scopeHash: constraintHash, approved: true }],
    selection: [{ input: { reviewedApplicationMaterialSource: {
      schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId,
    } } }],
    queued: [{ actor: "user", body: "User approved this job for background submission.",
      data: { ...identity, approvalId, workerTaskId } }],
    outbox: [{ id: outboxId, topic, aggregateId: sessionId, idempotencyKey, published: true, payload: storedPayload }],
    privateLock: [], dispatch: [],
  }
  return { rows, storedPayload }
}

function privateWitness() {
  const { rows, storedPayload } = witness(REVIEWED_COMPLETED_FILL_URL as string)
  const artifactHash = approvalScope.resourceHash
  const keys = completedFillDispatchKeys({ userId, sessionId, fillTurnId, applicationTaskId, jobId,
    approvalId, constraintHash, workerTaskId, sourceTurnId, artifactHash }, 1)!
  const publishedAt = new Date("2030-01-02T03:04:05.000Z")
  rows.privateLock = [{ aggregateId: sessionId, applicationTaskId, attemptCount: 1, constraintHash,
    fillTurnId, id: outboxId, idempotencyKey, jobId, publishedAt, receiptId: approvalId, sessionId,
    topic: privateTopic, userId, workerTaskId }]
  rows.outbox = [{ id: outboxId, topic: privateTopic, aggregateId: sessionId, idempotencyKey,
    payload: storedPayload, publishedAt, attemptCount: 1, lastError: null }]
  rows.dispatch = [{ executionState: "queued", dispatchState: "published", sourcePublished: true }]
  return { rows, storedPayload, keys }
}

function guardedClient(rows: Rows) {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    expect(sql).toMatch(/^SELECT\s/)
    expect(sql).not.toMatch(/\b(?:FOR UPDATE|FOR SHARE|INSERT INTO|UPDATE\s+"|DELETE FROM|set_config)\b/i)
    const found = (Object.keys(reads) as Read[]).filter(key => sql.includes(reads[key]))
    expect(found).toHaveLength(1)
    const result = rows[found[0]!]
    return { rows: result, rowCount: result.length }
  })
  return { query }
}

describe("guarded completed Fill fixture target", () => {
  beforeEach(() => vi.stubEnv("APPLICATION_TASK_FULL_LOOP_USER_ID", userId))
  afterEach(() => vi.unstubAllEnvs())

  it("returns the exact frozen durable publisher payload on the same tenant read-only client", async () => {
    const { rows, storedPayload } = witness()
    const before = JSON.stringify(storedPayload)
    const client = guardedClient(rows)
    const target = await readGuardedCompletedFillTarget(client, coordinates)
    expect(target).toBe(storedPayload)
    expect(target?.submitPayload).toBe(storedPayload.submitPayload)
    expect(JSON.stringify(target)).toBe(before)
    expect(Object.isFrozen(target)).toBe(true)
    expect(Object.isFrozen(target?.submitPayload)).toBe(true)
    expect(client.query.mock.calls.map(([, values]) => values)).toEqual([
      [userId], [sessionId, userId, fillTurnId, terminalEventId],
      [userId, sessionId, fillTurnId, applicationTaskId, jobId, `application-submit:${applicationTaskId}`],
      [fillTurnId, sessionId, userId],
      [applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, REVIEWED_MULTIPART_URL, approvalId],
      [sessionId, topic, outboxId, idempotencyKey, workerTaskId, approvalId, applicationTaskId, fillTurnId],
    ])
    const statements = client.query.mock.calls.map(([sql]) => sql)
    expect(statements[0]).toContain("current_setting('transaction_read_only') = 'on'")
    expect(statements[0]).toContain("'repeatable read'")
    expect(statements[1]).toContain('session."userId" = $2')
    expect(statements[1]).toContain("turn.status = 'completed'")
    expect(statements[1]).toContain('terminal.sequence = turn."terminalEventSequence"')
    expect(statements[2]).toContain('"userId" = $1 AND "sessionId" = $2 AND "turnId" = $3')
    expect(statements[2]).toContain('"consumedAt" IS NULL')
    expect(statements[2]).toContain('"expiresAt" > clock_timestamp()')
    expect(statements[4]).toContain('task."fillTurnSessionId" = $4 AND task."fillTurnUserId" = $2')
    expect(statements[4]).toContain("task.checkpoint = 'submission_authorized'")
    expect(statements[4]).toContain("job.url = $7")
    expect(statements[5]).toContain('"aggregateId" = $1 AND "topic" = $2')
    expect(statements[5]).toContain('"publishedAt" IS NOT NULL AND "lastError" IS NULL AND "attemptCount" > 0')
  })

  it("returns a private target only after its published ledger identity is re-read", async () => {
    const { rows, storedPayload, keys } = privateWitness()
    const client = guardedClient(rows)
    const target = await readGuardedCompletedFillTarget(client, coordinates, { privateDispatch: true })
    expect(target).toMatchObject({ ...storedPayload, dispatchTopic: privateTopic })
    expect(target?.submitPayload.applyUrl).toBe(REVIEWED_COMPLETED_FILL_URL)
    expect(Object.isFrozen(target)).toBe(true)
    expect(Object.isFrozen(target?.submitPayload)).toBe(true)
    expect(client.query.mock.calls.map(([, values]) => values)).toEqual([
      [userId], [sessionId, userId, fillTurnId, terminalEventId],
      [userId, sessionId, fillTurnId, applicationTaskId, jobId, `application-submit:${applicationTaskId}`],
      [fillTurnId, sessionId, userId],
      [applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, REVIEWED_COMPLETED_FILL_URL, approvalId],
      [outboxId, userId], [outboxId, sessionId, privateTopic],
      [keys.ledgerId, 1, userId, sessionId, fillTurnId, sourceTurnId, applicationTaskId, jobId, approvalId,
        workerTaskId, constraintHash, approvalScope.resourceHash, keys.outboxId, keys.dispatchKey,
        keys.sourceOutboxId, keys.sourceIdempotencyKey],
    ])
  })

  it.each([
    { dispatch: [{ executionState: "claimed", dispatchState: "published", sourcePublished: true }] },
    { dispatch: [] },
    { privateLock: [{ ...privateWitness().rows.privateLock[0], receiptId: "another-approval" }] },
    { outbox: [{ ...privateWitness().rows.outbox[0], publishedAt: null, attemptCount: 0 }] },
  ])("fails closed when the private publication witness is absent or changed", async override => {
    const { rows } = privateWitness()
    expect(await readGuardedCompletedFillTarget(guardedClient({ ...rows, ...override }), coordinates,
      { privateDispatch: true })).toBeNull()
  })

  it.each([
    { userId: "full-loop-user-foreign" }, { approvalId: "other-approved-receipt" },
    { rootTaskId: "" }, { sessionId: " session" }, { sourceTurnId: fillTurnId },
  ])("rejects untrusted or malformed coordinates before reading %j", async override => {
    const client = guardedClient(witness().rows)
    expect(await readGuardedCompletedFillTarget(client, { ...coordinates, ...override })).toBeNull()
    expect(client.query).not.toHaveBeenCalled()
  })

  it("does not read evidence when the client cannot prove the scoped read-only snapshot", async () => {
    const rows: Rows = witness().rows
    rows.tenant = [{ bound: false }]
    const client = guardedClient(rows)
    expect(await readGuardedCompletedFillTarget(client, coordinates)).toBeNull()
    expect(client.query).toHaveBeenCalledTimes(1)
  })

  it.each(["root", "approval", "selection", "queued", "outbox"] as const)("rejects a missing or duplicate %s read", async read => {
    const present: Rows = witness().rows
    const row = present[read][0]!
    expect(await readGuardedCompletedFillTarget(guardedClient({ ...present, [read]: [] }), coordinates)).toBeNull()
    expect(await readGuardedCompletedFillTarget(guardedClient({ ...present, [read]: [row, { ...row }] }), coordinates)).toBeNull()
  })

  it.each<{ read: Read; override: Record<string, unknown> }>([
    { read: "root", override: { rootTaskId: "synthetic-other-root" } },
    { read: "root", override: { rootCompleted: false } },
    { read: "root", override: { terminalCompleted: false } },
    { read: "root", override: { finalResponse: "{invalid" } },
    { read: "root", override: { stepId: "foreign-step" } },
    { read: "root", override: { content: { text: "unrelated final reply" } } },
    { read: "root", override: { result: { status: "completed", finalItemId: "foreign-item" } } },
    { read: "root", override: { terminalPayload: { turnId: "other-turn" } } },
    { read: "approval", override: { approved: false } },
    { read: "approval", override: { id: "another-approval" } },
    { read: "approval", override: { jobId: "another-job" } },
    { read: "approval", override: { scopeHash: "malformed" } },
    { read: "approval", override: { materialHash: "e".repeat(64) } },
    { read: "approval", override: { nonceHash: null } },
    { read: "approval", override: { revision: 2 } },
    { read: "selection", override: { input: {} } },
    { read: "selection", override: { input: { reviewedApplicationMaterialSource: "bad-marker" } } },
    { read: "queued", override: { actor: "worker" } },
    { read: "queued", override: { data: { receiptId: approvalId } } },
    { read: "outbox", override: { published: false } },
    { read: "outbox", override: { id: "wrong-outbox-id" } },
    { read: "outbox", override: { idempotencyKey: "wrong-outbox-key" } },
    { read: "outbox", override: { aggregateId: "another-session" } },
  ])("rejects an unbound or malformed witness $read $override", async ({ read, override }) => {
    const rows: Rows = witness().rows
    rows[read] = [{ ...rows[read][0], ...override }]
    expect(await readGuardedCompletedFillTarget(guardedClient(rows), coordinates)).toBeNull()
  })

  it("checks the existing reviewed source selection against fixture evidence when provided", async () => {
    const client = guardedClient(witness().rows)
    expect(await readGuardedCompletedFillTarget(client, { ...coordinates, sourceTurnId: "another-source-turn" })).toBeNull()
    expect(client.query).toHaveBeenCalledTimes(4)
  })

  it.each([
    { workerTaskId: "another-worker" }, { userId: "full-loop-user-foreign" },
    { constraintHash: "b".repeat(64) }, { executionId: "unexpected" },
  ])("rejects altered outbox envelope %j", async override => {
    const { rows, storedPayload } = witness()
    const malformed = { ...storedPayload, ...override }
    expect(await readGuardedCompletedFillTarget(guardedClient({
      ...rows, outbox: [{ ...rows.outbox[0], payload: malformed }],
    }), coordinates)).toBeNull()
    expect(Object.isFrozen(malformed)).toBe(false)
  })

  it.each([
    { operation: "fill" }, { fillTurnId: "another-turn" }, { jobId: "another-job" },
    { applyUrl: "https://boards.greenhouse.io/synthetic-wrong-path/jobs/2" },
    { applyUrl: `${REVIEWED_MULTIPART_URL}?alternate=1` }, { resumePath: "/synthetic-other-resume.pdf" },
    { dryRun: false }, { coverLetterPath: "/synthetic-extra.pdf" },
  ])("rejects changed or extended durable submit payload %j", async override => {
    const { rows, storedPayload } = witness()
    const payload = { ...storedPayload, submitPayload: { ...storedPayload.submitPayload, ...override } }
    expect(await readGuardedCompletedFillTarget(guardedClient({
      ...rows, outbox: [{ ...rows.outbox[0], payload }],
    }), coordinates)).toBeNull()
  })
})
