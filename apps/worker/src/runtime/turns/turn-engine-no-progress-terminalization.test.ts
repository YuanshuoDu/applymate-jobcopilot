import { beforeEach, describe, expect, it, vi } from "vitest"
import { createWorkerUsageAuthorizer, isTrustedWorkerBudgetDenial } from "../../queue/ai-usage-bridge.js"
import { InterruptRequestedError } from "../interrupt/registry.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { SCOUT_SHARED_OUTPUT_BUDGET_DENIAL } from "../subagents/durable-wait-historical-failure-proof.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import type { GraphTaskRow } from "../subagents/task-graph-pg-state.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "../subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, type StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import type { AtomicTurnNoProgressInput, TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool, TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { TASK_GRAPH_DENIAL_CHECKPOINT, type TurnExecutionOptions } from "./turn-execution-types.js"
import {
  buildTaskGraphDenialCheckpoint,
  parseTaskGraphDenialCheckpoint,
  taskGraphDenialCheckpointFromDecision,
  TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA,
  type TaskGraphDenialCheckpoint,
} from "./task-graph-terminal-assessment.js"
import { NoProgressError } from "../progress.js"
import { commitTurnNoProgress, matchedTaskGraphDenialCheckpoint, terminalizeNoProgressFailure, terminalizeTurnExecutionError, withTaskGraphDenialCheckpoint } from "./turn-engine-no-progress-terminalization.js"
import { TurnEngineError } from "./turn-engine-types.js"
import { stopForRepeatedTaskGraphDenial } from "./turn-execution-final-candidate.js"

const { cleanupMock } = vi.hoisted(() => ({ cleanupMock: vi.fn(async () => undefined) }))
vi.mock("../subagents/task-graph-pg-root-failure-cleanup.js", () => ({ cleanupFailedRootTaskGraph: cleanupMock }))
beforeEach(() => cleanupMock.mockReset().mockResolvedValue(undefined))

const owner = {
  kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "owner-1", leaseVersion: 4, leaseExpiresAt: new Date("2026-10-20T12:01:00.000Z"),
}
const now = new Date("2026-10-20T12:00:10.000Z")
const denial = {
  stepId: "step-3", finalItemId: "final-3", finalContent: { text: "safe stop" }, stepCount: 3, toolCallCount: 2,
  usage: { inputTokens: 12, outputTokens: 4, estimatedCostUsd: 0.001 }, inputThroughSequence: 8n, consumedInputIds: ["input-8"],
  reasonCode: "repeated_signature", signature: "task_graph_terminal_denial", stateFingerprint: "task_graph_terminal_denial",
}
const response = JSON.stringify({ completed: false, terminalReason: "no_progress", response: "safe stop" })
const checkpoint: TaskGraphDenialCheckpoint = { schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, taskId: owner.rootTaskId, graphRevision: 3, verificationDigest: "a".repeat(64) }

function fixture(input: { pending?: boolean; staleStepFence?: boolean; differentConsumedInputs?: boolean
  readCheckpoint?: (client?: TurnEngineQueryClient) => Promise<TaskGraphDenialCheckpoint | null> } = {}) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const events = new Map<string, Record<string, unknown>>()
  const outboxes = new Map<string, Record<string, unknown>>()
  const startEvent = { id: "step-start-event", sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId,
    itemId: null, sequence: "8", type: "step.started", actor: "orchestrator", correlationId: denial.stepId,
    causationId: null, idempotencyKey: `turn:${owner.turnId}:event:step-started:${denial.stepId}`,
    payload: { stepId: denial.stepId, taskId: owner.taskId } }
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    calls.push({ sql, values })
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: "77" }], rowCount: 1 }
    if (sql.includes(SESSION_WORK_ADMISSION)) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
    if (sql.includes('SELECT turn."id"')) return { rows: [{ id: owner.turnId }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: owner.taskId, status: "running", leaseOwner: owner.ownerId, attemptCount: 1, interruptRequestedAt: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: [{ status: "streaming", inputThroughSequence: input.staleStepFence ? "7" : "8",
      consumedInputIds: input.differentConsumedInputs ? ["different-input"] : ["input-8"] }], rowCount: 1 }
    if (sql.includes('FROM "agent_inputs"')) return input.pending ? { rows: [{ id: "accepted-9" }], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_events"')) {
      if (sql.includes('WHERE "id"=$1 AND "sessionId"=$2')) {
        const row = [...events.values()].find(event => event.id === values?.[0] && event.sessionId === values?.[1]
          && event.turnId === values?.[2] && event.taskId === values?.[3])
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (values?.length === 3 && values[2] === startEvent.idempotencyKey) return { rows: [startEvent], rowCount: 1 }
      const row = [...events.values()].find(event => event.idempotencyKey === values?.[0] || event.id === values?.[1])
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_outbox"')) {
      const row = [...outboxes.values()].find(event => event.idempotencyKey === values?.[0] || event.id === values?.[1])
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: "20" }], rowCount: 1 }
    if (sql.includes('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, taskId, sequence, type, causationId, idempotencyKey, payload] = values ?? []
      events.set(String(idempotencyKey), { id, sessionId, turnId, taskId, itemId: null, sequence, type, actor: "orchestrator",
        correlationId: taskId, causationId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO "agent_outbox"')) {
      const [id, topic, aggregateId, idempotencyKey, payload] = values ?? []
      outboxes.set(String(idempotencyKey), { id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO "agent_items"')) return { rows: [{ id: denial.finalItemId }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) } as unknown as TurnEnginePool
  const appendEvents = vi.fn(async (_pool: TurnEnginePool, inputs: readonly TurnEngineEventInput[], _client: TurnEngineQueryClient) => inputs.map((event, index) => {
    const id = `event-${index + 1}`
    const row = { id, sessionId: event.owner.sessionId, turnId: event.owner.turnId, taskId: event.owner.taskId, itemId: event.itemId,
      sequence: String(9 + index), type: event.type, actor: "orchestrator", correlationId: event.correlationId,
      causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload }
    events.set(event.idempotencyKey, row)
    const key = `agent-event:${id}`
    outboxes.set(key, { id: `agent-outbox-${id}`, topic: "agent.events", aggregateId: event.owner.sessionId, idempotencyKey: key,
      payload: { eventId: id, sessionId: event.owner.sessionId, turnId: event.owner.turnId, taskId: event.owner.taskId, itemId: event.itemId,
        sequence: String(9 + index), type: event.type, actor: "orchestrator", correlationId: event.correlationId,
        causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload } })
    return { id }
  }))
  const readCheckpoint = vi.fn(input.readCheckpoint ?? (async () => checkpoint))
  return { pool, client, calls, events, outboxes, appendEvents, readCheckpoint }
}

function withCheckpoint(
  readCheckpoint: (client?: TurnEngineQueryClient) => Promise<TaskGraphDenialCheckpoint | null>,
  expected: TaskGraphDenialCheckpoint = checkpoint,
): AtomicTurnNoProgressInput {
  return { ...denial, taskGraphDenialCheckpoint: expected, readTaskGraphDenialCheckpoint: readCheckpoint }
}

function mixedScoutCheckpoint(): TaskGraphDenialCheckpoint {
  const criteria = [{ id: "candidates", check: { kind: "candidate_count_gte" as const, minimum: 1 } }]
  const scoutNode = (key: string, taskId: string): StoredTaskGraphNode => ({
    key, taskId, templateId: "scout", goal: "Search a scoped source", successCriteria: ["Verify a candidate"],
    dependsOn: [], depth: 1, verificationDisposition: "typed",
    verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria },
    registeredScoutEnvelope: {
      role: "scout", taskType: "job_discovery", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
      allowedActions: ["jobs.discover"],
    },
  })
  const completed = scoutNode("verified", "private-verified-task")
  const stopped = scoutNode("stopped", "private-stopped-task")
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", summary: "Private candidate summary",
    candidates: [{ jobId: "private-job-id", source: "fixture", url: null, evidenceIds: ["read:job:private-job-id"] }],
    evidence: [{ id: "read:job:private-job-id", kind: "job", ref: "private-job-id", source: "fixture" }],
  }
  const taskGraphVerificationReport = {
    verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
    criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }],
    evidenceDigest: "b".repeat(64), resultDigest: taskGraphResultDigest(structuredResult),
  }
  const tasks = new Map<string, GraphTaskRow>([
    [completed.taskId, { id: completed.taskId, status: "completed", role: "scout", taskType: "job_discovery", failureReason: null,
      result: { structuredResult, taskGraphVerificationReport } }],
    [stopped.taskId, { id: stopped.taskId, status: "failed", role: "scout", taskType: "job_discovery", attemptCount: 1,
      failureReason: SCOUT_SHARED_OUTPUT_BUDGET_DENIAL,
      result: {
        status: "failed", stepCount: 1, toolCallCount: 0, finalItemId: null,
        taskGraphVerificationReport: {
          verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "result_invalid",
          criteria: [{ criterionId: "candidates", status: "unverified", reasonCode: "result_invalid" }],
          evidenceDigest: null, resultDigest: null,
        },
      } }],
  ])
  const current = buildTaskGraphDenialCheckpoint({
    rootTaskId: owner.rootTaskId, snapshot: { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [completed, stopped] },
    item: { id: "graph-item", revision: checkpoint.graphRevision, content: {}, createdAt: now }, state: null, tasks,
  }, owner.rootTaskId)
  const decision = Object.defineProperty({ ok: false, blocker: "task_graph_verification_unverified" },
    TASK_GRAPH_DENIAL_CHECKPOINT, { value: current })
  const authoritative = taskGraphDenialCheckpointFromDecision(decision, owner.rootTaskId)
  if (!authoritative) throw new Error("Expected an authoritative mixed Scout checkpoint")
  return authoritative
}

describe("atomic no-progress terminalization", () => {
  it("publishes safe actionable discovery-overflow response and summary without private fact values", async () => {
    const privateValue = "PRIVATE_DISCOVERY_FACT_SENTINEL"
    const recovery = "Confirmed Persona facts exceed the discovery memory limit. Narrow the facts shared for discovery in Persona settings, then start a new Turn."
    const events: Array<{ type: string; payload: unknown }> = []
    let finalItemContent: unknown
    let persistedResponse: string | undefined
    const writer = {
      startItem: vi.fn(async (input: { id: string; type: string; phase: string }) => ({ ...input, revision: 0 })),
      completeItem: vi.fn(async (_item: unknown, content: unknown) => { finalItemContent = content }),
      append: vi.fn(async (type: string, _correlationId: string, _itemId: string | null, payload: unknown) => { events.push({ type, payload }) }),
    }
    const recordFinalResponse = vi.fn(async (input: { response: string }) => { persistedResponse = input.response })
    const result = await terminalizeTurnExecutionError({
      error: new TurnEngineError("discovery_memory_overflow", privateValue),
      options: { identity: owner, goal: "Discover matching jobs", store: { recordFinalResponse } } as unknown as TurnExecutionOptions,
      writer: writer as never, signal: new AbortController().signal,
      lastStep: { id: "step-overflow", ordinal: 0 }, stepOpen: false, stepCount: 1, toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, now: () => now,
      inputThroughSequence: 0n, consumedInputIds: [],
    })

    expect(result).toMatchObject({ status: "failed", errorCode: "discovery_memory_overflow", finalItemId: expect.any(String) })
    expect(persistedResponse).toBeDefined()
    const final = JSON.parse(persistedResponse!) as Record<string, unknown>
    expect(final.response).toBe(recovery)
    expect(final.summary).toBe(recovery)
    expect(final.blocker).toBe(recovery)
    expect(final.next).toEqual(["Narrow the confirmed facts shared for discovery in Persona settings, then start a new Turn"])
    expect(finalItemContent).toMatchObject({ text: recovery, final: { response: recovery, summary: recovery } })
    const failed = events.find(event => event.type === "turn.failed")
    expect(failed?.payload).toMatchObject({ errorCode: "discovery_memory_overflow", final: { response: recovery, summary: recovery } })
    expect(JSON.stringify({ result, final, finalItemContent, events })).not.toContain(privateValue)
  })

  it.each([{ pending: true }, { staleStepFence: true }, { differentConsumedInputs: true }])("returns input_changed without terminal writes when the input or Step fence changed", async race => {
    const fake = fixture(race)
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents)).resolves.toEqual({ status: "input_changed" })
    expect(fake.appendEvents).not.toHaveBeenCalled()
    expect(cleanupMock).not.toHaveBeenCalled()
    expect(fake.calls.some(({ sql }) => /^(INSERT|UPDATE) "(?:agent_items|agent_steps|agent_turns|sub_agent_tasks|agent_events|agent_outbox|agent_inputs)"/.test(sql))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("leaves generic no-progress errors on the existing terminal path", async () => {
    const recordFinalResponse = vi.fn()
    const result = await terminalizeNoProgressFailure({
      error: new NoProgressError({ signature: "ordinary_repeat", stateFingerprint: "ordinary_state" }),
      options: { store: { recordFinalResponse } } as never, writer: {} as never, step: { id: "step-3" } as never,
      stepOpen: true, stepCount: 3, toolCallCount: 2, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
      now: () => now, inputThroughSequence: 8n, consumedInputIds: ["input-8"],
    })
    expect(result).toBeNull()
    expect(recordFinalResponse).not.toHaveBeenCalled()

    const fake = fixture()
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, { ...denial, signature: "ordinary_repeat" }, fake.appendEvents))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })
  it("accepts the matching Step input checkpoint, then fails the owned Turn and root atomically", async () => {
    const fake = fixture()
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents)
    if (terminal.status !== "no_progress") throw new Error("Expected a no-progress receipt")

    expect(terminal).toMatchObject({ status: "no_progress", finalItemId: denial.finalItemId, events: [
      { type: "step.completed", causationId: "step-start-event" }, { type: "turn.no_progress" },
      { type: "item.started" }, { type: "item.completed" }, { type: "turn.failed" },
    ] })
    expect(terminal.events.map(event => event.causationId)).toEqual([
      "step-start-event", "event-1", "event-2", "event-3", "event-4",
    ])
    expect(fake.calls.find(({ sql }) => sql.includes("SELECT turn.\"id\""))?.sql).toContain("FOR UPDATE")
    expect(fake.calls.some(({ sql }) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\"='failed'"))).toBe(true)
    expect(fake.calls.some(({ sql }) => sql.includes('UPDATE "sub_agent_tasks"') && sql.includes("SET \"status\"='failed'"))).toBe(true)
    expect(fake.calls.some(({ sql }) => sql.includes('UPDATE "agent_inputs"') && sql.includes("'follow_up'"))).toBe(true)
    const cleanupIndex = cleanupMock.mock.invocationCallOrder[0]
    const turnUpdateIndex = fake.client.query.mock.invocationCallOrder[fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "agent_turns"'))]!
    expect(cleanupIndex).toBeGreaterThan(turnUpdateIndex)
    expect(cleanupMock).toHaveBeenCalledWith(fake.client, expect.objectContaining({ id: owner.taskId, rootTaskId: owner.taskId }), { kind: "terminal-failed-turn-recovery" }, now)
    expect(fake.readCheckpoint).toHaveBeenCalledWith(fake.client)
    const checkpointRead = fake.calls.find(({ sql }) => sql.includes('SELECT "status", "inputThroughSequence", "consumedInputIds"'))
    expect(checkpointRead?.values).toEqual([denial.stepId, owner.sessionId, owner.turnId, owner.taskId])
    const chronologyLock = fake.calls.findIndex(({ sql }) => sql.includes("pg_advisory_xact_lock"))
    const chronologyXid = fake.calls.findIndex(({ sql }) => sql.includes("pg_current_xact_id"))
    const sessionLock = fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const witness = [...fake.events.values()].find(event => event.type === "agent.plan.root_task_history_chronology_witness")
    expect(chronologyLock).toBeLessThan(chronologyXid)
    expect(chronologyXid).toBeLessThan(sessionLock)
    expect(witness?.payload).toMatchObject({ boundary: "root_terminal", boundaryEventId: "event-5", xid8: "77" })
    expect(fake.outboxes.size).toBe(6)
    const graphReadOrder = fake.readCheckpoint.mock.invocationCallOrder[0]!
    const rootLockOrder = fake.client.query.mock.invocationCallOrder[fake.calls.findIndex(({ sql }) => sql.includes('SELECT "id","status","leaseOwner"'))]!
    const firstWriteOrder = fake.client.query.mock.invocationCallOrder[fake.calls.findIndex(({ sql }) => sql.includes('INSERT INTO "agent_items"'))]!
    expect(graphReadOrder).toBeGreaterThan(rootLockOrder)
    expect(graphReadOrder).toBeLessThan(firstWriteOrder)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("persists one partial-progress final from the in-transaction reread and publishes the same content", async () => {
    const current = mixedScoutCheckpoint()
    const previous = parseTaskGraphDenialCheckpoint(JSON.stringify(current), owner.rootTaskId)
    if (!previous) throw new Error("Expected the wire checkpoint")
    const fake = fixture({ readCheckpoint: async client => client ? current : previous })
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint, previous), fake.appendEvents)
    if (terminal.status !== "no_progress") throw new Error("Expected a no-progress receipt")

    expect(fake.readCheckpoint).toHaveBeenCalledExactlyOnceWith(fake.client)
    const itemInsert = fake.calls.find(({ sql }) => sql.includes('INSERT INTO "agent_items"'))
    const savedContent = JSON.parse(String(itemInsert?.values?.[5]))
    const turnUpdate = fake.calls.find(({ sql }) => sql.includes('UPDATE "agent_turns"'))
    const savedFinal = JSON.parse(String(turnUpdate?.values?.[7]))
    const text = "The search did not finish. 1 Scout task passed verification. 1 Scout task stopped because the shared output budget available at the time was insufficient. That search scope remains unverified."
    expect(savedContent).toEqual({ text, final: savedFinal })
    expect(savedFinal).toMatchObject({
      completed: false, terminalReason: "no_progress", response: text, usage: denial.usage, next: [], evidenceRefs: [],
    })
    expect(turnUpdate?.sql).toContain('"status"=\'failed\'')
    expect(JSON.stringify(savedContent)).not.toMatch(/private-|Private candidate|safe stop|output_budget_exhausted/)
    expect([...fake.events.values()].find(event => event.type === "item.completed")?.payload).toMatchObject({ content: savedContent })
    expect([...fake.events.values()].find(event => event.type === "turn.failed")?.payload).toMatchObject({ final: savedFinal })
    expect(terminal.events.find(event => event.type === "item.completed")?.payload).toMatchObject({ content: savedContent })
    expect(terminal.events.find(event => event.type === "turn.failed")?.payload).toMatchObject({ final: savedFinal })
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("keeps the generic final when only the preflight checkpoint carries progress", async () => {
    const previous = mixedScoutCheckpoint()
    const current = parseTaskGraphDenialCheckpoint(JSON.stringify(previous), owner.rootTaskId)
    const fake = fixture({ readCheckpoint: async () => current })
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint, previous), fake.appendEvents)
    expect(terminal.status).toBe("no_progress")
    expect(fake.calls.find(({ sql }) => sql.includes('UPDATE "agent_turns"'))?.values?.[7]).toBe(response)
    expect([...fake.events.values()].find(event => event.type === "item.completed")?.payload).toMatchObject({ content: denial.finalContent })
  })

  it("refreshes before writing partial progress when a steer was accepted after preflight", async () => {
    const previous = mixedScoutCheckpoint()
    const fake = fixture({ pending: true, readCheckpoint: async () => previous })
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint, previous), fake.appendEvents)
    expect(terminal).toEqual({ status: "input_changed" })
    expect(fake.readCheckpoint).not.toHaveBeenCalled()
    expect(fake.appendEvents).not.toHaveBeenCalled()
    expect(cleanupMock).not.toHaveBeenCalled()
    expect(fake.calls.some(({ sql }) => /^(INSERT|UPDATE) "(?:agent_items|agent_steps|agent_turns|sub_agent_tasks|agent_events|agent_outbox|agent_inputs)"/.test(sql))).toBe(false)
  })

  it("refreshes instead of failing when the TaskGraph checkpoint changes before the transaction read", async () => {
    const changed: TaskGraphDenialCheckpoint = { ...checkpoint, graphRevision: 4, verificationDigest: "b".repeat(64) }
    const fake = fixture({ readCheckpoint: async client => client ? changed : checkpoint })
    const recordFinalResponse = vi.fn(async (input: { response: string; now: Date; noProgress?: AtomicTurnNoProgressInput }) => {
      if (!input.noProgress) throw new Error("expected no-progress receipt")
      return commitTurnNoProgress(fake.pool, owner, input.response, input.now, input.noProgress, fake.appendEvents)
    })
    const context = { taskGraphRevision: checkpoint.graphRevision, inputThroughSequence: denial.inputThroughSequence, consumedInputIds: denial.consumedInputIds }
    const matched = await matchedTaskGraphDenialCheckpoint(async (_context, _taskId, read) => { await read?.(); return true }, context, owner.rootTaskId, fake.readCheckpoint)
    expect(matched).toEqual(checkpoint)
    if (!matched) throw new Error("Expected a matched checkpoint")
    const options = withTaskGraphDenialCheckpoint({ identity: owner, goal: "complete the TaskGraph", store: { recordFinalResponse } } as unknown as TurnExecutionOptions, matched, fake.readCheckpoint)

    await expect(stopForRepeatedTaskGraphDenial({
      options, writer: {} as never, step: { id: denial.stepId } as never, context: context as never,
      stepCount: 3, toolCallCount: 2, usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.01 }, now: () => now,
    })).rejects.toMatchObject({ name: "TurnStateRefreshRetryError" })

    expect(fake.readCheckpoint.mock.calls.map(([client]) => client)).toEqual([undefined, fake.client])
    expect(fake.appendEvents).not.toHaveBeenCalled()
    expect(cleanupMock).not.toHaveBeenCalled()
    expect(fake.calls.some(({ sql }) => /^(INSERT|UPDATE) "(?:agent_items|agent_steps|agent_turns|sub_agent_tasks|agent_events|agent_outbox|agent_inputs)"/.test(sql))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("carries only an authenticated usage-bridge denial onto a failed Turn result", async () => {
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "secret",
      fetch: async () => new Response(JSON.stringify({ code: "output_budget_exhausted" }), { status: 429 }) })
    let denial: unknown
    try {
      await authorize({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, stepId: "step-budget",
        leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, featureKey: "agent", provider: "minimax", model: "MiniMax-M3" })
    } catch (error: unknown) { denial = error }
    expect(isTrustedWorkerBudgetDenial(denial)).toBe(true)
    const run = (error: unknown, signal = new AbortController().signal) => terminalizeTurnExecutionError({
      error, options: { identity: owner, goal: "Discover jobs", store: {} } as unknown as TurnExecutionOptions,
      writer: { append: vi.fn(async () => undefined) } as never, signal, lastStep: null, stepOpen: false, stepCount: 0, toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, now: () => now, inputThroughSequence: 0n, consumedInputIds: [],
    })

    const result = await run(denial)

    expect(result).toMatchObject({ status: "failed", errorCode: "output_budget_exhausted" })
    expect(isTrustedWorkerBudgetDenial(result)).toBe(true)
    const providerResult = await run(Object.assign(new Error("provider failure"), { code: "output_budget_exhausted" }))
    expect(providerResult).toMatchObject({ status: "failed", errorCode: "output_budget_exhausted" })
    expect(isTrustedWorkerBudgetDenial(providerResult)).toBe(false)
    const interrupted = new AbortController()
    interrupted.abort(new InterruptRequestedError({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId }))
    const interruptedResult = await run(denial, interrupted.signal)
    expect(interruptedResult).toMatchObject({ status: "interrupted", errorCode: "output_budget_exhausted" })
    expect(isTrustedWorkerBudgetDenial(interruptedResult)).toBe(false)
  })
})
