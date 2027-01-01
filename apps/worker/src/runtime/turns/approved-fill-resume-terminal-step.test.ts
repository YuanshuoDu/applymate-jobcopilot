import type { Pool, PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import { acquireRootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { claimApprovedFillTerminalLease, getApprovedFillTerminalClaim } from "./approved-fill-terminal-claim.js"
import {
  approvedFillResumeTerminalStepData, createApprovedFillResumeTerminalStepDescriptor, writeApprovedFillResumeTerminalStep,
} from "./approved-fill-resume-terminal-step.js"
import { withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"
import type { AtomicTurnCompletionInput, TurnEngineEventInput } from "./turn-engine-types.js"

const { readProof, readSettledProof, readWitness, settledClaim } = vi.hoisted(() => ({
  readProof: vi.fn(), readSettledProof: vi.fn(), readWitness: vi.fn(), settledClaim: vi.fn(),
}))
vi.mock("../canonical-approved-application-submit-resume-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("../canonical-approved-application-submit-resume-proof.js")>(),
  readCanonicalApprovedApplicationSubmitResumeProof: readProof,
}))
vi.mock("../context/root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("../context/root-task-history-chronology-witness.js")>(),
  readRootTaskHistoryChronologyWitness: readWitness,
}))
vi.mock("./approved-fill-settled-terminal-claim.js", () => ({ getApprovedFillSettledTerminalClaim: settledClaim }))
vi.mock("./approved-fill-settled-terminal-proof.js", () => ({ readApprovedFillSettledTerminalProof: readSettledProof }))

type Row = Record<string, unknown>
const now = new Date("2026-11-22T10:00:00Z")
const checkedAt = new Date(now.getTime() + 50)
const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "wakeup:event-wake" }
const proof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: "user-1", sessionId: payload.sessionId, turnId: payload.turnId, rootTaskId: "root-1",
  turnOwnerId: payload.ownerId, turnLeaseVersion: 4, turnRevision: 7, applicationTaskId: "app-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 2, graphFingerprint: "a".repeat(64),
  approvalId: "application-fill:app-1:turn-1", waitItemId: "agent-wait:approval:application-fill:app-1:turn-1",
  approvalRevision: 3, resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64),
  approvalScopeHash: "e".repeat(64), state: "form_filled", workerTaskId: null, outboxId: null,
}
const authorized = { ...proof, state: "submission_authorized" as const, workerTaskId: "worker-task-1", outboxId: "submit-outbox-1" }
const settledProof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: proof.userId,
  sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId, applicationTaskId: proof.applicationTaskId,
  turnOwnerId: proof.turnOwnerId, turnLeaseVersion: proof.turnLeaseVersion } as unknown as ApprovedFillSettledTerminalProof
const anchor = { id: "turn-start-1", sessionId: proof.sessionId, turnId: proof.turnId, taskId: proof.rootTaskId,
  itemId: null, sequence: "19", type: "turn.started", actor: "orchestrator", correlationId: proof.turnId, causationId: null,
  idempotencyKey: `turn:${proof.turnId}:event:turn-started`, payload: { taskId: proof.rootTaskId, rootTaskId: proof.rootTaskId } }

