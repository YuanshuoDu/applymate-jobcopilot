import { beforeEach, describe, expect, it, vi } from "vitest"
import { taskGraphItemId } from "./task-graph-snapshot.js"
import { bindRootBudgetWaitConsumerLease, consumeRootBudgetWaitOutcomes, withRootBudgetWaitConsumerTransaction } from "./root-budget-wait-consumer.js"
import { ROOT_BUDGET_WAIT_PROTOCOL_V1, TIMEOUT_MS, rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest } from "./root-budget-wait-protocol.js"

vi.mock("./task-graph-pg-event-validation.js", () => ({ parsePersistedTaskGraphReceipt: vi.fn() }))

const now = new Date("2026-12-07T12:00:00.000Z")
const lease = { turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1", userId: "user-1", leaseVersion: 4,
  leaseStartedAt: new Date(now.getTime() - 10_000), leaseExpiresAt: new Date(now.getTime() + 60_000) }
const ids = { root: "root-1", wait: "wait-1", waitStep: "wait-step", anchorStep: "source-step", event: "event-1", target: "child-a",
  postStep: rootBudgetWaitCandidateStepId("wait-1")! }
const graphId = taskGraphItemId(ids.root)
const createdAt = new Date(now.getTime() - TIMEOUT_MS - 60_000)
const deadlineAt = new Date(createdAt.getTime() + TIMEOUT_MS)
const resolvedAt = new Date(deadlineAt.getTime() - 1_000)
const graph = { schemaVersion: "agent-harness.v2.task-graph", nodes: [] }

