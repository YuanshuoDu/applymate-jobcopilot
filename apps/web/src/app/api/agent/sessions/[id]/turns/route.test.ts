import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import {
  OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  SELECTED_JOB_BATCH_PREPARATION_INTENT, VERIFIED_SHORTLIST_SELECTION_SCHEMA, formatObjectiveLocationSteerMessage,
} from "@jobcopilot/agent-protocol"
import {
  AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE, AGENT_TURN_DISPATCH_AUTHORITY_ISSUER, AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
  agentTurnDispatchInputDigest, canonicalJson,
} from "@jobcopilot/shared"
import { GET } from "./route"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(), sessionFindFirst: vi.fn(), turnFindMany: vi.fn(), turnFindFirst: vi.fn(), dbTurnFindFirst: vi.fn(), inputCount: vi.fn(),
  transaction: vi.fn(), queryRaw: vi.fn(), locationScope: vi.fn(), rootFindMany: vi.fn(), stepFindMany: vi.fn(),
  eventFindMany: vi.fn(), outboxFindMany: vi.fn(), realLocationScope: vi.fn(), pausedSessionFindFirst: vi.fn(), outboxFindUnique: vi.fn(),
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
}))

vi.mock("@/lib/agent/session/active-turn-location-scope", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/agent/session/active-turn-location-scope")>()
  mocks.realLocationScope.mockImplementation(original.readActiveTurnLocationScope)
  return { ...original, readActiveTurnLocationScope: mocks.locationScope }
})

vi.mock("@/lib/db", () => ({ db: { agentSession: { findFirst: mocks.sessionFindFirst }, agentTurn: { findFirst: mocks.dbTurnFindFirst }, agentInput: { count: mocks.inputCount }, $transaction: mocks.transaction } }))

const params = { params: Promise.resolve({ id: "session_1" }) }

function request(path = "") {
  return new Request(`http://localhost/api/agent/sessions/session_1/turns${path}`)
}

function turn(id: string, index: number, status = "completed", goal = `Goal ${index}`) {
  return {
    id, sessionId: "session_1", source: "user", status, revision: index, input: { goal, content: [{ type: "text", text: "PRIVATE_CONTEXT" }] },
    createdAt: new Date(`2026-08-31T01:${String(index).padStart(2, "0")}:00.000Z`), updatedAt: new Date(`2026-08-31T01:${String(index).padStart(2, "0")}:01.000Z`), completedAt: new Date(`2026-08-31T01:${String(index).padStart(2, "0")}:01.000Z`),
    steps: [], items: [],
  }
}

function failureRoot(turnId: string, failureReason = "model_settings_version_conflict") {
  const id = `root-${turnId}`
  return { id, rootTaskId: id, sessionId: "session_1", turnId, failureReason, status: "failed",
    completedAt: new Date("2026-08-31T01:00:00Z"), closedAt: null, leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null,
    attemptCount: 1, result: { status: "failed", errorCode: failureReason } }
}

function unknownTurn(turnId: string) {
  return { ...turn(turnId, 1, "failed"), rootTaskId: `root-${turnId}`, executionMode: "canonical_task_graph",
    error: "provider_result_unknown", leaseVersion: 7,
    input: { goal: "Objective", clientMessageId: `objective-${turnId}`, content: [{ type: "text", text: "Objective" }],
      intent: { kind: "objective_task_graph_execution", version: 1 },
      verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [] } } }
}

function unknownResultProofRows(turnId: string) {
  const rootTaskId = `root-${turnId}`
  const stepId = `private-step-${turnId}`
  const agendaEventId = `agenda-${turnId}`
  const prefix = `turn:${turnId}:event:`
  const contextDigest = "a".repeat(64)
  return {
    stepId,
    event: {
      id: `${prefix}provider-result-unknown:${stepId}`, sessionId: "session_1", turnId, taskId: rootTaskId, itemId: null,
      type: "agent.plan.provider_result_unknown_receipt", actor: "orchestrator", correlationId: stepId,
      causationId: `${prefix}turn-failed:provider_result_unknown`,
      idempotencyKey: `${prefix}provider-result-unknown:${stepId}`,
      payload: { schemaVersion: "agent-harness.v2.provider-result-unknown.v1", userId: "user_1", sessionId: "session_1",
        turnId, rootTaskId, stepId, terminalOwnerId: "private-owner", terminalLeaseVersion: 7, agendaEventId, contextDigest,
        modelStartedEventId: `model-start-${turnId}`, modelFailedEventId: null, usage: "unknown" },
    },
    context: {
      id: `agent-outbox-step-context:${agendaEventId}`, topic: "agent.private.step-context-binding.v1", aggregateId: "session_1",
      idempotencyKey: `agent-step-context-binding:v1:${agendaEventId}`, publishedAt: null, attemptCount: 0, lastError: null,
      payload: { schemaVersion: "agent-harness.step-context-binding.v1", userId: "user_1", sessionId: "session_1", turnId,
        rootTaskId, stepId, agendaEventId, digest: contextDigest, ownerId: "agenda-owner", leaseVersion: 2 },
    },
  }
}

function sqlText(value: unknown): string {
  if (!value || typeof value !== "object" || !("sql" in value)) return ""
  const sql = (value as { sql?: unknown }).sql
  return typeof sql === "string" ? sql : ""
}

function locationAcceptanceRows() {
  const inputId = "11111111-1111-4111-8111-111111111111"
  const clientMessageId = "location-route-1"
  const parts = [{ type: "text", text: formatObjectiveLocationSteerMessage(["dublin"]) }]
  return {
    event: {
      id: "event-location-1", sessionId: "session_1", turnId: "turn_2", taskId: "root_2",
      type: OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, actor: "user", correlationId: "turn_2",
      causationId: "event-accepted-1", idempotencyKey: `agent-objective-locations:${clientMessageId}:4`,
      sequence: BigInt(6), itemId: null,
      payload: { schemaVersion: OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, acceptedInputSequence: 4, locations: ["dublin"] },
    },
    facts: {
      id: inputId, inputSessionId: "session_1", inputTargetTurnId: "turn_2", inputUserId: "user_1", clientMessageId,
      delivery: "steer", status: "queued", inputContent: parts, acceptedSequence: BigInt(4), consumedByStepId: null,
      consumedAt: null, cancelledAt: null,
      acceptedEventId: "event-accepted-1", acceptedEventSessionId: "session_1", acceptedEventTurnId: "turn_2",
      acceptedEventSequence: BigInt(4), acceptedType: "input.accepted", acceptedActor: "user", acceptedEventTaskId: null,
      acceptedEventCorrelationId: "turn_2", acceptedEventCausationId: null, acceptedItemId: "item-accepted-1",
      acceptedPayload: { clientMessageId, delivery: "steer", disposition: "steered", inputId, source: "user" },
      acceptedItemRowId: "item-accepted-1", acceptedItemSessionId: "session_1", acceptedItemTurnId: "turn_2",
      acceptedItemStepId: null, acceptedItemType: "user_message", acceptedItemTaskId: null, acceptedItemStatus: "completed",
      acceptedItemContent: { clientMessageId, disposition: "steered", parts, source: "user" },
    },
  }
}


type LocationRow = Record<string, unknown>

// Load Worker writers through Vitest without compiling their source with the Web TypeScript target.
type WorkerPlanState = { revision: number; nodes: readonly LocationRow[] }
type WorkerPlanSnapshot = LocationRow & { rootSuccessCriteria?: readonly string[] }
type GraphWriterClient = { query: (sql: string, values: readonly unknown[]) => Promise<{ rowCount: number; rows: LocationRow[] }> }
type ToolWriterStore = {
  createItem(input: { itemId: string; stepId: string | null; type: string; content: unknown }): Promise<{ id: string; revision: number }>
  appendEvent(event: LocationRow & { id: string }): Promise<{ id: string }>
}

