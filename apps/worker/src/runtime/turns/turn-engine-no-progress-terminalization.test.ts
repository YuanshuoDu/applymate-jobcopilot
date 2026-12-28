import { beforeEach, describe, expect, it, vi } from "vitest"
import { createWorkerUsageAuthorizer, isTrustedWorkerBudgetDenial, UsageBridgeError } from "../../queue/ai-usage-bridge.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness,
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE } from "../context/root-task-history-chronology-witness.js"
import { InterruptRequestedError } from "../interrupt/registry.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { SCOUT_SHARED_OUTPUT_BUDGET_DENIAL } from "../subagents/scout-shared-output-budget-denial.js"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import type { GraphTaskRow } from "../subagents/task-graph-pg-state.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "../subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, type StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import type { AtomicTurnNoProgressInput, TurnEngineEvent, TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool, TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { READ_TASK_GRAPH_DENIAL_CHECKPOINT, TASK_GRAPH_DENIAL_CHECKPOINT, type TurnExecutionOptions, type TurnExecutionStore } from "./turn-execution-types.js"
import { buildTaskGraphDenialCheckpoint, parseTaskGraphDenialCheckpoint, taskGraphDenialCheckpointFromDecision,
  taskGraphScoutPartialProgress, TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, type TaskGraphDenialCheckpoint } from "./task-graph-terminal-assessment.js"
import { NoProgressError } from "../progress.js"
import { commitTurnNoProgress, matchedTaskGraphDenialCheckpoint, terminalizeNoProgressFailure, terminalizeTurnExecutionError, withTaskGraphDenialCheckpoint } from "./turn-engine-no-progress-terminalization.js"
import { TurnEngineError } from "./turn-engine-types.js"
import { stopForRepeatedTaskGraphDenial } from "./turn-execution-final-candidate.js"
import { runTurnExecutionLoop } from "./turn-execution-loop.js"
import { createUsageAwareModelAdapter } from "./usage-aware-model.js"
import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"

const { cleanupMock, eligibleCandidateMock, prepareTerminalMock } = vi.hoisted(() => ({
  cleanupMock: vi.fn(async () => undefined),
  eligibleCandidateMock: vi.fn(async (): Promise<{ status: string; reason?: string }> => ({ status: "inserted" })),
  prepareTerminalMock: vi.fn(),
}))
vi.mock("../subagents/task-graph-pg-root-failure-cleanup.js", () => ({ cleanupFailedRootTaskGraph: cleanupMock }))
vi.mock("../context/root-task-history-eligible-window-insert.js", () => ({ insertRootTaskHistoryEligibleCandidate: eligibleCandidateMock }))
vi.mock("./turn-engine-terminal-history.js", () => ({ prepareSuccessfulRootTerminalMaintenance: prepareTerminalMock }))
beforeEach(() => {
  cleanupMock.mockReset().mockResolvedValue(undefined)
  eligibleCandidateMock.mockReset().mockResolvedValue({ status: "inserted" })
  prepareTerminalMock.mockReset().mockResolvedValue(undefined)
})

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
const locatorOptIn = { persistTerminalLocator: true } as const
const eligibleCandidateOptIn = { persistTerminalLocator: true, persistEligibleCandidate: true } as const
const maintenanceOptIn = { persistTerminalLocator: true, maintainEligibleDirectory: true } as const
const graphId = taskGraphItemId(owner.rootTaskId)