function task(taskId: string, values: Record<string, unknown> = {}) {
  return { taskId, status: "completed", role: "researcher", subtreeComplete: true, pendingDescendantCount: 0,
    resultSummary: "sensitive-summary", failureReason: "sensitive-failure", ...values }
}
function outcome(values: Record<string, unknown> = {}) {
  return { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: ids.wait, status: "ready", errorCode: null,
    deadlineAt: deadlineAt.toISOString(), targetTaskIds: [ids.target], matchedTaskIds: [ids.target], tasks: [task(ids.target)], ...values }
}
function waitRow(values: Record<string, unknown> = {}) {
  return {
    id: ids.wait, userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: ids.root,
    stepId: ids.waitStep, idempotencyKey: "root-budget-wait:turn-1:source-step", protocolVersion: 1,
    anchorKind: "task_graph", anchorReceiptEventId: ids.event, anchorStepId: ids.anchorStep, anchorStepOrdinal: 0, anchorRevision: 1,
    targetTaskIds: [ids.target], matchedTaskIds: [ids.target], status: "ready", errorCode: null,
    deadlineAt, result: outcome(), createdAt, updatedAt: resolvedAt, resolvedAt, suspendedAt: null, consumedAt: null,
    waitStepRowId: ids.waitStep, waitStepSessionId: lease.sessionId, waitStepTurnId: lease.turnId, waitStepTaskId: ids.root,
    waitStepOrdinal: 1, waitStepAttempt: 1, waitStepStatus: "waiting_for_dependency",
    anchorStepRowId: ids.anchorStep, anchorStepSessionId: lease.sessionId, anchorStepTurnId: lease.turnId,
    anchorStepTaskId: ids.root, anchorStepRowOrdinal: 0, anchorStepAttempt: 1, anchorStepStatus: "completed",
    anchorEventRowId: ids.event, anchorEventSessionId: lease.sessionId, anchorEventTurnId: lease.turnId,
    anchorEventTaskId: ids.root, anchorEventItemId: graphId, anchorEventType: "item.started", anchorEventActor: "orchestrator",
    anchorEventCausationId: ids.anchorStep, anchorEventIdempotencyKey: `${graphId}:plan:0`, anchorEventPayload: { kind: "proposal", revision: 1 },
    anchorItemId: graphId, anchorItemSessionId: lease.sessionId, anchorItemTurnId: lease.turnId, anchorItemTaskId: ids.root,
    anchorItemType: "task_graph", anchorItemStepId: ids.anchorStep,
    boundWaitId: null, boundUserId: null, boundSessionId: null, boundTurnId: null, boundRootTaskId: null, boundStepId: null,
    boundInputThroughSequence: null, boundConsumedInputIds: null, boundOutcomeDigest: null, boundContextDigest: null,
    ...values,
  }
}
function taskTree(extra: readonly Record<string, unknown>[] = [], targetStatus = "completed") {
  return [{ id: ids.target, parentTaskId: ids.root, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: ids.root,
    status: targetStatus, role: "researcher", directTaskId: ids.target, depth: 1, cycle: false }, ...extra]
}
function fixture(options: { waits?: readonly Record<string, unknown>[]; tree?: readonly Record<string, unknown>[]; staleTurn?: boolean; bound?: boolean;
  boundStepStatus?: string; boundContextDigest?: string; boundOutcomeDigest?: string; boundStepId?: string; boundUserId?: string;
  workAdmitted?: boolean; changedTransaction?: boolean } = {}) {
  const waits = options.waits ?? [waitRow(options.bound ? {
    waitStepStatus: "completed", consumedAt: resolvedAt, boundWaitId: ids.wait,
    boundSessionId: lease.sessionId, boundTurnId: lease.turnId, boundRootTaskId: ids.root, boundStepId: options.boundStepId ?? ids.postStep,
    boundUserId: options.boundUserId ?? lease.userId, boundInputThroughSequence: "8", boundConsumedInputIds: ["input-1"],
    boundOutcomeDigest: options.boundOutcomeDigest ?? rootBudgetWaitOutcomeDigest(outcome()),
    boundContextDigest: options.boundContextDigest ?? "b".repeat(64),
  } : {})]
  const candidateCreatedAt = waits[0]?.resolvedAt ?? resolvedAt
  const tree = options.tree ?? taskTree()
  const queries: string[] = []
  let transactionReads = 0
  const client = { query: vi.fn(async (sql: string, params: unknown[] = []) => {
    queries.push(sql)
    if (sql.startsWith("BEGIN") || sql.startsWith("COMMIT") || sql.startsWith("ROLLBACK") || sql.startsWith("SAVEPOINT") || sql.startsWith("RELEASE SAVEPOINT")) return { rows: [], rowCount: 0 }
    if (sql.includes("set_config('app.user_id'")) return { rows: [{ set_config: lease.userId }], rowCount: 1 }
    if (sql.includes("txid_current()")) {
      transactionReads += 1
      return { rows: [{ transactionId: options.changedTransaction && transactionReads > 1 ? "102" : "101", isolationLevel: "read committed", readOnly: "off" }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_sessions" WHERE')) return { rows: [{ id: lease.sessionId }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns" WHERE')) return { rows: [{ id: lease.turnId, sessionId: lease.sessionId, userId: lease.userId, rootTaskId: ids.root,
      status: "in_progress", leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseStartedAt: lease.leaseStartedAt,
      leaseExpiresAt: options.staleTurn ? new Date(now.getTime() - 1) : lease.leaseExpiresAt, dbNow: now }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS task JOIN "agent_sessions"')) return { rows: [{ id: ids.root, sessionId: lease.sessionId, turnId: lease.turnId,
      rootTaskId: ids.root, parentTaskId: null, role: "orchestrator", taskType: "root", status: "running", leaseOwner: lease.ownerId,
      leaseExpiresAt: lease.leaseExpiresAt, attemptCount: 1, interruptRequestedAt: null, completedAt: null, closedAt: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions" AS session')) return { rows: options.workAdmitted === false ? [] : [{ id: lease.sessionId }], rowCount: options.workAdmitted === false ? 0 : 1 }
    if (sql.includes('FROM "agent_root_budget_waits" AS wait')) return { rows: [...waits], rowCount: waits.length }
    if (sql.includes('FROM "agent_items" AS item')) return { rows: [{ id: graphId, revision: 1, content: graph }], rowCount: 1 }
    if (sql.includes("WITH RECURSIVE tree AS")) return { rows: [...tree], rowCount: tree.length }
    if (sql.includes('FROM "sub_agent_tasks" WHERE "id" = ANY')) return { rows: tree.map(row => ({ id: row.id })), rowCount: tree.length }
    if (sql.includes('FROM "agent_steps" WHERE "id" = $1')) return { rows: [{ id: ids.postStep, sessionId: lease.sessionId, turnId: lease.turnId,
      taskId: ids.root, ordinal: 2, attempt: 1, status: options.bound ? options.boundStepStatus ?? "streaming" : "queued", createdAt: candidateCreatedAt, inputThroughSequence: "8",
      consumedInputIds: ["input-1"] }], rowCount: 1 }
    if (sql.startsWith("UPDATE ")) throw new Error("consumer must not write the binding or consumedAt")
    throw new Error(`unexpected query: ${sql}`)
  }), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client), query: vi.fn(() => { throw new Error("must use checked-out client") }) }
  const turn = { id: lease.turnId, sessionId: lease.sessionId, userId: lease.userId, status: "in_progress", leaseOwnerId: lease.ownerId,
    leaseVersion: lease.leaseVersion, leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt, rootTaskId: ids.root }
  const owner = { kind: "turn" as const, userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, taskId: ids.root,
    rootTaskId: ids.root, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseExpiresAt: lease.leaseExpiresAt }
  const run = (stepId?: string) => withRootBudgetWaitConsumerTransaction({ pool: pool as never, userId: lease.userId,
    work: async ({ transaction }) => {
      const bound = await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: ids.root, now })
      return consumeRootBudgetWaitOutcomes({ ...bound, now: bound.now, ...(stepId ? { stepId } : {}) })
    } })
  return { client, pool, queries, run, turn }
}