function loadWorkerLocationWriters() {
  return Promise.all([
    vi.importActual<{
      createInitialTaskGraphState(): WorkerPlanState
      appendTaskGraphProposal(state: WorkerPlanState, proposal: object, limits: object): { ok: true; state: WorkerPlanState } | { ok: false }
    }>("../../../../../../../../worker/src/runtime/planning/task-graph.ts"),
    vi.importActual<{
      resolveRootPlanCriteria(goal: string, current: unknown, additional: readonly string[]): { status: string; criteria?: readonly string[] }
    }>("../../../../../../../../worker/src/runtime/subagents/root-plan-criteria.ts"),
    vi.importActual<{
      writePlanReceiptWithIdentity(client: GraphWriterClient, input: object): Promise<{ id: string }>
      appendTaskGraphReceiptWithIdentity(client: GraphWriterClient, input: object): Promise<{ id: string }>
    }>("../../../../../../../../worker/src/runtime/subagents/task-graph-pg-events.ts"),
    vi.importActual<{
      taskGraphSnapshot(state: WorkerPlanState, ids: ReadonlyMap<string, string>, pin?: readonly string[]): WorkerPlanSnapshot
      taskGraphState(snapshot: WorkerPlanSnapshot, revision: number, status: ReadonlyMap<string, object>, events: readonly unknown[]): WorkerPlanState
      parseTaskGraphSnapshot(raw: unknown): WorkerPlanSnapshot
      taskGraphItemId(rootTaskId: string): string
      taskGraphProposalKey(rootTaskId: string, revision: number): string
      taskGraphFingerprint(proposal: object): string
    }>("../../../../../../../../worker/src/runtime/subagents/task-graph-snapshot.ts"),
    vi.importActual<{
      STEERING_RECONCILIATION_SCHEMA_VERSION: string
      parseSteeringReconciliationReceipt(receipt: object, scope: object): object | null
      steeringReconciliationIdempotencyKey(scope: object, callId: string): string | null
      validSteeringReconciliationToolCall(event: LocationRow, item: LocationRow, scope: object, stepId: string, decision: "revise", revision: number): boolean
    }>("../../../../../../../../worker/src/runtime/subagents/steering-reconciliation-contract.ts"),
    vi.importActual<{
      buildCognitiveActionAgenda(context: object): object
    }>("../../../../../../../../worker/src/runtime/turns/cognitive-action-agenda.ts"),
    vi.importActual<{
      buildCognitiveAgendaReceipt(input: object): object | null
    }>("../../../../../../../../worker/src/runtime/turns/cognitive-agenda-receipt.ts"),
    vi.importActual<{
      TurnExecutionEventWriter: new (options: { identity: object; idFactory: (prefix: string) => string; store: ToolWriterStore }) => {
        startItem(input: object): Promise<{ id: string }>
        append(type: string, correlationId: string, itemId: string, payload: object, key: string): Promise<string>
      }
    }>("../../../../../../../../worker/src/runtime/turns/turn-execution-events.ts"),
  ])
}
const workerLocationWriters = await loadWorkerLocationWriters()
type WorkerLocationWriters = typeof workerLocationWriters

const locationProofScope = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_2", rootTaskId: "root_2", parentTaskId: "root_2",
  stepId: "location-decision-step", turnLeaseOwner: "fixture-turn-owner", turnLeaseVersion: 1,
  parentLeaseOwner: "fixture-root-owner", parentAttemptCount: 1,
}
const decisionTime = new Date("2026-08-31T01:02:02Z")
const planCallId = "location-plan-call"
const shortObjective = "Find verified engineering roles"
const longObjective = shortObjective + " with evidence of experience in support and integration".repeat(7)

function scoutProposal(expectedRevision: number, key: string, location: string) {
  return { expectedRevision, nodes: [{
    key, templateId: "scout", goal: "Find current matching roles", successCriteria: ["Verify relevant candidates"], dependsOn: [],
    verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v2", role: "scout", criteria: [
      { id: "count", check: { kind: "candidate_count_gte", minimum: 1 } },
      { id: "location", check: { kind: "candidate_location_in", locations: [location] } },
    ] },
  }] }
}

function graphEventFromInsert<Payload extends LocationRow>(values: readonly unknown[], hasOutbox: boolean) {
  const [id, sessionId, turnId, itemId, taskId, sequence, type, actor, causationId, idempotencyKey, payload] = values
  return { id, sessionId, turnId, itemId, taskId, sequence, type, actor, correlationId: turnId,
    causationId, idempotencyKey, payload: JSON.parse(String(payload)) as Payload, hasOutbox }
}

async function workerLocationRevision(writers: WorkerLocationWriters, goal: string, additional: readonly string[], location: string, inputId: string) {
  const [{ appendTaskGraphProposal, createInitialTaskGraphState }, { resolveRootPlanCriteria },
    { appendTaskGraphReceiptWithIdentity, writePlanReceiptWithIdentity }, graph,
    { STEERING_RECONCILIATION_SCHEMA_VERSION, parseSteeringReconciliationReceipt, steeringReconciliationIdempotencyKey }] = writers
  const { taskGraphSnapshot, taskGraphState, taskGraphItemId, taskGraphProposalKey, taskGraphFingerprint } = graph
  const scope = locationProofScope
  const resolved = resolveRootPlanCriteria(goal, [], additional)
  if (resolved.status !== "persist") throw new Error("Expected the owned Objective to form a valid Root pin")
  const limits = { registeredTemplateIds: new Set(["scout"]), maxNodes: 8, maxDepth: 8 }
  const taskIds = new Map([["retained-scout", "retained-scout-task"], ["new-scout", "new-scout-task"]])
  const first = appendTaskGraphProposal(createInitialTaskGraphState(), scoutProposal(0, "retained-scout", "berlin"), limits)
  if (!first.ok) throw new Error("Expected the original Scout plan")
  const original = taskGraphSnapshot(first.state, taskIds, resolved.criteria)
  const prior = taskGraphState(original, 1, new Map([["retained-scout-task", { status: "completed", failureReason: null }]]), [])
  const proposal = scoutProposal(1, "new-scout", location)
  const revised = appendTaskGraphProposal(prior, proposal, limits)
  if (!revised.ok) throw new Error("Expected the revised Scout plan")
  expect(revised.state.nodes[0]).toMatchObject({ taskId: "retained-scout-task", status: "completed" })
  const snapshot = taskGraphSnapshot(revised.state, taskIds, resolved.criteria)
  const query = vi.fn(async (_sql: string, _values: readonly unknown[]): Promise<{ rowCount: number; rows: LocationRow[] }> => ({ rowCount: 1, rows: [] }))
  query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: taskGraphItemId(scope.rootTaskId) }] })
    .mockResolvedValueOnce({ rowCount: 1, rows: [{ eventSequence: "10" }] })
  const writer = { query }

  const persistedPlan = await writePlanReceiptWithIdentity(writer, { scope, state: revised.state, snapshot, expectedRevision: 1, now: decisionTime,
    idempotencyKey: taskGraphProposalKey(scope.rootTaskId, 1), fingerprint: taskGraphFingerprint(proposal),
    receipt: { status: "accepted", revision: 2, nodes: [{ key: "new-scout", taskId: "new-scout-task", status: "queued" }], readyTaskIds: ["new-scout-task"] } })
  const receipt = { schemaVersion: STEERING_RECONCILIATION_SCHEMA_VERSION, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    stepId: scope.stepId, decision: "revise", observedRevision: 1, resultingRevision: 2, steerInputIds: [inputId], inputCheckpoint: { throughSequence: "4" } }
  expect(parseSteeringReconciliationReceipt(receipt, scope)).not.toBeNull()
  const key = steeringReconciliationIdempotencyKey(scope, planCallId)
  if (!key) throw new Error("Expected the exact reconciliation key")
  query.mockResolvedValueOnce({ rowCount: 1, rows: [{ eventSequence: "12" }] })
  await appendTaskGraphReceiptWithIdentity(writer, { scope, itemId: null, taskId: scope.rootTaskId, type: "agent.plan.reconciliation",
    idempotencyKey: key, causationId: scope.stepId, payload: receipt, outbox: false })
  const itemInsert = query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO "agent_items"'))
  const eventInserts = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "agent_events"'))
  const outboxKeys = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"')).map(([, values]) => values[2])
  expect(outboxKeys).toEqual(["agent-event:" + persistedPlan.id])
  if (!itemInsert || eventInserts.length !== 2) throw new Error("Expected a TaskGraph item and the two durable events")
  const plan = graphEventFromInsert<{ item: LocationRow; content: unknown }>(eventInserts[0]![1], true)
  const reconciliation = graphEventFromInsert(eventInserts[1]![1], false)
  const content = graph.parseTaskGraphSnapshot(JSON.parse(String(itemInsert[1][7])))
  expect(content).toEqual(plan.payload.item.content)
  expect(content.rootSuccessCriteria).toEqual([goal, ...additional])
  return { proposal, plan, reconciliation, current: { revision: itemInsert[1][6], content } }
}