async function prepare(claimedProof = proof) {
  settledClaim.mockReset().mockReturnValue(undefined)
  const wait = { waitKind: "approval", waitId: proof.approvalId, itemId: proof.waitItemId,
    turnId: proof.turnId, toolCallId: "application-submit:app-1", status: "approved" }
  const approved = { ...wait, nextTurnRevision: 5, answerAvailable: false }
  const route = { sessionId: proof.sessionId, turnId: proof.turnId, itemId: proof.waitItemId }
  const resolved = { ...route, id: "event-resolved", taskId: proof.applicationTaskId, sequence: "10", type: "approval.resolved",
    actor: "user", correlationId: proof.approvalId, causationId: proof.waitItemId, idempotencyKey: "agent-wait-command:command-1", payload: approved }
  const wake = { ...route, id: "event-wake", taskId: null, sequence: "11", type: "turn.wakeup", actor: "user",
    correlationId: proof.turnId, causationId: resolved.id, idempotencyKey: `${resolved.idempotencyKey}:wakeup`, payload: approved }
  const resumed = { ...route, id: "event-resumed", taskId: null, sequence: "12", type: "turn.resumed", actor: "system",
    correlationId: proof.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`, payload: { ...wait, resumedFromEventId: wake.id } }
  const dispatchId = "turn-dispatch-1"
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (sql.includes("AS transaction_id") || sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "77" }] }
    if (sql.includes('SELECT session."userId", turn."rootTaskId"')) return { rows: [{ userId: proof.userId, rootTaskId: proof.rootTaskId }] }
    if (sql.includes('FROM "application_tasks" AS app') && sql.includes('JOIN "agent_approvals" AS approval')) {
      expect(args).toEqual([payload.turnId, payload.sessionId, proof.userId])
      expect(sql).toContain(`app."checkpoint"='form_filled'`)
      expect(sql).toContain(`approval."type"='submit_application' AND approval."status"='approved'`)
      expect(sql).toContain(`item."type"='approval_request' AND item."status"='completed'`)
      return { rows: [{ "?column?": 1 }] }
    }
    if (sql.includes('SELECT "id", "userId", "status" FROM "agent_sessions"')) {
      expect(args).toEqual([payload.sessionId, proof.userId])
      return { rows: [{ id: proof.sessionId, userId: proof.userId, status: "running" }] }
    }
    if (sql.includes('SELECT "id" FROM "agent_sessions"')) return { rows: [{ id: proof.sessionId }] }
    if (sql.startsWith('UPDATE "agent_turns"')) return { rows: [{
      id: proof.turnId, sessionId: proof.sessionId, userId: proof.userId, rootTaskId: proof.rootTaskId, leaseOwnerId: payload.ownerId,
      leaseVersion: proof.turnLeaseVersion, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000), revision: proof.turnRevision,
    }] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: proof.rootTaskId }] }
    if (sql.includes('FROM "agent_events"')) return { rows: [resolved, wake, resumed] }
    if (sql.includes('FROM "agent_outbox" AS dispatch')) return { rows: [{ id: dispatchId, topic: "agent.turn.dispatch", aggregateId: proof.sessionId,
      idempotencyKey: `turn-dispatch:${proof.turnId}`, payload, publishedAt: null, attemptCount: 6 }] }
    if (sql.startsWith('UPDATE "agent_outbox"')) return { rows: [{ id: dispatchId }], rowCount: 1 }
    return { rows: [] }
  })
  const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pick<Pool, "connect">
  readProof.mockResolvedValueOnce(claimedProof)
  const lease = await claimApprovedFillTerminalLease({ pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })
  const receipt = lease && getApprovedFillTerminalClaim(lease)
  if (!lease || !receipt) throw new Error("Synthetic claim unavailable")
  if ("schemaVersion" in receipt) throw new Error("Unexpected settled receipt in legacy terminal Step test")
  const owner: TurnExecutionOwnerFence = { ...lease, kind: "turn", taskId: proof.rootTaskId, rootTaskId: proof.rootTaskId }
  const plan = { lease, proof: receipt, rootTaskId: proof.rootTaskId, ordinal: 2, inputThroughSequence: 4n,
    modelProfileSnapshot: { provider: "test", nested: { first: 1, second: 2 } }, stepCount: 3, toolCallCount: 1 }
  const descriptor = createApprovedFillResumeTerminalStepDescriptor(plan)
  const step = approvedFillResumeTerminalStepData(descriptor)!
  const terminal: AtomicTurnCompletionInput = { stepId: step.stepId, finalItemId: "final-1", finalContent: { text: "completed" },
    stepCount: 3, toolCallCount: 1, usage: { inputTokens: 5, outputTokens: 4, estimatedCostUsd: 0.001 } }
  return { owner, plan, descriptor, terminal }
}

async function prepareSettled() {
  const lease = { turnId: proof.turnId, sessionId: proof.sessionId, userId: proof.userId, ownerId: proof.turnOwnerId,
    leaseVersion: proof.turnLeaseVersion, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000) }
  settledClaim.mockImplementation(current => current === lease ? settledProof : undefined)
  const plan = { lease, proof: settledProof, approvals: { inspectSubmissionInTransaction: vi.fn() }, rootTaskId: proof.rootTaskId,
    ordinal: 2, inputThroughSequence: 4n, modelProfileSnapshot: { provider: "test" }, stepCount: 3, toolCallCount: 1 }
  const descriptor = createApprovedFillResumeTerminalStepDescriptor(plan)
  const data = approvedFillResumeTerminalStepData(descriptor)!
  const owner: TurnExecutionOwnerFence = { ...lease, kind: "turn", taskId: proof.rootTaskId, rootTaskId: proof.rootTaskId }
  const terminal: AtomicTurnCompletionInput = { stepId: data.stepId, finalItemId: "final-1", finalContent: { text: "completed" },
    stepCount: 3, toolCallCount: 1, usage: { inputTokens: 5, outputTokens: 4, estimatedCostUsd: 0.001 } }
  return { owner, plan, descriptor, terminal }
}

type Prepared = Awaited<ReturnType<typeof prepare>>
type TerminalCandidate = Pick<Prepared, "owner" | "descriptor" | "terminal">
type Rows = { step: Row | null; events: Row[]; outboxes: Row[] }

function fixture(options: { stopped?: boolean; pendingStop?: boolean; xidDrift?: boolean; appendFailure?: Error; omitOutbox?: boolean; sessionStatus?: string } = {}) {
  let persisted: Rows = { step: null, events: [], outboxes: [] }
  let transaction: Rows | undefined
  let tenant: unknown
  const active = () => {
    if (!transaction) throw new Error("Missing caller transaction")
    return transaction
  }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (sql.startsWith("BEGIN")) {
      transaction = structuredClone(persisted)
      return { rows: [] }
    }
    const tx = active()
    if (sql === "COMMIT") persisted = tx
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      transaction = undefined
      return { rows: [] }
    }
    if (sql.includes("set_config")) {
      tenant = args[1]
      return { rows: [] }
    }
    if (sql.includes("AS transaction_id") || sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "100" }] }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.includes("current_setting")) return { rows: [{ xid8: options.xidDrift ? "101" : "100", userId: tenant }] }
    if (sql.includes('AS "xid8"')) return { rows: [{ xid8: "100" }] }
    if (sql.includes('AS "checkedAt"')) {
      const exactStopKey = `agent-task-graph-stop:${proof.sessionId}:${proof.turnId}`
      const stopped = (options.stopped || options.pendingStop) && sql.includes(`stopped."type"='turn.interrupted'`)
        && sql.includes('FROM "agent_outbox"') && args[6] === exactStopKey
      const sessionStatus = options.sessionStatus ?? "running"
      const allowed = ["running", "waiting_for_user"].includes(sessionStatus)
        || args[7] === true && sessionStatus === "completed"
      return { rows: stopped || !allowed ? [] : [{ id: proof.turnId, checkedAt }] }
    }
    if (sql.includes('"taskId"=$3 AND "idempotencyKey"=$4')) return { rows: [anchor] }
    if (sql.includes('SELECT root_task."budgetSnapshot"')) return { rows: [{ budgetSnapshot: { limits: { maxSteps: 32 } } }] }
    if (sql.includes('COUNT(*)::bigint AS "used"')) return { rows: [{ used: "2" }] }
    if (sql.includes('COALESCE(MAX("ordinal")')) return { rows: [{ ordinal: tx.step ? 3 : 2 }] }
    if (sql.startsWith('INSERT INTO "agent_steps"')) {
      const [id, sessionId, turnId, taskId, ordinal, inputThroughSequence, model, startedAt] = args
      tx.step = { id, sessionId, turnId, taskId, ordinal, attempt: 1, status: "streaming", inputThroughSequence,
        modelProfileSnapshot: JSON.parse(String(model)), consumedInputIds: [], startedAt, providerResponseId: null,
        providerConversationId: null, inputSnapshotId: null, parentStepId: null }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "agent_steps"')) {
      if (!tx.step) throw new Error("Step missing on completion")
      Object.assign(tx.step, { status: "completed", completedAt: args[0], finishReason: "stop", errorCode: null,
        inputTokens: 0, outputTokens: 0, estimatedCostUsd: "0.00000000" })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_steps"')) return { rows: tx.step ? [tx.step] : [] }
    if (sql.includes('FROM "agent_events"')) return { rows: tx.events }
    if (sql.includes('FROM "agent_outbox"')) return { rows: tx.outboxes.filter(row => row.idempotencyKey === args[0] || row.id === args[1]) }
    throw new Error("Unexpected terminal Step SQL")
  })
  const client = { query, release: vi.fn() } as unknown as PoolClient
  const pool = { connect: async () => client } as Pick<Pool, "connect">
  const appendEvent = vi.fn(async (current: Pick<PoolClient, "query">, event: TurnEngineEventInput) => {
    expect(current).toBe(client)
    const { owner, id, type, idempotencyKey, itemId, correlationId, causationId, payload: content } = event
    const tx = active()
    if (type === "step.completed" && options.appendFailure) throw options.appendFailure
    const envelope = { sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId, type, actor: "orchestrator",
      correlationId, causationId, idempotencyKey, sequence: String(20 + tx.events.length), payload: content }
    tx.events.push({ id, ...envelope })
    if (!options.omitOutbox) tx.outboxes.push({ id: `agent-outbox-${id}`, topic: "agent.events", aggregateId: owner.sessionId,
      idempotencyKey: `agent-event:${id}`, payload: { eventId: id, ...envelope } })
    return { id, type, itemId, correlationId, causationId, payload: content }
  })
  const write = (prepared: TerminalCandidate, alreadyCommitted = false) => withTurnTerminalTransaction(pool, prepared.owner.userId,
    { guarded: true, reviewedFillSourceFence: true }, async current => {
      const chronologyLock = await acquireRootTaskHistoryChronologyLock(current, prepared.owner.userId)
      return writeApprovedFillResumeTerminalStep({ client: current, owner: prepared.owner, terminal: prepared.terminal,
        descriptor: prepared.descriptor, now, alreadyCommitted, chronologyLock, appendEvent })
    })
  return { write, client, query, appendEvent, get persisted() { return persisted } }
}

const noWrites = (test: ReturnType<typeof fixture>) => {
  expect(test.query.mock.calls.some(([sql]) => /^(INSERT|UPDATE) /.test(sql))).toBe(false)
  expect(test.appendEvent).not.toHaveBeenCalled()
}

beforeEach(() => {
  readProof.mockReset().mockResolvedValue(proof)
  readSettledProof.mockReset().mockResolvedValue(settledProof)
  settledClaim.mockReset().mockReturnValue(undefined)
  readWitness.mockReset().mockResolvedValue({ eventId: "start-witness-1", xid8: "66" })
})

describe("approved Fill atomic terminal Step", () => {
  it("plans a stable Step only on the exact in-process claimed lease and proof", async () => {
    const candidate = await prepare()
    const plan = approvedFillResumeTerminalStepData(candidate.descriptor)!
    expect(plan).toMatchObject({ stepId: expect.stringMatching(/^approved-fill-resume:[a-f0-9]{64}:4:2$/), ordinal: 2, inputThroughSequence: 4n })
    expect(approvedFillResumeTerminalStepData({ ...candidate.descriptor })).toBeUndefined()
    expect(approvedFillResumeTerminalStepData(JSON.parse(JSON.stringify(candidate.descriptor)))).toBeUndefined()
    expect(() => createApprovedFillResumeTerminalStepDescriptor({ ...candidate.plan, lease: { ...candidate.plan.lease } }))
      .toThrow("approved_fill_terminal_descriptor_invalid")
    expect(() => createApprovedFillResumeTerminalStepDescriptor({ ...candidate.plan, proof: { ...candidate.plan.proof } }))
      .toThrow("approved_fill_terminal_descriptor_invalid")
    candidate.plan.modelProfileSnapshot.nested.first = 9
    expect(JSON.parse(plan.modelProfileSnapshot).nested.first).toBe(1)
  })

  it.each([{ claimed: proof, current: proof }, { claimed: proof, current: authorized }, { claimed: authorized, current: authorized }])
    ("writes one zero-usage Step for the exact current receipt", async ({ claimed, current }) => {
      const candidate = await prepare(claimed)
      const test = fixture()
      readProof.mockResolvedValueOnce(current)
      const completedId = await test.write(candidate)
      const stepId = candidate.terminal.stepId
      const startedId = `turn:${proof.turnId}:event:step-started:${stepId}`
      expect(completedId).toBe(`turn:${proof.turnId}:event:step-completed:${stepId}`)
      expect(test.persisted.step).toMatchObject({ id: stepId, taskId: proof.rootTaskId, status: "completed", attempt: 1, ordinal: 2,
        consumedInputIds: [], inputTokens: 0, outputTokens: 0, finishReason: "stop", errorCode: null,
        providerResponseId: null, providerConversationId: null, startedAt: now, completedAt: now })
      expect(test.persisted.events).toMatchObject([{ id: startedId, type: "step.started", causationId: anchor.id, payload: { stepId, ordinal: 2 } },
        { id: completedId, type: "step.completed", causationId: startedId, payload: { stepId, status: "completed" } }])
      expect(test.persisted.outboxes).toHaveLength(2)
      expect(readProof).toHaveBeenLastCalledWith(test.client, { lease: candidate.plan.lease, rootTaskId: proof.rootTaskId, now: checkedAt })
      expect(readWitness).toHaveBeenCalledWith(test.client, expect.objectContaining({ boundaryEventId: anchor.id, boundary: "turn_start" }))
    })

  it("replays only the already persisted Step and event receipts without appending again", async () => {
    const candidate = await prepare()
    const test = fixture()
    const completedId = await test.write(candidate)
    test.persisted.step!.modelProfileSnapshot = { provider: "test", nested: { second: 2, first: 1 } }
    const snapshot = structuredClone(test.persisted)
    const beginReplay = test.query.mock.calls.length
    readProof.mockReset().mockResolvedValue(null)
    await expect(test.write(candidate, true)).resolves.toBe(completedId)
    expect(readProof).not.toHaveBeenCalled()
    expect(test.appendEvent).toHaveBeenCalledTimes(2)
    expect(test.query.mock.calls.slice(beginReplay).some(([sql]) => /^(INSERT|UPDATE) /.test(sql))).toBe(false)
    expect(test.persisted).toEqual(snapshot)
  })

  it("revalidates a completed Session for the exact settled proof before writing its terminal Step", async () => {
    const candidate = await prepareSettled()
    const test = fixture({ sessionStatus: "completed" })
    await expect(test.write(candidate)).resolves.toBe(`turn:${proof.turnId}:event:step-completed:${candidate.terminal.stepId}`)
    const check = test.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('AS "checkedAt"'))
    expect(check?.[0]).toContain(`($8::boolean AND session."status"='completed')`)
    expect(check?.[1]?.[7]).toBe(true)
    expect(readSettledProof).toHaveBeenCalledOnce()
  })

  it("does not extend completed-Session admission to the legacy pre-submit proof", async () => {
    const candidate = await prepare()
    const test = fixture({ sessionStatus: "completed" })
    readProof.mockClear()
    await expect(test.write(candidate)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    const check = test.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('AS "checkedAt"'))
    expect(check?.[1]?.[7]).toBe(false)
    expect(readProof).not.toHaveBeenCalled()
    noWrites(test)
  })

  it.each(["paused", "aborted", "archived", "failed"])("keeps settled completion closed for Session status %s", async sessionStatus => {
    const candidate = await prepareSettled()
    const test = fixture({ sessionStatus })
    await expect(test.write(candidate)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    expect(readSettledProof).not.toHaveBeenCalled()
    noWrites(test)
  })

  it("rejects a foreign lease generation or Step ID before reading the proof", async () => {
    const candidate = await prepare()
    for (const unrelated of [
      { ...candidate, owner: { ...candidate.owner, leaseVersion: candidate.owner.leaseVersion + 1 } },
      { ...candidate, terminal: { ...candidate.terminal, stepId: "another-step" } },
    ]) {
      const test = fixture()
      readProof.mockClear()
      await expect(test.write(unrelated)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
      expect(readProof).not.toHaveBeenCalled()
      noWrites(test)
    }
  })

  it("rejects missing or changed Step replay receipts without repairing them", async () => {
    const candidate = await prepare()
    const test = fixture()
    await expect(test.write(candidate, true)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    noWrites(test)
    await test.write(candidate)
    test.persisted.outboxes.pop()
    test.query.mockClear()
    test.appendEvent.mockClear()
    await expect(test.write(candidate, true)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    noWrites(test)
    expect(test.persisted.outboxes).toHaveLength(1)
  })

  it.each([null, { ...proof, graphRevision: 3 }, { ...proof, materialHash: "another" }])("rejects missing or drifted current proof before writing", async current => {
    const candidate = await prepare()
    const test = fixture()
    readProof.mockResolvedValueOnce(current)
    await expect(test.write(candidate)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    noWrites(test)
    expect(test.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
  })

  it.each([{ stopped: true }, { pendingStop: true }, { xidDrift: true }])("writes nothing under Stop or a different terminal transaction", async options => {
    const candidate = await prepare()
    const test = fixture(options)
    readProof.mockClear()
    await expect(test.write(candidate)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    expect(readProof).not.toHaveBeenCalled()
    noWrites(test)
    expect(test.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
    if ("pendingStop" in options) {
      const stopFence = test.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('FROM "agent_outbox"'))
      expect(stopFence?.[1]).toEqual([proof.turnId, proof.sessionId, proof.userId, proof.rootTaskId, payload.ownerId,
        proof.turnLeaseVersion, `agent-task-graph-stop:${proof.sessionId}:${proof.turnId}`, false])
    }
  })

  it("discards all Step and event writes when the second append fails or an outbox receipt is missing", async () => {
    const candidate = await prepare()
    const appendFailure = new Error("offline event append failed")
    const failed = fixture({ appendFailure })
    await expect(failed.write(candidate)).rejects.toBe(appendFailure)
    expect(failed.appendEvent).toHaveBeenCalledTimes(2)
    expect(failed.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
    expect(failed.persisted).toEqual({ step: null, events: [], outboxes: [] })
    const incomplete = fixture({ omitOutbox: true })
    await expect(incomplete.write(candidate)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    expect(incomplete.persisted).toEqual({ step: null, events: [], outboxes: [] })
  })
})