describe("Root budget wait consumer", () => {
  beforeEach(() => vi.clearAllMocks())

  it("returns a read-only candidate with safe projection and canonical outcome digest", async () => {
    const fake = fixture()
    const result = await fake.run(ids.postStep)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ kind: "unbound_candidate", waitId: ids.wait, outcomeDigest: rootBudgetWaitOutcomeDigest(outcome()) })
    expect(result[0]?.projection.outcome.tasks[0]).toMatchObject({ resultSummary: null, failureReason: null, subtreeComplete: true })
    expect(fake.queries.some(sql => sql.startsWith("UPDATE "))).toBe(false)
    expect(fake.pool.query).not.toHaveBeenCalled()
    expect(fake.queries.some(sql => sql.startsWith("BEGIN ISOLATION LEVEL READ COMMITTED"))).toBe(true)
    expect(fake.queries.some(sql => sql.includes('FROM "agent_sessions" AS session'))).toBe(true)
  })

  it.each([0, 2, ROOT_BUDGET_WAIT_PROTOCOL_V1, null])("rejects unsupported persisted protocol version %s", async protocolVersion => {
    const fake = fixture({ waits: [waitRow({ protocolVersion })] })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_wait_scope_invalid")
    expect(fake.queries.some(sql => sql.startsWith("UPDATE "))).toBe(false)
  })

  it("rejects owner or lease drift before reading wait records", async () => {
    const fake = fixture({ staleTurn: true })
    await expect(fake.run()).rejects.toThrow("root_budget_wait_turn_fenced")
    expect(fake.queries.some(sql => sql.includes('FROM "agent_root_budget_waits"'))).toBe(false)
    expect(fake.queries.some(sql => sql.startsWith("ROLLBACK"))).toBe(true)
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("rejects a pause winner under the locked Session before reading wait state", async () => {
    const fake = fixture({ workAdmitted: false })
    await expect(fake.run(ids.postStep)).rejects.toThrow("Session work is fenced")
    expect(fake.queries.some(sql => sql.includes('FROM "agent_root_budget_waits"'))).toBe(false)
    expect(fake.queries.some(sql => sql.includes('FROM "sub_agent_tasks" AS task JOIN'))).toBe(false)
    expect(fake.queries.some(sql => sql.startsWith("ROLLBACK"))).toBe(true)
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("rejects a transaction capability after its exact transaction changes", async () => {
    const fake = fixture({ changedTransaction: true })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_transaction_changed")
    expect(fake.queries.some(sql => sql.includes('FROM "agent_sessions" WHERE'))).toBe(false)
    expect(fake.queries.some(sql => sql.startsWith("ROLLBACK"))).toBe(true)
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("does not accept a caller-constructed transaction token", async () => {
    const fake = fixture()
    await expect(consumeRootBudgetWaitOutcomes({ transaction: {} as never, lease, turn: {
      id: lease.turnId, sessionId: lease.sessionId, userId: lease.userId, rootTaskId: ids.root, status: "in_progress",
      leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion, leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt,
    }, now })).rejects.toThrow("root_budget_wait_transaction_owner_mismatch")
    expect(fake.queries).toHaveLength(0)
  })

  it("does not allow the transaction owner's base token to read before DB lease binding", async () => {
    const fake = fixture()
    await expect(withRootBudgetWaitConsumerTransaction({ pool: fake.pool as never, userId: lease.userId,
      work: ({ transaction }) => consumeRootBudgetWaitOutcomes({ transaction, lease, turn: fake.turn, now, stepId: ids.postStep }) }))
      .rejects.toThrow("root_budget_wait_transaction_owner_mismatch")
    expect(fake.queries.some(sql => sql.includes('FROM "agent_root_budget_waits"'))).toBe(false)
    expect(fake.queries.some(sql => sql.startsWith("ROLLBACK"))).toBe(true)
  })

  it("fails closed when the resolved result disagrees with durable subtree state", async () => {
    const bad = waitRow({ result: outcome({ tasks: [task(ids.target, { status: "running", subtreeComplete: false, matchedTaskIds: [] })] }) })
    const fake = fixture({ waits: [bad] })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_outcome_invalid")
  })

  it.each(["failed", "interrupted"])("rejects a %s anchor Step", async status => {
    const fake = fixture({ waits: [waitRow({ anchorStepStatus: status })] })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_anchor_invalid")
  })

  it("rejects a stale anchor attempt", async () => {
    const fake = fixture({ waits: [waitRow({ anchorStepAttempt: 2 })] })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_anchor_invalid")
  })

  it("preserves a scope conflict as explicit non-success when a new waitable direct child exists", async () => {
    const conflict = waitRow({ status: "scope_conflict", errorCode: "root_budget_wait_scope_changed", matchedTaskIds: [],
      result: outcome({ status: "scope_conflict", errorCode: "root_budget_wait_scope_changed", matchedTaskIds: [] }) })
    const extra = { id: "child-b", parentTaskId: ids.root, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: ids.root,
      status: "running", role: "researcher", directTaskId: "child-b", depth: 1, cycle: false }
    const fake = fixture({ waits: [conflict], tree: [...taskTree(), extra] })
    const result = await fake.run(ids.postStep)
    expect(result[0]?.projection.outcome).toMatchObject({ status: "scope_conflict", matchedTaskIds: [], errorCode: "root_budget_wait_scope_changed" })
  })

  it("keeps timeout explicit and does not resolve it as ready", async () => {
    const timeoutAt = new Date(deadlineAt.getTime() + 1_000)
    const timedOut = waitRow({ status: "timed_out", deadlineAt, resolvedAt: timeoutAt,
      matchedTaskIds: [], result: outcome({ status: "timed_out", matchedTaskIds: [], tasks: [task(ids.target, { status: "completed", subtreeComplete: false, pendingDescendantCount: 1 })] }) })
    const running = taskTree([{ id: "child-descendant", parentTaskId: ids.target, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: ids.root,
      status: "running", role: "analyst", directTaskId: ids.target, depth: 2, cycle: false }], "completed")
    const fake = fixture({ waits: [timedOut], tree: running })
    const result = await fake.run(ids.postStep)
    expect(result[0]?.projection.outcome.status).toBe("timed_out")
    expect(result[0]?.projection.outcome.tasks[0]?.subtreeComplete).toBe(false)
  })

  it("accepts a persisted target deadline earlier than the fixed one-hour cap", async () => {
    const earlyDeadline = new Date(createdAt.getTime() + TIMEOUT_MS / 2)
    const earlyResolvedAt = new Date(earlyDeadline.getTime() + 1_000)
    const timedOutOutcome = outcome({ status: "timed_out", deadlineAt: earlyDeadline.toISOString(), matchedTaskIds: [],
      tasks: [task(ids.target, { status: "completed", subtreeComplete: false, pendingDescendantCount: 1 })] })
    const timedOut = waitRow({ status: "timed_out", deadlineAt: earlyDeadline, resolvedAt: earlyResolvedAt, matchedTaskIds: [], result: timedOutOutcome })
    const tree = taskTree([{ id: "child-descendant", parentTaskId: ids.target, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: ids.root,
      status: "running", role: "analyst", directTaskId: ids.target, depth: 2, cycle: false }], "completed")
    const result = await fixture({ waits: [timedOut], tree }).run(ids.postStep)
    expect(result[0]?.projection.outcome).toMatchObject({ status: "timed_out", deadlineAt: earlyDeadline.toISOString() })
  })

  it("rejects deadlines outside the strict creation-to-one-hour range", async () => {
    for (const invalidDeadline of [createdAt, new Date(createdAt.getTime() + TIMEOUT_MS + 1)]) {
      const bad = waitRow({ deadlineAt: invalidDeadline, result: outcome({ deadlineAt: invalidDeadline.toISOString() }) })
      await expect(fixture({ waits: [bad] }).run(ids.postStep)).rejects.toThrow("root_budget_wait_outcome_invalid")
    }
  })

  it("does not consume an unbound outcome when an unknown Step is supplied", async () => {
    const fake = fixture()
    await expect(fake.run("foreign-step")).rejects.toThrow("root_budget_wait_candidate_step_invalid")
    expect(fake.queries.some(sql => sql.startsWith("UPDATE "))).toBe(false)
  })

  it("replays only the exact bound Step after checking its durable input fence", async () => {
    const fake = fixture({ bound: true, tree: taskTree([], "running") })
    const result = await fake.run(ids.postStep)
    expect(result[0]).toMatchObject({ kind: "bound_replay", waitId: ids.wait, stepId: ids.postStep,
      outcomeDigest: rootBudgetWaitOutcomeDigest(outcome()), contextDigest: "b".repeat(64) })
    expect(result[0]?.projection.id).toBe(`root-budget-wait:${ids.wait}`)
    expect(fake.queries.some(sql => sql.includes("WITH RECURSIVE tree AS"))).toBe(false)
  })

  it("replays a timeout snapshot after its targets progress", async () => {
    const timeoutAt = new Date(deadlineAt.getTime() + 1_000)
    const historicalOutcome = outcome({ status: "timed_out", matchedTaskIds: [], tasks: [task(ids.target, {
      status: "running", subtreeComplete: false, pendingDescendantCount: 1,
    })] })
    const resolved = waitRow({ status: "timed_out", matchedTaskIds: [], result: historicalOutcome, resolvedAt: timeoutAt,
      waitStepStatus: "completed", consumedAt: timeoutAt, boundWaitId: ids.wait, boundUserId: lease.userId,
      boundSessionId: lease.sessionId, boundTurnId: lease.turnId, boundRootTaskId: ids.root, boundStepId: ids.postStep,
      boundInputThroughSequence: "8", boundConsumedInputIds: ["input-1"], boundOutcomeDigest: rootBudgetWaitOutcomeDigest(historicalOutcome),
      boundContextDigest: "b".repeat(64) })
    const fake = fixture({ bound: true, waits: [resolved], tree: taskTree([], "completed") })
    const result = await fake.run(ids.postStep)
    expect(result[0]?.projection.outcome).toMatchObject({ status: "timed_out", matchedTaskIds: [],
      tasks: [{ status: "running", subtreeComplete: false, pendingDescendantCount: 1 }] })
    expect(fake.queries.some(sql => sql.includes("WITH RECURSIVE tree AS"))).toBe(false)
  })

  it("fails closed on a malformed bound step identity even when selection would hide it", async () => {
    const fake = fixture({ bound: true, boundStepId: "foreign-root-step" })
    await expect(fake.run("foreign-root-step")).rejects.toThrow("root_budget_wait_binding_identity_invalid")
  })

  it("fails closed on a foreign bound owner before returning an empty selection", async () => {
    const fake = fixture({ bound: true, boundUserId: "foreign-user" })
    await expect(fake.run("unrelated-step")).rejects.toThrow("root_budget_wait_binding_identity_invalid")
  })

  it("fails closed when an immutable bound outcome digest changes", async () => {
    const fake = fixture({ bound: true, boundOutcomeDigest: "c".repeat(64) })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_binding_invalid")
  })

  it("rejects a bound row that still points to a queued candidate", async () => {
    const fake = fixture({ bound: true, boundStepStatus: "queued" })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_binding_step_invalid")
  })

  it("rejects a malformed bound context digest", async () => {
    const fake = fixture({ bound: true, boundContextDigest: "B".repeat(64) })
    await expect(fake.run(ids.postStep)).rejects.toThrow("root_budget_wait_binding_context_digest_invalid")
  })

  it("returns nothing for a different bound Step without consuming or projecting that outcome", async () => {
    const fake = fixture({ bound: true })
    await expect(fake.run("other-step")).resolves.toEqual([])
    expect(fake.queries.some(sql => sql.startsWith("UPDATE "))).toBe(false)
  })

})