async function workerPlanCall(writers: WorkerLocationWriters, proposal: ReturnType<typeof scoutProposal>) {
  const { validSteeringReconciliationToolCall } = writers[4]
  const { TurnExecutionEventWriter } = writers[7]
  const scope = locationProofScope
  let started: LocationRow | undefined, callItem: LocationRow | undefined
  const options = {
    identity: { kind: "turn", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
      rootTaskId: scope.rootTaskId, ownerId: scope.turnLeaseOwner, leaseVersion: 1, leaseExpiresAt: decisionTime },
    idFactory: (prefix: string) => prefix,
    store: {
      createItem: async ({ itemId, stepId, type, content }) => {
        callItem = { id: itemId, stepId, taskId: scope.rootTaskId, type, content }
        return { id: itemId, revision: 0 }
      },
      appendEvent: async event => {
        if (event.type === "tool_call.started") started = { ...event, sequence: "8", taskId: scope.rootTaskId, actor: "orchestrator" }
        return { id: event.id }
      },
    },
  } satisfies ConstructorParameters<typeof TurnExecutionEventWriter>[0]
  const writer = new TurnExecutionEventWriter(options)
  const call = await writer.startItem({ id: "plan-call-item", stepId: scope.stepId, type: "tool_call", phase: null, now: decisionTime,
    content: { toolCallId: planCallId, toolName: "agent.plan", toolVersion: "1", input: proposal } })
  await writer.append("tool_call.started", planCallId, call.id,
    { taskId: scope.rootTaskId, toolCallId: planCallId, toolName: "agent.plan" }, "tool-started:" + planCallId)
  if (!started || !callItem) throw new Error("Expected the canonical started call and persisted call item")
  expect(validSteeringReconciliationToolCall(started, callItem, scope, scope.stepId, "revise", 1)).toBe(true)
  return { event: started, item: callItem }
}

/** A joined row contains only the aliases declared by this SQL projection. */
function selectToolCallColumns(sql: string, tables: Record<string, LocationRow>) {
  const projection = sql.match(/^SELECT\s+([\s\S]+?)\s+FROM "agent_events"/)?.[1]
  if (!projection) throw new Error("Expected a SELECT for the joined tool call")
  return Object.fromEntries(projection.split(",").map(column => {
    const field = column.trim().match(/^(event|item)\."(\w+)"(?: AS "(\w+)")?$/)
    if (!field) throw new Error("Unexpected field in the tool call SELECT")
    const [, table, key, alias] = field
    return [alias ?? key!, tables[table!]![key!]]
  }))
}

type LocationProofFault = "event Root" | "item Root" | "Scout Turn" | "outbox" | "call revision" | "current revision" | "Scout location"
  | "oversized Goal" | "oversized additional criterion" | "duplicate historical pin"

async function readRevisedObjective(goal: string, additional: readonly string[], status = "in_progress", fault?: LocationProofFault) {
  const scope = locationProofScope
  const acceptance = locationAcceptanceRows(), inputId = acceptance.facts.id
  const writers = workerLocationWriters
  const { buildCognitiveActionAgenda } = writers[5]
  const { buildCognitiveAgendaReceipt } = writers[6]
  const wire = await workerLocationRevision(writers, goal, additional, fault === "Scout location" ? "paris" : "dublin", inputId)
  const start = await workerPlanCall(writers, wire.proposal)
  const step = { id: scope.stepId, taskId: scope.rootTaskId, ordinal: 2, attempt: 1, rootAttemptCount: 1,
    status: "completed", inputThroughSequence: BigInt(4), consumedInputIds: [inputId] }
  const agenda = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: step.id,
    agenda: buildCognitiveActionAgenda({ schemaVersion: "agent-harness.v2", sessionId: scope.sessionId, turnId: scope.turnId, stepId: step.id,
      inputThroughSequence: step.inputThroughSequence, consumedInputIds: [inputId], canonicalJson: "{}", blocks: [], taskGraphRevision: 1 }) })
  expect(agenda).not.toBeNull()
  let current = wire.current
  if (fault === "current revision") current = { ...current, revision: 1 }
  if (fault === "oversized Goal" || fault === "oversized additional criterion") current = {
    ...current, content: { ...current.content, rootSuccessCriteria: fault === "oversized Goal" ? ["é".repeat(1_001)] : [goal, "é".repeat(257)] },
  }
  const invalidHistory = { ...wire.current.content, rootSuccessCriteria: [goal, goal] }
  const plan = fault === "duplicate historical pin" ? { ...wire.plan, payload: {
    ...wire.plan.payload, content: invalidHistory, item: { ...wire.plan.payload.item, content: invalidHistory },
  } } : { ...wire.plan, hasOutbox: fault !== "outbox" }

  const reads: string[] = []
  mocks.turnFindFirst.mockResolvedValueOnce({
    ...turn(scope.turnId, 2, status, goal), executionMode: "canonical_task_graph", rootTaskId: scope.rootTaskId,
    input: { goal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
  })
  mocks.locationScope.mockImplementation((tx, identity) => mocks.realLocationScope(tx, identity))
  mocks.queryRaw.mockImplementation((query: unknown) => {
    const sql = sqlText(query)
    if (sql.includes('SELECT event."causationId"')) return [{ causationId: acceptance.event.causationId, count: 1 }]
    if (sql.includes('FROM "agent_events" AS accepted_event')) return [{ ...acceptance.facts, status: "consumed", consumedByStepId: step.id, consumedAt: decisionTime }]
    if (sql.includes('FROM "agent_events" AS event')) return [acceptance.event]
    if (sql.includes('steerInputIds')) { reads.push("reconciliation"); return [wire.reconciliation] }
    if (sql.includes('SELECT item."revision", item."content"')) { reads.push("current"); return [current] }
    if (sql.includes('FROM "agent_steps" step')) { reads.push("step"); return [step] }
    if (sql.includes("'cognitive.agenda'")) { reads.push("agenda"); return [{ taskId: scope.rootTaskId, itemId: null, actor: "orchestrator", correlationId: step.id, payload: agenda }] }
    if (sql.includes("'tool_call.started'")) {
      reads.push("call")
      const event = fault === "event Root" ? { ...start.event, taskId: "foreign-root" } : start.event
      const item = fault === "item Root" ? { ...start.item, taskId: "foreign-root" } : fault === "call revision"
        ? { ...start.item, content: { toolCallId: planCallId, toolName: "agent.plan", toolVersion: "1", input: { ...wire.proposal, expectedRevision: 0 } } } : start.item
      return [selectToolCallColumns(sql, { event, item })]
    }
    if (sql.includes("event.\"payload\" ->> 'kind' = 'proposal'")) { reads.push("proposal"); return [plan] }
    if (sql.includes('FROM "sub_agent_tasks" task')) { reads.push("scout"); return [{ id: "new-scout-task", sessionId: scope.sessionId,
      turnId: fault === "Scout Turn" ? "foreign-turn" : scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId, role: "scout" }] }
    throw new Error("Unexpected location adoption query")
  })

  const response = await GET(request() as never, params)
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.projection.activeTurn).toMatchObject({ id: scope.turnId, status })
  expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  expect(JSON.stringify(body)).not.toMatch(/rootSuccessCriteria|new-scout-task|location-plan-call|steerInputIds|receiptSequence/)
  return { locationScope: body.projection.activeTurn.locationScope, reads }
}