function fixture(input: { pending?: boolean; followUps?: boolean; legacyFollowUps?: boolean; failCancellationAppend?: boolean
  staleStepFence?: boolean; differentConsumedInputs?: boolean
  linkedGraph?: boolean; locatorColumns?: boolean; failLocatorWrite?: boolean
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
    if (sql.startsWith('SELECT graph."id"')) {
      const [turnId, sessionId, userId, rootTaskId, status, itemId] = values ?? []
      const linked = input.linkedGraph && turnId === owner.turnId && sessionId === owner.sessionId && userId === owner.userId
        && rootTaskId === owner.rootTaskId && status === "failed" && itemId === graphId
      return { rows: linked ? [{ id: graphId }] : [] }
    }
    if (sql.startsWith('SELECT turn."terminalEventId"')) {
      if (!input.locatorColumns) throw new Error("Unmigrated fixture reached the locator columns")
      return { rows: [{ terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }] }
    }
    if (sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"')) return { rows: [], rowCount: input.failLocatorWrite ? 0 : 1 }
    if (sql.includes(SESSION_WORK_ADMISSION)) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
    if (sql.includes('SELECT turn."id"')) return { rows: [{ id: owner.turnId }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: owner.taskId, status: "running", leaseOwner: owner.ownerId, attemptCount: 1, interruptRequestedAt: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: [{ status: "streaming", inputThroughSequence: input.staleStepFence ? "7" : "8",
      consumedInputIds: input.differentConsumedInputs ? ["different-input"] : ["input-8"] }], rowCount: 1 }
    if (sql.startsWith('UPDATE "agent_inputs"')) return input.followUps || input.legacyFollowUps
      ? { rows: [{ id: "followup-input-1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
    // Legacy dual-write has a wrapper acceptance payload and a different item shape, so the exact V2 proof join returns no row.
    if (sql.includes('FROM "agent_inputs" AS input')) return input.followUps
      ? { rows: [{ inputId: "followup-input-1", acceptedEventId: "accepted-followup-1", acceptedItemId: "message-followup-1" }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_inputs" WHERE')) return input.pending ? { rows: [{ id: "accepted-9" }], rowCount: 1 } : { rows: [], rowCount: 0 }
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
  let savedEventCount = 0
  const appendEvents = vi.fn(async (_pool: TurnEnginePool, inputs: readonly TurnEngineEventInput[], _client: TurnEngineQueryClient) => {
    if (input.failCancellationAppend && inputs.some(event => event.type === "input.cancelled")) {
      throw new Error("cancellation receipt unavailable")
    }
    return inputs.map(event => {
    savedEventCount += 1
    const id = `event-${savedEventCount}`
    const sequence = String(8 + savedEventCount)
    const row = { id, sessionId: event.owner.sessionId, turnId: event.owner.turnId, taskId: event.owner.taskId, itemId: event.itemId,
      sequence, type: event.type, actor: "orchestrator", correlationId: event.correlationId,
      causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload }
    events.set(event.idempotencyKey, row)
    const key = `agent-event:${id}`
    outboxes.set(key, { id: `agent-outbox-${id}`, topic: "agent.events", aggregateId: event.owner.sessionId, idempotencyKey: key,
      payload: { eventId: id, sessionId: event.owner.sessionId, turnId: event.owner.turnId, taskId: event.owner.taskId, itemId: event.itemId,
        sequence, type: event.type, actor: "orchestrator", correlationId: event.correlationId,
        causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload } })
    return { id }
    })
  })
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

  it.each([
    ["configured_zero_limit", "root_output_budget_configured_zero_limit", "configured output limit is zero"],
    ["settled_exhausted", "root_output_budget_settled_exhausted", "settled usage leaves no output allowance"],
    ["active_reservation_hold", "root_output_budget_active_reservation_hold", "holds the remaining allowance"],
  ] as const)("persists a negotiated Root budget outcome as fixed code %s", async (disposition, code, messageFragment) => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      code: "output_budget_exhausted", outputBudgetClassificationVersion: 1, outputBudgetDisposition: disposition,
    }), { status: 429, headers: { "content-type": "application/json" } }))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/api/internal/agent-runtime/usage", secret: "secret", fetch: fetcher, outputBudgetClassificationVersion: 1 })
    let error: unknown
    try {
      await authorize({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, stepId: "step-budget",
        leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, featureKey: "agent", provider: "minimax", model: "MiniMax-M3" })
    } catch (caught: unknown) { error = caught }

    const events: Array<{ type: string; payload: unknown }> = []
    let persistedResponse = ""
    const writer = {
      startItem: vi.fn(async (item: { id: string; type: string; phase: string }) => ({ ...item, revision: 0 })),
      completeItem: vi.fn(async () => undefined),
      append: vi.fn(async (type: string, _correlationId: string, _itemId: string | null, payload: unknown) => { events.push({ type, payload }) }),
    }
    const result = await terminalizeTurnExecutionError({
      error, options: { identity: owner, goal: "Find jobs", store: { recordFinalResponse: vi.fn(async (input: { response: string }) => { persistedResponse = input.response }) } } as unknown as TurnExecutionOptions,
      writer: writer as never, signal: new AbortController().signal, lastStep: { id: "step-budget", ordinal: 0 }, stepOpen: false,
      stepCount: 1, toolCallCount: 0, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, now: () => now,
      inputThroughSequence: 0n, consumedInputIds: [],
    })

    expect(result).toMatchObject({ status: "failed", errorCode: code })
    const final = JSON.parse(persistedResponse) as Record<string, unknown>
    expect(final.response).toContain(messageFragment)
    expect(final.next).toEqual([expect.stringContaining("before starting")])
    expect(JSON.stringify(events)).toContain(code)
    expect(JSON.stringify({ final, events })).not.toContain("outputBudgetDisposition")
    expect(JSON.stringify({ final, events })).not.toContain("private server detail")
  })

  it("keeps an owned Root's configured zero-output denial on the legacy budget path before model or usage authorization", async () => {
    const rootOwner = { ...owner, leaseExpiresAt: new Date(now.getTime() + 60_000) }
    const events: Array<{ type: string; payload: unknown }> = []
    const provider = vi.fn(async function* (_request: HarnessModelRequest): AsyncGenerator<ModelStreamEvent> {
      yield { type: "completed", finishReason: "stop" }
    })
    const authorize = vi.fn(async () => { throw new Error("usage authorization must not run") })
    const model: ModelAdapter = createUsageAwareModelAdapter({
      id: "fixture-model",
      profile: { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
        continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: false,
        supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
        maxContextTokens: null, maxOutputTokens: null, costClass: "low" },
      stream: provider,
    }, { owner: rootOwner, authorize })
    const store: TurnExecutionStore = {
      startStep: vi.fn(async ({ stepId, ordinal }) => ({ id: stepId, ordinal })),
      updateStep: vi.fn(async () => undefined),
      createItem: vi.fn(async ({ itemId }) => ({ id: itemId, revision: 0 })),
      updateItem: vi.fn(async ({ itemId, expectedRevision }) => ({ id: itemId, revision: expectedRevision + 1 })),
      appendEvent: vi.fn(async ({ id, type, payload }) => { events.push({ type, payload }); return { id } }),
      recordFinalResponse: vi.fn(async () => undefined),
    }
    const result = await runTurnExecutionLoop({
      identity: rootOwner, scope: { userId: rootOwner.userId }, goal: "Find jobs",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      contextBuilder: { build: async ({ identity, stepId }) => ({ schemaVersion: "agent-harness.v2", sessionId: identity.sessionId,
        turnId: identity.turnId, stepId, inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}" }) },
      store, model, tools: [], executeTool: vi.fn(async () => { throw new Error("no tool should run") }),
      budget: { maxOutputTokens: 0 }, idFactory: prefix => prefix, now: () => now,
    })

    expect(result).toMatchObject({ status: "failed", errorCode: "budget_exhausted" })
    expect(provider).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    expect(events.map(event => event.type)).not.toContain("model.started")
    expect(events.map(event => event.type)).not.toContain("model.usage")
    expect(events.map(event => event.type)).not.toContain("turn.completed")
    expect(events.find(event => event.type === "turn.budget_exhausted")?.payload).toMatchObject({ limit: 0, used: 0 })
    expect(events.find(event => event.type === "turn.failed")?.payload).toMatchObject({ errorCode: "budget_exhausted" })
  })

  it("keeps untrusted, legacy, and child budget errors on the existing failure code", async () => {
    const run = async (identity: unknown, error: unknown) => {
      const writer = {
        startItem: vi.fn(async (item: { id: string; type: string; phase: string }) => ({ ...item, revision: 0 })),
        completeItem: vi.fn(async () => undefined), append: vi.fn(async () => undefined),
      }
      return terminalizeTurnExecutionError({
        error, options: { identity, goal: "Find jobs", store: {} } as unknown as TurnExecutionOptions,
        writer: writer as never, signal: new AbortController().signal, lastStep: { id: "step-budget", ordinal: 0 }, stepOpen: false,
        stepCount: 1, toolCallCount: 0, usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, now: () => now,
        inputThroughSequence: 0n, consumedInputIds: [],
      })
    }
    const trustedResponse = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      code: "output_budget_exhausted", outputBudgetClassificationVersion: 1, outputBudgetDisposition: "active_reservation_hold",
    }), { status: 429, headers: { "content-type": "application/json" } }))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/api/internal/agent-runtime/usage", secret: "secret", fetch: trustedResponse, outputBudgetClassificationVersion: 1 })
    let trustedError: unknown
    try {
      await authorize({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, stepId: "step-budget",
        leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, featureKey: "agent", provider: "minimax", model: "MiniMax-M3" })
    } catch (caught: unknown) { trustedError = caught }

    await expect(run(owner, new UsageBridgeError("output_budget_exhausted", "output_budget_exhausted", false, "settled_exhausted")))
      .resolves.toMatchObject({ status: "failed", errorCode: "output_budget_exhausted" })
    await expect(run({ ...owner, kind: "task", attemptCount: 1 }, trustedError))
      .resolves.toMatchObject({ status: "failed", errorCode: "output_budget_exhausted" })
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
    const fake = fixture({ linkedGraph: true })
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
    expect(fake.calls.some(({ sql }) => /SELECT graph\."id"|terminalWitnessXid8/.test(sql))).toBe(false)
    expect(eligibleCandidateMock).not.toHaveBeenCalled()
    expect(prepareTerminalMock).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("appends an exact cancellation receipt before closing the failed Turn", async () => {
    const fake = fixture({ followUps: true })
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents)
    if (terminal.status !== "no_progress") throw new Error("Expected a no-progress receipt")

    expect(terminal.events.at(-1)).toMatchObject({ type: "input.cancelled", itemId: null, correlationId: owner.turnId,
      causationId: "accepted-followup-1", payload: { delivery: "follow_up", reasonCode: "no_progress" } })
    const cancellationWrite = fake.appendEvents.mock.calls.find(call => call[1][0]?.type === "input.cancelled")
    expect(cancellationWrite?.[1]).toHaveLength(1)
    const cancellationIndex = fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_inputs"'))
    const turnFailureIndex = fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\"='failed'"))
    expect(cancellationIndex).toBeGreaterThan(-1)
    expect(cancellationIndex).toBeLessThan(turnFailureIndex)
    expect(fake.calls.some(({ sql }) => sql.includes('FROM "agent_inputs" AS input'))).toBe(true)
    expect(JSON.stringify(terminal.events.at(-1))).not.toContain("message-followup-1")
  })

  it("keeps no-progress terminalization when legacy dual-write follow-up provenance is not canonical", async () => {
    const fake = fixture({ legacyFollowUps: true })
    const terminal = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents)
    if (terminal.status !== "no_progress") throw new Error("Expected a no-progress receipt")

    expect(terminal.events.some(event => event.type === "input.cancelled")).toBe(false)
    expect(fake.calls.some(({ sql }) => sql.startsWith('UPDATE "agent_inputs"') && sql.includes("SET \"status\"='cancelled'"))).toBe(true)
    expect(fake.calls.find(({ sql }) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\"='failed'"))).toBeDefined()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rolls back terminalization when a proven cancellation receipt cannot be appended", async () => {
    const fake = fixture({ followUps: true, failCancellationAppend: true })
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents))
      .rejects.toThrow("cancellation receipt unavailable")

    expect(fake.appendEvents.mock.calls.some(call => call[1].some(event => event.type === "input.cancelled"))).toBe(true)
    expect(fake.calls.some(({ sql }) => sql.includes('UPDATE "agent_turns"') && sql.includes("SET \"status\"='failed'"))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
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
    const text = "The search did not finish. 1 Scout task passed verification. 1 Scout task stopped because the shared output budget available at the time was insufficient. That search scope remains unverified. To request a search of the unverified scope, send a new message describing what remains. Retry starts a new Turn with the original goal; it does not resume unfinished tasks."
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

  it("carries the mixed Scout producer proof through runtime failure and atomic final persistence", async () => {
    const fake = fixture()
    const producerProgress: Array<ReturnType<typeof taskGraphScoutPartialProgress>> = []
    const readCheckpoint = vi.fn(async (_client?: TurnEngineQueryClient) => {
      const current = mixedScoutCheckpoint()
      producerProgress.push(taskGraphScoutPartialProgress(current))
      return current
    })
    const completionGate: NonNullable<TurnExecutionOptions["completionGate"]> = vi.fn(async () => ({
      ok: false as const, blocker: "task_graph_verification_unverified", feedback: "Typed Scout evidence remains unresolved.",
    }))
    Object.defineProperty(completionGate, READ_TASK_GRAPH_DENIAL_CHECKPOINT, { value: readCheckpoint })
    let receipt: Awaited<ReturnType<typeof commitTurnNoProgress>> | undefined
    const recordFinalResponse = vi.fn(async (input: Parameters<NonNullable<TurnExecutionOptions["store"]["recordFinalResponse"]>>[0]) => {
      if (!input.noProgress) throw new Error("Expected the runtime no-progress receipt")
      receipt = await commitTurnNoProgress(fake.pool, owner, input.response, input.now, input.noProgress, fake.appendEvents)
      return receipt
    })
    const liveEvents: Array<{ type: string; payload?: unknown }> = []
    const result = await terminalizeNoProgressFailure({
      error: new NoProgressError({ signature: "task_graph_terminal_denial", stateFingerprint: "task_graph_terminal_denial" }),
      options: { identity: owner, goal: "Search for matching roles", completionGate, store: { recordFinalResponse },
        subscribe: (event: TurnEngineEvent) => { liveEvents.push({ type: event.type, payload: event.payload }) } } as unknown as TurnExecutionOptions,
      writer: {} as never, step: { id: denial.stepId } as never, stepOpen: true, stepCount: 3, toolCallCount: 2,
      usage: denial.usage, now: () => now, inputThroughSequence: denial.inputThroughSequence, consumedInputIds: denial.consumedInputIds,
    })

    expect(readCheckpoint).toHaveBeenCalledTimes(2)
    expect(readCheckpoint.mock.calls.map(([client]) => client)).toEqual([undefined, fake.client])
    expect(producerProgress).toEqual([
      { verifiedScoutCount: 1, budgetStoppedScoutCount: 1 }, { verifiedScoutCount: 1, budgetStoppedScoutCount: 1 },
    ])
    expect(recordFinalResponse).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ status: "failed", errorCode: "no_progress", stepCount: 3 })
    if (!receipt || receipt.status !== "no_progress") throw new Error("Expected the transaction no-progress receipt")
    expect(receipt).toMatchObject({ status: "no_progress", finalItemId: result?.finalItemId })

    const itemInsert = fake.calls.find(({ sql }) => sql.includes('INSERT INTO "agent_items"'))
    const savedContent = JSON.parse(String(itemInsert?.values?.[5]))
    const turnUpdate = fake.calls.find(({ sql }) => sql.includes('UPDATE "agent_turns"'))
    const savedFinal = JSON.parse(String(turnUpdate?.values?.[7]))
    const text = "The search did not finish. 1 Scout task passed verification. 1 Scout task stopped because the shared output budget available at the time was insufficient. That search scope remains unverified. To request a search of the unverified scope, send a new message describing what remains. Retry starts a new Turn with the original goal; it does not resume unfinished tasks."
    expect(savedContent).toEqual({ text, final: savedFinal })
    expect(savedFinal).toMatchObject({ completed: false, terminalReason: "no_progress", response: text, usage: denial.usage })
    expect(turnUpdate?.sql).toContain('"status"=\'failed\'')
    expect(liveEvents.find(event => event.type === "item.completed")?.payload).toMatchObject({ content: savedContent })
    expect(liveEvents.find(event => event.type === "turn.failed")?.payload).toMatchObject({ errorCode: "no_progress", final: savedFinal })
    expect(receipt.events.find(event => event.type === "item.completed")?.payload).toMatchObject({ content: savedContent })
    expect(receipt.events.find(event => event.type === "turn.failed")?.payload).toMatchObject({ final: savedFinal })
    expect(JSON.stringify({ result, savedContent, savedFinal, liveEvents, receipt }))
      .not.toMatch(/private-|Private candidate|private-job-id|output_budget_exhausted|safe stop/)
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

  it("seals the opted-in new no-progress witness after both terminal CAS writes and graph cleanup", async () => {
    const fake = fixture({ linkedGraph: true, locatorColumns: true })
    const result = await commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, locatorOptIn)
    expect(result).toMatchObject({ status: "no_progress", events: [{ type: "step.completed" }, { type: "turn.no_progress" },
      { type: "item.started" }, { type: "item.completed" }, { id: "event-5", type: "turn.failed" }] })
    const graph = fake.calls.findIndex(({ sql }) => sql.startsWith('SELECT graph."id"'))
    const turn = fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "agent_turns" SET "status"=\'failed\''))
    const root = fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "sub_agent_tasks" SET "status"=\'failed\''))
    const witnessInsert = fake.calls.findIndex(({ sql }) => sql.startsWith('INSERT INTO "agent_events"'))
    const locatorWrite = fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))
    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    expect(turn).toBeGreaterThanOrEqual(0)
    expect(root).toBeGreaterThan(turn)
    expect(fake.client.query.mock.invocationCallOrder[root]).toBeLessThan(cleanupMock.mock.invocationCallOrder[0]!)
    expect(fake.client.query.mock.invocationCallOrder[graph]).toBeGreaterThan(cleanupMock.mock.invocationCallOrder[0]!)
    expect(fake.calls[graph]?.values).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, "failed", graphId])
    expect(witnessInsert).toBeGreaterThan(graph)
    expect(locatorWrite).toBeGreaterThan(witnessInsert)
    expect(fake.calls[locatorWrite]?.values).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, "failed",
      "event-5", witness?.id, "77"])
    expect(fake.outboxes.get(`agent-event:${witness?.id}`)?.payload).toMatchObject({
      eventId: witness?.id, payload: { boundary: "root_terminal", boundaryEventId: "event-5", xid8: "77" },
    })
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("keeps normal no-progress terminalization and its witness when the graph is missing", async () => {
    const fake = fixture()
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, locatorOptIn))
      .resolves.toMatchObject({ status: "no_progress" })
    expect(fake.calls.some(({ sql }) => sql.startsWith('SELECT graph."id"'))).toBe(true)
    expect(fake.calls.some(({ sql }) => sql.includes("terminalWitnessXid8"))).toBe(false)
    expect([...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)?.payload)
      .toMatchObject({ boundary: "root_terminal", boundaryEventId: "event-5", xid8: "77" })
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("uses the original duplicate-witness conflict for an already-witnessed no-progress terminal", async () => {
    const maintain = vi.fn(async () => ({ status: "ineligible" as const }))
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture({ linkedGraph: true })
    const append = fake.appendEvents.getMockImplementation()!
    fake.appendEvents.mockImplementationOnce(async (pool, inputs, client) => {
      const saved = await append(pool, inputs, client)
      const lock = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
      await appendRootTaskHistoryChronologyWitness(client, { userId: owner.userId, sessionId: owner.sessionId,
        turnId: owner.turnId, rootTaskId: owner.rootTaskId, boundary: "root_terminal", boundaryEventId: saved.at(-1)!.id }, lock)
      return saved
    })
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, maintenanceOptIn))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.filter(({ sql }) => sql.startsWith('INSERT INTO "agent_events"'))).toHaveLength(1)
    expect(maintain).not.toHaveBeenCalled()
    expect(fake.calls.some(({ sql }) => sql.includes("terminalWitnessXid8"))).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("rolls back the surrounding no-progress transaction on a forced locator persistence failure", async () => {
    const fake = fixture({ linkedGraph: true, locatorColumns: true, failLocatorWrite: true })
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, locatorOptIn))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.appendEvents).toHaveBeenCalledWith(fake.pool, expect.any(Array), fake.client)
    expect(cleanupMock).toHaveBeenCalledWith(fake.client, expect.objectContaining({ id: owner.rootTaskId }), { kind: "terminal-failed-turn-recovery" }, now)
    expect(fake.calls.filter(({ sql }) => sql.startsWith('INSERT INTO "agent_events"') || sql.startsWith('INSERT INTO "agent_outbox"')))
      .toHaveLength(2)
    expect(fake.calls.some(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))).toBe(true)
    expect(fake.calls.filter(({ sql }) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)).map(({ sql }) => sql))
      .toEqual(["BEGIN", "ROLLBACK"])
    expect(fake.client.release).toHaveBeenCalledTimes(1)
  })

  it("calls the eligible writer after the terminal witness and locator on the same client", async () => {
    const fake = fixture({ linkedGraph: true, locatorColumns: true })
    eligibleCandidateMock.mockResolvedValueOnce({ status: "exact" })

    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, eligibleCandidateOptIn))
      .resolves.toMatchObject({ status: "no_progress" })

    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    const witnessOutboxKey = `agent-event:${String(witness?.id)}`
    const locatorWrite = fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))
    const witnessOutbox = fake.calls.findIndex(({ sql, values }) => sql.startsWith('INSERT INTO "agent_outbox"') && values?.[3] === witnessOutboxKey)
    const writerOrder = eligibleCandidateMock.mock.invocationCallOrder[0]!
    expect(eligibleCandidateMock).toHaveBeenCalledWith(fake.client, owner, expect.objectContaining({ userId: owner.userId, xid8: "77" }))
    expect(writerOrder).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[locatorWrite]!)
    expect(writerOrder).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[witnessOutbox]!)
  })

  it("prepares before owner row locks and maintains a new locatorless witness on the same client", async () => {
    const maintain = vi.fn(async () => ({ status: "invalidated" as const, reason: "coverage_unavailable" as const, generation: "2" }))
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture({ locatorColumns: true })
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, maintenanceOptIn))
      .resolves.toMatchObject({ status: "no_progress" })
    const session = fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const sessionOrder = fake.client.query.mock.invocationCallOrder[session]!
    const chronologyXid = fake.calls.findIndex(({ sql }) => sql.includes("pg_current_xact_id"))
    expect(prepareTerminalMock).toHaveBeenCalledWith(fake.client, { userId: owner.userId, sessionId: owner.sessionId,
      turnId: owner.turnId, rootTaskId: owner.rootTaskId }, expect.objectContaining({ userId: owner.userId, xid8: "77" }), maintenanceOptIn)
    expect(fake.client.query.mock.invocationCallOrder[chronologyXid]).toBeLessThan(prepareTerminalMock.mock.invocationCallOrder[0]!)
    expect(prepareTerminalMock.mock.invocationCallOrder[0]).toBeLessThan(sessionOrder)
    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    const witnessOutbox = fake.calls.findIndex(({ sql, values }) => sql.startsWith('INSERT INTO "agent_outbox"')
      && values?.[3] === `agent-event:${String(witness?.id)}`)
    expect(witness).toBeDefined()
    expect(fake.calls.some(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))).toBe(false)
    expect(maintain).toHaveBeenCalledOnce()
    expect(maintain.mock.invocationCallOrder[0]).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[witnessOutbox]!)
    expect(eligibleCandidateMock).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("keeps dormant admission and valid ineligible classification on the terminal path", async () => {
    const dormant = fixture()
    prepareTerminalMock.mockResolvedValueOnce({ status: "dormant" })
    await expect(commitTurnNoProgress(dormant.pool, owner, response, now, withCheckpoint(dormant.readCheckpoint), dormant.appendEvents, maintenanceOptIn))
      .resolves.toMatchObject({ status: "no_progress" })
    expect(dormant.calls.at(-1)?.sql).toBe("COMMIT")

    const maintain = vi.fn(async () => ({ status: "ineligible" as const }))
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const ineligible = fixture()
    await expect(commitTurnNoProgress(ineligible.pool, owner, response, now, withCheckpoint(ineligible.readCheckpoint), ineligible.appendEvents, maintenanceOptIn))
      .resolves.toMatchObject({ status: "no_progress" })
    expect(maintain).toHaveBeenCalledOnce()
    expect(ineligible.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rolls back a newly witnessed no-progress terminal when maintenance fails", async () => {
    const maintain = vi.fn(async () => { throw new Error("terminal maintenance unavailable") })
    prepareTerminalMock.mockResolvedValueOnce({ status: "prepared", maintain })
    const fake = fixture({ locatorColumns: true })
    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, maintenanceOptIn))
      .rejects.toThrow("terminal maintenance unavailable")
    expect(maintain).toHaveBeenCalledOnce()
    expect(fake.calls.some(({ sql }) => sql.startsWith('INSERT INTO "agent_events"'))).toBe(true)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each([{ linkedGraph: true, locatorColumns: true }, { linkedGraph: false, locatorColumns: false }])
  ("allows an ineligible raw classification to finish with linkedGraph=$linkedGraph", async scope => {
    const fake = fixture(scope)
    eligibleCandidateMock.mockResolvedValueOnce({ status: "ineligible" })

    await expect(commitTurnNoProgress(fake.pool, owner, response, now, withCheckpoint(fake.readCheckpoint), fake.appendEvents, eligibleCandidateOptIn))
      .resolves.toMatchObject({ status: "no_progress" })
    expect(eligibleCandidateMock).toHaveBeenCalledWith(fake.client, owner, expect.objectContaining({ userId: owner.userId, xid8: "77" }))
    expect([...fake.events.values()].some(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)).toBe(true)
  })

  it("rolls back every no-progress write when eligible classification is incompatible or fails", async () => {
    const incompatible = fixture({ linkedGraph: true, locatorColumns: true })
    eligibleCandidateMock.mockResolvedValueOnce({ status: "incompatible", reason: "invalid_receipt" })
    await expect(commitTurnNoProgress(incompatible.pool, owner, response, now, withCheckpoint(incompatible.readCheckpoint), incompatible.appendEvents, eligibleCandidateOptIn))
      .rejects.toThrow("no-progress eligible candidate turn-1")
    expect(incompatible.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(incompatible.calls.some(({ sql }) => sql.includes('UPDATE "agent_turns" SET "status"=\'failed\''))).toBe(true)

    const unavailable = fixture({ linkedGraph: true, locatorColumns: true })
    eligibleCandidateMock.mockRejectedValueOnce(new Error("classification unavailable"))
    await expect(commitTurnNoProgress(unavailable.pool, owner, response, now, withCheckpoint(unavailable.readCheckpoint), unavailable.appendEvents, eligibleCandidateOptIn))
      .rejects.toThrow("classification unavailable")
    expect(unavailable.calls.at(-1)?.sql).toBe("ROLLBACK")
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