function pausedObjectiveTurn() {
  return {
    ...turn("original_turn", 7, "queued", "Original objective"), completedAt: null,
    executionMode: "canonical_task_graph", rootTaskId: "original_root",
    input: { goal: "Original objective", intent: { kind: "objective_task_graph_execution", version: 1 }, question: "PRIVATE_QUESTION" },
  }
}

function pauseWitness() {
  return {
    type: "session.paused", turnId: "original_turn", taskId: "original_root", itemId: null,
    actor: "orchestrator", correlationId: "original_turn", causationId: "private-pause-receipt",
    payload: { pauseRequestEventId: "private-pause-receipt", turnId: "original_turn" },
  }
}

function pausedRoot() {
  return { id: "original_root", updatedAt: new Date("2026-08-31T01:07:01.000Z") }
}

describe("agent turns query API", () => {
  afterEach(() => vi.unstubAllEnvs())
  beforeEach(() => {
    vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "1")
    mocks.requireAuth.mockReset(); mocks.sessionFindFirst.mockReset(); mocks.turnFindMany.mockReset(); mocks.turnFindFirst.mockReset(); mocks.dbTurnFindFirst.mockReset(); mocks.inputCount.mockReset()
    mocks.transaction.mockReset().mockImplementation((callback: (tx: unknown) => unknown) => callback({
      $queryRaw: mocks.queryRaw,
      agentTurn: { findMany: mocks.turnFindMany, findFirst: mocks.turnFindFirst },
      agentOutbox: { findUnique: mocks.outboxFindUnique, findMany: mocks.outboxFindMany },
      subAgentTask: { findMany: mocks.rootFindMany },
      agentSession: { findFirst: mocks.pausedSessionFindFirst },
      agentStep: { findMany: mocks.stepFindMany },
      agentEvent: { findMany: mocks.eventFindMany },
    }))
    mocks.rootFindMany.mockReset().mockResolvedValue([])
    mocks.outboxFindUnique.mockReset().mockResolvedValue(null)
    mocks.stepFindMany.mockReset().mockResolvedValue([])
    mocks.eventFindMany.mockReset().mockResolvedValue([])
    mocks.outboxFindMany.mockReset().mockResolvedValue([])
    mocks.queryRaw.mockReset().mockResolvedValue([])
    mocks.locationScope.mockReset().mockResolvedValue(null)
    mocks.pausedSessionFindFirst.mockReset().mockResolvedValue(null)
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.sessionFindFirst.mockResolvedValue({ id: "session_1" })
    mocks.turnFindMany.mockResolvedValue([turn("turn_1", 1)])
    mocks.turnFindFirst.mockResolvedValue({ ...turn("turn_2", 2, "in_progress", "Current objective Bearer secret-token-123"), revision: 3 })
    mocks.inputCount.mockResolvedValue(2)
  })

  it("projects the owned active Turn goal independently of the chronological page", async () => {
    const response = await GET(request("?limit=1") as never, params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      schemaVersion: "agent-harness.v2",
      turns: [{ id: "turn_1", goal: "Goal 1", activeStepId: null, finalItemId: null }],
      projection: { activeTurnId: "turn_2", activeTurn: { id: "turn_2", goal: "Current objective Bearer [REDACTED]", status: "in_progress", revision: 3 }, queuedInputCount: 2 },
    })
    expect(JSON.stringify(body)).not.toContain("PRIVATE_CONTEXT")
    expect(mocks.turnFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", userId: "user_1" }, take: 2,
      select: expect.objectContaining({ executionMode: true, input: true }),
    }))
    expect(mocks.turnFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", userId: "user_1", status: { in: ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user"] } },
      select: expect.objectContaining({ input: true, executionMode: true, rootTaskId: true }),
    }))
    expect(mocks.inputCount).toHaveBeenCalledWith({ where: { sessionId: "session_1", userId: "user_1", status: "accepted", delivery: "follow_up" } })
  })

  it("projects only the fixed notice for the exact signed expired current Objective grant", async () => {
    const nowMs = Date.parse("2026-12-11T00:00:00.000Z")
    const input = { goal: "Find roles", content: [{ type: "text", text: "PRIVATE_CONTEXT" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const keys = generateKeyPairSync("ed25519")
    const claims = {
      schemaVersion: AGENT_TURN_DISPATCH_AUTHORITY_SCHEMA,
      issuer: AGENT_TURN_DISPATCH_AUTHORITY_ISSUER,
      audience: AGENT_TURN_DISPATCH_AUTHORITY_AUDIENCE,
      keyId: "status-test-key", userId: "user_1", sessionId: "session_1", turnId: "turn_2", ownerId: "web:turn_2",
      inputDigest: agentTurnDispatchInputDigest(input), nonce: Buffer.alloc(32, 4).toString("base64url"),
      issuedAtMs: nowMs - 20_000, expiresAtMs: nowMs - 1,
    }
    const bytes = Buffer.from(canonicalJson(claims), "utf8")
    const token = `${bytes.toString("base64url")}.${sign(null, bytes, keys.privateKey).toString("base64url")}`
    const publicKeys = JSON.stringify({ "status-test-key": keys.publicKey.export({ type: "spki", format: "pem" }).toString() })
    vi.stubEnv("AGENT_TURN_OWNER_AUTHORITY_STATUS_ENABLED", "true")
    vi.stubEnv("AGENT_TURN_OWNER_AUTHORITY_PUBLIC_KEYS", publicKeys)
    mocks.turnFindFirst.mockResolvedValueOnce({
      ...turn("turn_2", 2, "queued"), userId: "user_1", executionMode: "canonical_task_graph", input, completedAt: null,
    })
    mocks.outboxFindUnique.mockResolvedValueOnce({
      idempotencyKey: "turn-dispatch:turn_2", topic: "agent.turn.dispatch", aggregateId: "session_1",
      payload: { turnId: "turn_2", sessionId: "session_1", ownerId: "web:turn_2", webOwnerAuthority: token },
    })

    const body = await (await GET(request() as never, params)).json()
    expect(body.projection.activeTurn).toMatchObject({
      id: "turn_2", sessionId: "session_1", status: "queued", dispatchAuthorityStatus: "expired_outcome_unconfirmed",
    })
    expect(mocks.outboxFindUnique).toHaveBeenCalledWith({
      where: { idempotencyKey: "turn-dispatch:turn_2" },
      select: { idempotencyKey: true, topic: true, aggregateId: true, payload: true },
    })
    expect(JSON.stringify(body)).not.toContain(token)
    expect(JSON.stringify(body)).not.toContain("webOwnerAuthority")
    expect(JSON.stringify(body)).not.toContain("PRIVATE_CONTEXT")
  })

  it("leaves the old response unchanged when the read-only status flag is disabled", async () => {
    mocks.turnFindFirst.mockResolvedValueOnce({ ...turn("turn_2", 2, "queued"), userId: "user_1", executionMode: "canonical_task_graph" })
    const body = await (await GET(request() as never, params)).json()
    expect(body.projection.activeTurn).toMatchObject({ id: "turn_2", status: "queued" })
    expect(body.projection.activeTurn).not.toHaveProperty("dispatchAuthorityStatus")
    expect(mocks.outboxFindUnique).not.toHaveBeenCalled()
  })

  it("reprojects both exact recovery reasons on a fresh GET using one bounded Root query per page", async () => {
    const changed = failureRoot("changed")
    const unconfirmed = failureRoot("unconfirmed", "usage_model_settings_unconfirmed")
    mocks.turnFindMany.mockResolvedValue([
      { ...turn("changed", 1, "failed"), rootTaskId: changed.id },
      { ...turn("unconfirmed", 2, "failed"), rootTaskId: unconfirmed.id },
      { ...turn("lookahead", 3, "failed"), rootTaskId: "root-lookahead" },
    ])
    mocks.rootFindMany.mockResolvedValue([changed, unconfirmed])

    for (let attempt = 0; attempt < 2; attempt++) {
      const body = await (await GET(request("?limit=2") as never, params)).json()
      expect(body.turns).toEqual([
        expect.objectContaining({ id: "changed", modelSettingsRecovery: "settings_changed" }),
        expect.objectContaining({ id: "unconfirmed", modelSettingsRecovery: "settings_unconfirmed" }),
      ])
      expect(body.page).toMatchObject({ hasMore: true, nextCursor: expect.any(String) })
      expect(body.projection.activeTurn).not.toHaveProperty("modelSettingsRecovery")
      expect(JSON.stringify(body)).not.toMatch(/model_settings_version_conflict|usage_model_settings_unconfirmed|failureReason|rootTaskId|root-changed|root-unconfirmed/)
    }

    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" }, select: { id: true },
    })
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" })
    expect(mocks.rootFindMany).toHaveBeenCalledTimes(2)
    expect(mocks.rootFindMany).toHaveBeenCalledWith({
      where: {
        id: { in: [changed.id, unconfirmed.id] }, sessionId: "session_1", session: { userId: "user_1" },
        role: "orchestrator", taskType: "root", parentTaskId: null, status: "failed",
        completedAt: { not: null }, closedAt: null, leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null,
        failureReason: { in: [changed.failureReason, unconfirmed.failureReason, "provider_result_unknown"] },
      },
      select: { id: true, sessionId: true, turnId: true, rootTaskId: true, failureReason: true, status: true,
        completedAt: true, closedAt: true, leaseOwner: true, leaseExpiresAt: true, nextAttemptAt: true, attemptCount: true, result: true },
    })
  })

  it("projects unknown result only from the exact failed owned Objective Root and its unique failed Step", async () => {
    const root = failureRoot("unknown", "provider_result_unknown")
    mocks.turnFindMany.mockResolvedValueOnce([{
      ...unknownTurn("unknown"), rootTaskId: root.id,
    }])
    mocks.rootFindMany.mockResolvedValueOnce([root])
    mocks.stepFindMany.mockResolvedValueOnce([{
      id: "private-step-unknown", sessionId: "session_1", turnId: "unknown", taskId: root.id,
      status: "failed", errorCode: "provider_result_unknown", attempt: 1, completedAt: new Date("2026-08-31T01:02:00Z"),
      finishReason: null, providerResponseId: null, providerConversationId: null,
    }])
    const proof = unknownResultProofRows("unknown")
    mocks.eventFindMany.mockResolvedValueOnce([proof.event])
    mocks.outboxFindMany.mockResolvedValueOnce([proof.context])

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).toMatchObject({ id: "unknown", status: "failed", providerResultUnknown: true })
    expect(JSON.stringify(body)).not.toMatch(/provider_result_unknown|failureReason|root-unknown|private-step|agenda-unknown|private-owner|model-start-unknown/)
    expect(mocks.stepFindMany).toHaveBeenCalledWith({
      where: { OR: [{ sessionId: "session_1", turnId: "unknown", taskId: root.id }], errorCode: "provider_result_unknown" },
      select: { id: true, sessionId: true, turnId: true, taskId: true, status: true, errorCode: true, attempt: true,
        completedAt: true, finishReason: true, providerResponseId: true, providerConversationId: true },
      orderBy: [{ sessionId: "asc" }, { turnId: "asc" }, { taskId: "asc" }, { id: "asc" }],
      take: 3,
    })
    expect(mocks.eventFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ sessionId: "session_1", turnId: "unknown", taskId: root.id }],
        type: "agent.plan.provider_result_unknown_receipt" }, take: 3,
    }))
    expect(mocks.outboxFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }))
  })

  it.each(["receipt", "context"] as const)("keeps unknown result private when its %s is missing", async missing => {
    const root = failureRoot("unknown", "provider_result_unknown")
    mocks.turnFindMany.mockResolvedValueOnce([{
      ...unknownTurn("unknown"), rootTaskId: root.id, input: { intent: { kind: "objective_task_graph_execution", version: 1 } },
    }])
    mocks.rootFindMany.mockResolvedValueOnce([root])
    const proof = unknownResultProofRows("unknown")
    mocks.stepFindMany.mockResolvedValueOnce([{
      id: proof.stepId, sessionId: "session_1", turnId: "unknown", taskId: root.id,
      status: "failed", errorCode: "provider_result_unknown", attempt: 1, completedAt: new Date("2026-08-31T01:02:00Z"),
      finishReason: null, providerResponseId: null, providerConversationId: null,
    }])
    if (missing !== "receipt") mocks.eventFindMany.mockResolvedValueOnce([proof.event])
    if (missing !== "context") mocks.outboxFindMany.mockResolvedValueOnce([proof.context])

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).not.toHaveProperty("providerResultUnknown")
  })

  it.each([
    ["duplicate", [
      { id: "step-a", sessionId: "session_1", turnId: "unknown", taskId: "root-unknown", status: "failed", errorCode: "provider_result_unknown", completedAt: new Date() },
      { id: "step-b", sessionId: "session_1", turnId: "unknown", taskId: "root-unknown", status: "failed", errorCode: "provider_result_unknown", completedAt: new Date() },
    ]],
    ["foreign scope", [{ id: "step-a", sessionId: "foreign", turnId: "unknown", taskId: "root-unknown", status: "failed", errorCode: "provider_result_unknown", completedAt: new Date() }]],
    ["unfinished", [{ id: "step-a", sessionId: "session_1", turnId: "unknown", taskId: "root-unknown", status: "failed", errorCode: "provider_result_unknown", completedAt: null }]],
    ["nonfailed", [{ id: "step-a", sessionId: "session_1", turnId: "unknown", taskId: "root-unknown", status: "streaming", errorCode: "provider_result_unknown", completedAt: null }]],
    ["wrong code", [{ id: "step-a", sessionId: "session_1", turnId: "unknown", taskId: "root-unknown", status: "failed", errorCode: "private_error", completedAt: new Date() }]],
  ])("does not project unknown result for %s Step evidence", async (_label, steps) => {
    const root = failureRoot("unknown", "provider_result_unknown")
    mocks.turnFindMany.mockResolvedValueOnce([{
      ...unknownTurn("unknown"), rootTaskId: root.id,
    }])
    mocks.rootFindMany.mockResolvedValueOnce([root])
    mocks.stepFindMany.mockResolvedValueOnce(steps)

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).not.toHaveProperty("providerResultUnknown")
  })

  it.each([
    ["foreign Session", { sessionId: "foreign" }], ["foreign Turn", { turnId: "foreign-turn" }],
    ["wrong Root lineage", { rootTaskId: "other-root" }], ["leased Root", { leaseOwner: "worker" }],
    ["unfinished Root", { completedAt: null }], ["nonfailed Root", { status: "running" }],
    ["different failure reason", { failureReason: "other" }],
    ["retried Root", { attemptCount: 2 }],
    ["Root result with extra data", { result: { status: "failed", errorCode: "provider_result_unknown", detail: "private" } }],
  ] as const)("does not project unknown result for a %s Root", async (_label, rootOverrides) => {
    const root = { ...failureRoot("unknown", "provider_result_unknown"), ...rootOverrides }
    mocks.turnFindMany.mockResolvedValueOnce([{
      ...unknownTurn("unknown"), rootTaskId: root.id,
    }])
    mocks.rootFindMany.mockResolvedValueOnce([root])

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).not.toHaveProperty("providerResultUnknown")
    expect(mocks.stepFindMany).not.toHaveBeenCalled()
  })

  it.each([
    ["non-Objective source", { source: "automation" }],
    ["wrong execution mode", { executionMode: "legacy" }],
    ["missing Objective intent", { input: { goal: "Objective" } }],
    ["incomplete Objective envelope", { input: { goal: "Objective", clientMessageId: "objective-unknown",
      intent: { kind: "objective_task_graph_execution", version: 1 } } }],
    ["extended non-ordinary input", { input: { goal: "Objective", clientMessageId: "objective-unknown",
      content: [{ type: "text", text: "Objective" }], intent: { kind: "objective_task_graph_execution", version: 1 },
      selectedJobIds: ["private-job"] } }],
  ])("does not query unknown Steps for %s", async (_label, overrides) => {
    const root = failureRoot("unknown", "provider_result_unknown")
    mocks.turnFindMany.mockResolvedValueOnce([{
      ...unknownTurn("unknown"), rootTaskId: root.id, ...overrides,
    }])
    mocks.rootFindMany.mockResolvedValueOnce([root])

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).not.toHaveProperty("providerResultUnknown")
    expect(mocks.stepFindMany).not.toHaveBeenCalled()
  })

  it.each([
    ["missing", []],
    ["different Root", [failureRoot("different")]],
    ["different Session", [{ ...failureRoot("target"), sessionId: "foreign-session" }]],
    ["different Turn", [{ ...failureRoot("target"), turnId: "unrelated-turn" }]],
    ["mismatched Root lineage", [{ ...failureRoot("target"), rootTaskId: "stale-root" }]],
    ["unrelated error", [failureRoot("target", "unrelated_provider_error")]],
  ])("keeps the normal failed projection for a %s Root receipt", async (_case, roots) => {
    mocks.turnFindMany.mockResolvedValueOnce([{ ...turn("target", 1, "failed"), rootTaskId: "root-target" }])
    mocks.rootFindMany.mockResolvedValueOnce(roots)

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns[0]).toMatchObject({ id: "target", status: "failed" })
    expect(body.turns[0]).not.toHaveProperty("modelSettingsRecovery")
    expect(body.turns[0]).not.toHaveProperty("failureReason")
  })

  it("does not look up a recovery reason for active, completed, interrupted, or unfinished Turn rows", async () => {
    mocks.turnFindMany.mockResolvedValueOnce([
      { ...turn("active", 1, "in_progress"), rootTaskId: "root-active", completedAt: null },
      { ...turn("complete", 2), rootTaskId: "root-complete" },
      { ...turn("interrupted", 3, "interrupted"), rootTaskId: "root-interrupted" },
      { ...turn("unsettled", 4, "failed"), rootTaskId: "root-unsettled", completedAt: null },
      { ...turn("unlinked", 5, "failed"), rootTaskId: null },
    ])

    const body = await (await GET(request() as never, params)).json()
    expect(body.turns).toHaveLength(5)
    expect(body.turns.every((row: object) => !Object.hasOwn(row, "modelSettingsRecovery"))).toBe(true)
    expect(mocks.rootFindMany).not.toHaveBeenCalled()
  })

  it("projects the active batch marker independently when its Turn is beyond the chronological page", async () => {
    const goal = "Prepare draft materials for the selected Jobs from the verified shortlist. Do not submit applications."
    const binding = {
      schemaVersion: VERIFIED_SHORTLIST_SELECTION_SCHEMA,
      source: { sessionId: "session_1", sourceTurnId: "private_source_turn", rootTaskId: "private_source_root",
        graphItemId: "private_source_graph", graphRevision: 3 },
      selectedJobIds: ["private_job_1", "private_job_2"],
    }
    const activeBatch = {
      ...turn("batch_turn", 2, "in_progress", goal), executionMode: "canonical_task_graph", rootTaskId: null,
      input: { clientMessageId: "message_1", goal, content: [{ type: "text", text: goal }],
        intent: SELECTED_JOB_BATCH_PREPARATION_INTENT, verifiedShortlistSelection: binding },
    }
    mocks.turnFindMany.mockResolvedValueOnce([turn("old_turn", 1)])
    mocks.turnFindFirst.mockResolvedValueOnce(activeBatch)

    const response = await GET(request("?limit=1") as never, params)
    const body = await response.json()
    expect(body.turns).toEqual([expect.objectContaining({ id: "old_turn" })])
    expect(body.turns[0]).not.toHaveProperty("selectedJobBatchPreparation")
    expect(body.projection.activeTurn).toMatchObject({ id: "batch_turn", selectedJobBatchPreparation: true })
    for (const privateValue of ["private_source_turn", "private_source_root", "private_source_graph", "private_job_1"]) {
      expect(JSON.stringify(body)).not.toContain(privateValue)
    }
  })

  it("projects the owner-scoped active Root wait independently of the chronological page", async () => {
    const active = {
      ...turn("current_turn", 2, "waiting_for_dependency", "Find current roles"),
      executionMode: "canonical_task_graph", rootTaskId: "root_current",
    }
    mocks.turnFindMany.mockResolvedValueOnce([turn("old_turn", 1)])
    mocks.turnFindFirst.mockResolvedValueOnce(active)

    const response = await GET(request("?limit=1") as never, params)
    const body = await response.json()

    expect(body.turns).toMatchObject([{ id: "old_turn" }])
    expect(body.projection.currentRootWaitTarget).toEqual({
      turn: expect.objectContaining({
        id: "current_turn", sessionId: "session_1", status: "waiting_for_dependency", revision: 2,
        createdAt: active.createdAt.toISOString(),
      }),
      rootTaskId: "root_current",
    })
    expect(mocks.turnFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
  })

  it("projects a running Root only for the exact canonical user Objective intent", async () => {
    const active = {
      ...turn("objective_turn", 2, "in_progress", "Find current roles"), completedAt: null,
      executionMode: "canonical_task_graph", rootTaskId: "objective_root",
      input: { goal: "Find current roles", intent: { kind: "objective_task_graph_execution", version: 1 },
        privateQuestion: "PRIVATE_QUESTION", proof: "PRIVATE_PROOF", modelOutput: "PRIVATE_MODEL_OUTPUT" },
    }
    mocks.turnFindMany.mockResolvedValueOnce([turn("old_turn", 1)])
    mocks.turnFindFirst.mockResolvedValueOnce(active)

    const response = await GET(request("?limit=1") as never, params)
    const body = await response.json()

    expect(body.turns).toMatchObject([{ id: "old_turn" }])
    expect(body.projection.currentRunningRootTarget).toEqual({
      turn: expect.objectContaining({ id: "objective_turn", sessionId: "session_1", source: "user",
        status: "in_progress", revision: 2, completedAt: null }),
      rootTaskId: "objective_root",
    })
    expect(body.projection).not.toHaveProperty("currentRootWaitTarget")
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_QUESTION|PRIVATE_PROOF|PRIVATE_MODEL_OUTPUT|proof|modelOutput/)
    expect(mocks.turnFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  })

  it.each([
    { source: "automation" },
    { executionMode: "legacy" },
    { status: "queued" },
    { input: { goal: "Find roles", intent: { kind: "objective_task_graph_execution", version: 2 } } },
    { input: { goal: "Find roles", intent: { kind: "objective_task_graph_execution", version: 1, extra: true } } },
    { input: { goal: "  ", intent: { kind: "objective_task_graph_execution", version: 1 } } },
    { rootTaskId: null },
    { rootTaskId: "bad\u0000root" },
    { rootTaskId: "x".repeat(129) },
    { completedAt: new Date("2026-08-31T02:00:00.000Z") },
  ])("omits the running Root target for noncanonical, malformed, or non-running state: %j", async overrides => {
    const active = {
      ...turn("objective_turn", 2, "in_progress", "Find current roles"), completedAt: null,
      executionMode: "canonical_task_graph", rootTaskId: "objective_root",
      input: { goal: "Find current roles", intent: { kind: "objective_task_graph_execution", version: 1 } },
      ...overrides,
    }
    mocks.turnFindFirst.mockResolvedValueOnce(active)

    const response = await GET(request() as never, params)
    const body = await response.json()

    expect(body.projection).not.toHaveProperty("currentRunningRootTarget")
    expect(mocks.turnFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
  })

  it("projects a paused queued Objective Root from exact owner-scoped pause evidence", async () => {
    mocks.turnFindFirst.mockResolvedValueOnce(pausedObjectiveTurn())
    mocks.pausedSessionFindFirst.mockResolvedValueOnce({ events: [pauseWitness()], tasks: [pausedRoot()] })

    const response = await GET(request("?limit=1") as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.turns).toMatchObject([{ id: "turn_1" }])
    expect(body.projection).toMatchObject({
      activeTurnId: "original_turn",
      activeTurn: { id: "original_turn", status: "queued", revision: 7, goal: "Original objective" },
      currentPausedRootTarget: {
        sessionId: "session_1", turnId: "original_turn", rootTaskId: "original_root", turnRevision: 7,
        createdAt: "2026-08-31T01:07:00.000Z", updatedAt: "2026-08-31T01:07:01.000Z",
        rootUpdatedAt: "2026-08-31T01:07:01.000Z",
      },
    })
    expect(body.projection).not.toHaveProperty("currentRunningRootTarget")
    expect(body.projection).not.toHaveProperty("currentRootWaitTarget")
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_QUESTION|private-pause-receipt|pauseRequestEventId/)
    expect(mocks.pausedSessionFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "session_1", userId: "user_1", status: "paused" },
      select: expect.objectContaining({
        events: expect.objectContaining({ where: { type: { in: expect.arrayContaining(["session.paused"]) } }, take: 1 }),
        tasks: expect.objectContaining({ where: expect.objectContaining({
          id: "original_root", rootTaskId: "original_root", sessionId: "session_1", turnId: "original_turn",
          parentTaskId: null, role: "orchestrator", taskType: "root", status: "queued",
        }) }),
      }),
    }))
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  })

  it.each([
    ["missing pause event", { events: [], tasks: [pausedRoot()] }],
    ["wrong event", { events: [{ ...pauseWitness(), type: "session.resumed" }], tasks: [pausedRoot()] }],
    ["wrong Turn", { events: [{ ...pauseWitness(), turnId: "other_turn" }], tasks: [pausedRoot()] }],
    ["wrong Root", { events: [{ ...pauseWitness(), taskId: "other_root" }], tasks: [pausedRoot()] }],
    ["wrong actor", { events: [{ ...pauseWitness(), actor: "user" }], tasks: [pausedRoot()] }],
    ["wrong correlation", { events: [{ ...pauseWitness(), correlationId: "other_turn" }], tasks: [pausedRoot()] }],
    ["unbound causation", { events: [{ ...pauseWitness(), causationId: null }], tasks: [pausedRoot()] }],
    ["wrong request receipt", { events: [{ ...pauseWitness(), payload: { pauseRequestEventId: "other", turnId: "original_turn" } }], tasks: [pausedRoot()] }],
    ["extra event payload", { events: [{ ...pauseWitness(), payload: { pauseRequestEventId: "private-pause-receipt", turnId: "original_turn", extra: true } }], tasks: [pausedRoot()] }],
    ["missing Root", { events: [pauseWitness()], tasks: [] }],
    ["wrong Root identity", { events: [pauseWitness()], tasks: [{ ...pausedRoot(), id: "other_root" }] }],
  ])("fails closed for %s pause evidence", async (_case, evidence) => {
    mocks.turnFindFirst.mockResolvedValueOnce(pausedObjectiveTurn())
    mocks.pausedSessionFindFirst.mockResolvedValueOnce(evidence)

    const body = await (await GET(request() as never, params)).json()

    expect(body.projection).not.toHaveProperty("currentPausedRootTarget")
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE_QUESTION|private-pause-receipt|pauseRequestEventId/)
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  })

  it.each([
    { source: "automation" },
    { executionMode: "legacy" },
    { status: "in_progress" },
    { rootTaskId: null },
    { input: { goal: "Original objective", intent: { kind: "objective_task_graph_execution", version: 2 } } },
    { input: { goal: "Original objective", intent: { kind: "objective_task_graph_execution", version: 1, extra: true } } },
    { completedAt: new Date("2026-08-31T01:08:00.000Z") },
  ])("does not inspect pause evidence for an ineligible Objective: %j", async overrides => {
    mocks.turnFindFirst.mockResolvedValueOnce({ ...pausedObjectiveTurn(), ...overrides })

    const body = await (await GET(request() as never, params)).json()

    expect(body.projection).not.toHaveProperty("currentPausedRootTarget")
    expect(mocks.pausedSessionFindFirst).not.toHaveBeenCalled()
  })

  it.each([
    { status: "in_progress", rootTaskId: "root_current" },
    { status: "waiting_for_approval", rootTaskId: "root_current" },
    { status: "waiting_for_dependency", rootTaskId: null },
    { status: "waiting_for_dependency", rootTaskId: " " },
    { status: "waiting_for_dependency", rootTaskId: "x".repeat(129) },
  ])("omits the current Root wait target for invalid or non-waiting rows: %j", async ({ status, rootTaskId }) => {
    mocks.turnFindFirst.mockResolvedValueOnce({ ...turn("turn_current", 2, status), rootTaskId })

    const response = await GET(request() as never, params)
    const body = await response.json()

    expect(body.projection).not.toHaveProperty("currentRootWaitTarget")
    expect(mocks.turnFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
  })

  it("exposes location steering only for an enabled canonical user TaskGraph Turn", async () => {
    const eligible = {
      ...turn("turn_2", 2, "in_progress"), executionMode: "canonical_task_graph", rootTaskId: "root_2",
      input: { goal: "Goal", intent: { kind: "objective_task_graph_execution", version: 1 } },
    }
    for (const row of [eligible, { ...eligible, status: "waiting_for_dependency" }]) {
      mocks.turnFindFirst.mockResolvedValueOnce(row)
      const response = await GET(request() as never, params)
      expect((await response.json()).projection.activeTurn.canSteerLocation).toBe(true)
    }
    const ineligible = [
      { ...eligible, source: "automation" },
      { ...eligible, status: "waiting_for_approval" },
      { ...eligible, executionMode: "legacy" },
      { ...eligible, rootTaskId: "  " },
      { ...eligible, input: { intent: { kind: "objective_task_graph_execution", version: 2 } } },
      { ...eligible, input: { intent: { kind: "objective_task_graph_execution", version: 1, extra: true } } },
    ]
    for (const row of ineligible) {
      mocks.turnFindFirst.mockResolvedValueOnce(row)
      const response = await GET(request() as never, params)
      expect((await response.json()).projection.activeTurn).not.toHaveProperty("canSteerLocation")
    }
  })

  it("returns only the durable safe location projection from one owner-scoped repeatable snapshot", async () => {
    const active = { ...turn("turn_2", 2, "in_progress"), executionMode: "canonical_task_graph", rootTaskId: "root_2",
      input: { intent: { kind: "objective_task_graph_execution", version: 1 } } }
    mocks.turnFindFirst.mockResolvedValueOnce(active)
    mocks.locationScope.mockResolvedValueOnce({ confirmed: { locations: ["dublin"], status: "pending" }, appliedLocations: ["berlin"] })
    const response = await GET(request() as never, params)
    const body = await response.json()
    expect(body.projection.activeTurn.locationScope).toEqual({
      confirmed: { locations: ["dublin"], status: "pending" }, appliedLocations: ["berlin"],
    })
    expect(mocks.turnFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { sessionId: "session_1", userId: "user_1", status: { in: ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user"] } } }))
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
    expect(mocks.locationScope).toHaveBeenCalledWith(expect.anything(), {
      userId: "user_1", sessionId: "session_1", turnId: "turn_2", rootTaskId: "root_2",
    })
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
    expect(JSON.stringify(body)).not.toMatch(/inputId|receiptSequence|stepId|rootTaskId/)
  })

  it("projects a confirmed location through the real acceptance reader on the authenticated GET", async () => {
    const active = { ...turn("turn_2", 2, "in_progress"), executionMode: "canonical_task_graph", rootTaskId: "root_2",
      input: { intent: { kind: "objective_task_graph_execution", version: 1 } } }
    const rows = locationAcceptanceRows()
    mocks.turnFindFirst.mockResolvedValueOnce(active)
    mocks.locationScope.mockImplementation((tx, scope) => mocks.realLocationScope(tx, scope))
    mocks.queryRaw.mockImplementation((query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('SELECT event."causationId"')) return [{ causationId: "event-accepted-1", count: 1 }]
      if (sql.includes('FROM "agent_events" AS event')) {
        if (!sql.includes('event."itemId"')) {
          const { itemId: _itemId, ...selectedColumns } = rows.event
          return [selectedColumns]
        }
        return [rows.event]
      }
      if (sql.includes('FROM "agent_events" AS accepted_event')) return [rows.facts]
      return []
    })

    const response = await GET(request() as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.projection.activeTurn.locationScope).toEqual({ confirmed: { locations: ["dublin"], status: "pending" } })
    expect(mocks.realLocationScope).toHaveBeenCalledTimes(1)
    expect(sqlText(mocks.queryRaw.mock.calls[0]?.[0])).toContain('event."itemId"')
    expect(JSON.stringify(body)).not.toMatch(/event-location-1|event-accepted-1|inputId|receiptSequence|rootTaskId/)
  })


  it.each([
    { length: "short", goal: shortObjective, additional: [], status: "in_progress" },
    { length: "long", goal: longObjective, additional: [], status: "in_progress" },
    { length: "at the UTF-8 limits", goal: "é".repeat(1_000), additional: ["é".repeat(256)], status: "waiting_for_dependency" },
  ])("reports verified adoption through the actual turns GET for a $length Objective", async ({ goal, additional, status }) => {
    const result = await readRevisedObjective(goal, additional, status)
    expect(result.reads).toEqual(["reconciliation", "current", "step", "agenda", "call", "proposal", "scout"])
    expect(result.locationScope).toEqual({ confirmed: { locations: ["dublin"], status: "adopted" }, appliedLocations: ["dublin"] })
  })

  const proofFaults: LocationProofFault[] = [
    "event Root", "item Root", "Scout Turn", "outbox", "call revision", "current revision", "Scout location",
    "oversized Goal", "oversized additional criterion", "duplicate historical pin",
  ]
  it.each(proofFaults)("keeps the confirmation pending when the %s fails the adoption proof", async fault => {
    const result = await readRevisedObjective(longObjective, [], "in_progress", fault)
    expect(result.reads).toEqual(fault.startsWith("oversized")
      ? ["reconciliation", "current"] : ["reconciliation", "current", "step", "agenda", "call", "proposal", "scout"])
    expect(result.locationScope).toEqual({ confirmed: { locations: ["dublin"], status: "pending" } })
  })

  it("reads the active Turn in the repeatable snapshot and does not reuse location scope when no Turn is active", async () => {
    mocks.turnFindFirst.mockResolvedValueOnce(null)
    mocks.locationScope.mockResolvedValueOnce({ confirmed: { locations: ["dublin"], status: "adopted" }, appliedLocations: ["dublin"] })
    const response = await GET(request() as never, params)
    const body = await response.json()
    expect(body.projection).toMatchObject({ activeTurnId: null, activeTurn: null })
    expect(mocks.turnFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.dbTurnFindFirst).not.toHaveBeenCalled()
    expect(mocks.locationScope).not.toHaveBeenCalled()
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  })
  it("hides location steering when the server feature flag is off", async () => {
    vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "0")
    mocks.turnFindFirst.mockResolvedValueOnce({
      ...turn("turn_2", 2, "in_progress"), executionMode: "canonical_task_graph", rootTaskId: "root_2",
      input: { intent: { kind: "objective_task_graph_execution", version: 1 } },
    })
    const response = await GET(request() as never, params)
    expect((await response.json()).projection.activeTurn).not.toHaveProperty("canSteerLocation")
  })

  it("omits a missing active goal without fabricating a substitute or dropping controls", async () => {
    mocks.turnFindMany.mockResolvedValueOnce([])
    mocks.turnFindFirst.mockResolvedValueOnce({ ...turn("turn_2", 2, "in_progress"), input: { content: [{ type: "text", text: "PRIVATE_CONTEXT" }] } })
    const response = await GET(request("?limit=1") as never, params)
    const body = await response.json()
    expect(body.projection.activeTurn).toEqual({ id: "turn_2", status: "in_progress", revision: 2 })
    expect(JSON.stringify(body)).not.toContain("Process agent task")
    expect(JSON.stringify(body)).not.toContain("PRIVATE_CONTEXT")
  })

  it("keeps a listed active Turn out of the objective projection when its goal is missing or malformed", async () => {
    const inputs = [
      { content: [{ type: "text", text: "PRIVATE_CONTEXT" }] },
      { goal: 42, content: [{ type: "text", text: "PRIVATE_CONTEXT" }] },
    ]
    for (const input of inputs) {
      const active = { ...turn("turn_2", 2, "in_progress"), input }
      mocks.turnFindMany.mockResolvedValueOnce([active])
      mocks.turnFindFirst.mockResolvedValueOnce(active)
      const response = await GET(request("?limit=1") as never, params)
      const body = await response.json()
      expect(body.turns).toMatchObject([{ id: "turn_2", goal: "Process agent task" }])
      expect(body.projection.activeTurn).toEqual({ id: "turn_2", status: "in_progress", revision: 2 })
      expect(JSON.stringify(body)).not.toContain("PRIVATE_CONTEXT")
    }
  })

  it("omits blank or malformed active goals", async () => {
    for (const goal of ["   ", 42, { value: "not a canonical goal" }]) {
      mocks.turnFindMany.mockResolvedValueOnce([])
      mocks.turnFindFirst.mockResolvedValueOnce({ ...turn("turn_2", 2, "in_progress"), input: { goal } })
      const response = await GET(request("?limit=1") as never, params)
      const body = await response.json()
      expect(body.projection.activeTurn).toEqual({ id: "turn_2", status: "in_progress", revision: 2 })
    }
  })

  it("returns 404 for a foreign session and does not read turn state", async () => {
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    const response = await GET(request() as never, params)
    expect(response.status).toBe(404)
    expect(mocks.turnFindMany).not.toHaveBeenCalled()
    expect(mocks.turnFindFirst).not.toHaveBeenCalled()
    expect(mocks.inputCount).not.toHaveBeenCalled()
    expect(mocks.rootFindMany).not.toHaveBeenCalled()
  })

  it("rejects invalid cursors before database access", async () => {
    const response = await GET(request("?cursor=invalid") as never, params)
    expect(response.status).toBe(400)
    expect(mocks.sessionFindFirst).not.toHaveBeenCalled()
  })
})
