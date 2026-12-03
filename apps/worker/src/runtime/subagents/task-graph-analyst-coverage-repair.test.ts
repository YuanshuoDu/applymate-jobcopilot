import type pg from "pg"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import { describe, expect, it, vi } from "vitest"
import { AGENT_STREAM_SCHEMA_VERSION, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { appendTaskGraphProposal, deriveTaskGraphReadModel, TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { checkTaskGraphTerminalVerification } from "../turns/turn-execution-completion-gate.js"
import { createCanonicalTurnCoordination } from "../canonical-turn-coordination.js"
import { StepContextBuilder } from "../context/step-context-builder.js"
import { createPgInputClaimStore, type InputClaimStore, type StepCheckpoint, type StoredAgentInput } from "../context/input-claim-store.js"
import { buildModelRequest } from "../turns/turn-engine-messages.js"
import type { TurnLease } from "../turns/lease.js"
import { prepareTaskGraphFinish } from "./pg-store-lifecycle.js"
import { createPgTaskGraphCommandPort } from "./pg-task-graph-command-port.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { createGraphTasks } from "./task-graph-pg-create.js"
import { loadTaskGraphDependencyResults } from "./task-graph-pg-dependency-context-loader.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./task-graph-final-summary-binding.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { currentTaskGraph, loadTaskGraph } from "./task-graph-pg-state.js"
import { verifyTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { parseTaskGraphSnapshot, taskGraphItemId, taskGraphProposalKey, taskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"

type Row = Record<string, unknown>
type Finding = Readonly<{ jobId: string; score: number; description?: string }>
type ReceiptRows = { items: Row[]; events: Row[] }
type Finished = Awaited<ReturnType<typeof prepareTaskGraphFinish>>

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const lease: TurnLease = { ...scope, ownerId: "worker", leaseVersion: 3, leaseStartedAt: new Date(0), leaseExpiresAt: new Date(2e12) }
const readScope = { ...scope, turnLeaseOwner: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
  parentLeaseOwner: lease.ownerId, parentAttemptCount: 1 }
const graphItemId = taskGraphItemId(scope.rootTaskId)
const a = "ca00000000000000000000001", b = "cb00000000000000000000001", shared = "cc00000000000000000000001"
const basePlanStep = "initial-plan-step", repairPlanStep = "repair-plan-step"
const objectiveStartInputId = "objective-start-follow-up"
const finding = (jobId: string, score = 8): Finding => ({ jobId, score })

function storedNode(key: string, templateId: "scout" | "analyst", verification: unknown, dependsOn: string[], repairOf?: Row) {
  return { key, taskId: key + "-task", templateId, goal: "Use scoped evidence", successCriteria: ["Verify the selected coverage"], dependsOn,
    depth: dependsOn.length ? 2 : 1, verificationDisposition: "typed", verification, ...(repairOf ? { repairOf } : {}) }
}

function evidenceResult(role: "scout" | "analyst", findings: readonly Finding[]) {
  const evidence = findings.map(({ jobId }) => ({ id: "model-" + jobId, kind: "job", ref: jobId, source: "greenhouse" }))
  return { schemaVersion: ROLE_RESULT_SCHEMA, role, status: "completed", evidence, summary: "Fixture evidence",
    ...(role === "scout" ? { candidates: findings.map(({ jobId }) => ({ jobId, source: "greenhouse", url: null, evidenceIds: ["model-" + jobId] })) }
      : { findings: findings.map(({ jobId, score }) => ({ jobId, score, evidenceIds: ["model-" + jobId] })) }) }
}

function envelope(structuredResult: unknown, toolCallCount: number) {
  return { status: "completed", finalItemId: null, finalText: "", stepCount: 1, toolCallCount, structuredResult }
}

function toolReceipts(taskId: string, finds: readonly Finding[]): ReceiptRows {
  const items: Row[] = [], events: Row[] = []
  for (const [ordinal, { jobId, description }] of finds.entries()) {
    const callId = taskId + "-call-" + ordinal, itemId = callId + "-item", stepId = callId + "-step"
    const owned = { ...scope, taskId, turnRootTaskId: scope.rootTaskId, stepId, joinedStepId: stepId,
      status: "completed", stepStatus: "completed", attempt: 1, ordinal }
    items.push({ ...owned, id: itemId, type: "tool_call", revision: 2,
      content: { toolCallId: callId, toolName: "jobs.get", toolVersion: "1", status: "completed", input: { jobId }, errorCode: null } },
    { ...owned, id: callId + "-result", type: "tool_result", revision: 1,
      content: { toolCallId: callId, output: { job: { id: jobId, source: "greenhouse", ...(description ? { description } : {}) } }, errorCode: null } })
    const event = { taskId, itemId, correlationId: callId, payload: { taskId, toolCallId: callId, toolName: "jobs.get" } }
    events.push({ ...event, id: itemId + "-start", sequence: 2 * ordinal + 1, type: "tool_call.started" },
      { ...event, id: itemId + "-finish", sequence: 2 * ordinal + 2, type: "tool_call.completed",
        payload: { ...event.payload, status: "completed", errorCode: null } })
  }
  return { items, events }
}

function makePlan(snapshot: TaskGraphSnapshot, revision: number, stepId: string, planned: readonly StoredTaskGraphNode[]) {
  const nodes = planned.map(node => ({ key: node.key, taskId: node.taskId,
    status: revision > 1 || node.templateId === "scout" ? "queued" : "waiting" }))
  const receipt = { status: "accepted", revision, nodes, readyTaskIds: nodes.filter(node => node.status === "queued").map(node => node.taskId) }
  return { id: "plan-event-" + revision, type: revision === 1 ? "item.started" : "item.delta", itemId: graphItemId, taskId: scope.rootTaskId,
    actor: "orchestrator", correlationId: scope.turnId, causationId: stepId, eventSequence: String(revision + 10),
    idempotencyKey: taskGraphProposalKey(scope.rootTaskId, revision - 1),
    payload: { kind: "proposal", fingerprint: "a".repeat(64), revision, receipt, ...(revision > 1 ? { content: snapshot } : {}),
      item: { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: graphItemId, sessionId: scope.sessionId, turnId: scope.turnId,
        taskId: scope.rootTaskId, stepId, type: "task_graph", revision, content: snapshot } } }
}

async function makeFixture(overlap = false) {
  const cohortA = [finding(a), ...(overlap ? [finding(shared)] : [finding("ca00000000000000000000002")]),
    finding("ca00000000000000000000003"), finding("ca00000000000000000000004")]
  const cohortB = [finding(b), ...(overlap ? [finding(shared)] : [finding("cb00000000000000000000002")]),
    finding("cb00000000000000000000003"), finding("cb00000000000000000000004")]
  const originalFindings = overlap ? [finding(a), { ...finding(shared), description: "Original witnessed job description" }] : [finding(a)]
  const scoutContract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
    criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 4 } }] } as const
  const coverage = { id: "each-scout", check: { kind: "findings_cover_each_scout_candidates_gte",
    dependencyNodeKeys: ["scout-a", "scout-b"], minimumPercent: overlap ? 50 : 25 } }
  const analystContract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [coverage,
    { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] }
  const sources = ["scout-a", "scout-b"]
  const initial = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    ...sources.map(key => storedNode(key, "scout", scoutContract, [])),
    storedNode("analysis", "analyst", analystContract, sources),
  ] })
  const repair = storedNode("repair", "analyst", { ...analystContract, criteria: [coverage] }, sources,
    { graphRootTaskId: scope.rootTaskId, nodeKey: "analysis", taskId: "analysis-task", criterionIds: ["each-scout"] })
  let snapshot = parseTaskGraphSnapshot({ ...initial, nodes: [...initial.nodes, repair] })
  let revision = 5
  const plans = [makePlan(initial, 1, basePlanStep, initial.nodes), makePlan(snapshot, revision, repairPlanStep, snapshot.nodes.slice(-1))]
  const lifecycle: Row[] = []
  const tasks = new Map<string, Row>(), receipts = new Map<string, ReceiptRows>()
  const dispatchedTaskIds: string[] = []
  const parent = { ...scope, id: scope.rootTaskId, parentTaskId: null, path: "/root", depth: 0, status: "running",
    goal: "Verified planning fixture", successCriteria: [], allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
    modelProfileSnapshot: {}, toolPolicySnapshot: {},
    budgetSnapshot: { subagentPolicy: { maxAttempts: 2, maxConcurrency: 4, maxDepth: 4, maxFanOut: 2 } } }
  const changes = { laterInput: undefined as { status: "accepted" | "consumed"; sequence: bigint } | undefined,
    priorCursor: "3", ownerMismatch: false, intentPresent: true, turnInputDigest: "b".repeat(64),
    originalPlanIdentity: "plan-event-1", priorConsumedIds: [] as string[], repairConsumedIds: [] as string[],
    objectiveInput: undefined as StoredAgentInput | undefined, objectiveAcceptance: "objective-start-accepted-event" }
  const rows = (items: Row[]) => ({ rows: items, rowCount: items.length })
  const empty = rows([])
  const client = { release: vi.fn(), query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return empty
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"') || sql.startsWith('SELECT session."id" FROM "agent_sessions"')) {
      expect(values.slice(0, 2)).toEqual([scope.sessionId, scope.userId])
      return rows([{ id: scope.sessionId }])
    }
    if (sql.startsWith('SELECT "id" FROM "agent_turns"') || sql.startsWith('SELECT turn."id" FROM "agent_turns"')) {
      expect(values.slice(0, 2)).toEqual([scope.turnId, scope.sessionId])
      return rows([{ id: scope.turnId }])
    }
    if (sql.startsWith('SELECT task.*, session."userId"')) {
      const task = values[0] === parent.id ? parent : tasks.get(String(values[0]))
      return task ? rows([task]) : empty
    }
    if (sql.startsWith("WITH wall_clock AS MATERIALIZED")) return rows([{ turnLeaseValid: true, parentLeaseValid: true }])
    if (sql.startsWith('SELECT root."id", root."turnId", root."status"')) {
      expect(values).toEqual([scope.rootTaskId, scope.sessionId])
      return rows([parent])
    }
    if (sql.startsWith('SELECT "id", "rootTaskId", "parentTaskId", "path"') || sql.startsWith('SELECT "rootTaskId", "turnId" FROM "sub_agent_tasks"')) return rows([parent])
    if (sql.startsWith('SELECT COUNT(*)::int AS "count"')) return rows([{ count: 0 }])
    if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) {
      const [id, sessionId, turnId, rootTaskId, parentTaskId, path, depth, role, taskType, goal, constraints, successCriteria,
        allowedActions, context, expectedOutputSchema, modelProfileSnapshot, toolPolicySnapshot, budgetSnapshot, maxAttempts] = values
      expect({ sessionId, turnId, rootTaskId, parentTaskId }).toEqual({ sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId })
      const json = (value: unknown) => JSON.parse(String(value)) as unknown
      tasks.set(String(id), { ...scope, id, path, depth, role, taskType, goal, status: "queued", result: null, failureReason: null, attemptCount: 0, maxAttempts,
        constraints: json(constraints), successCriteria: json(successCriteria), allowedActions: json(allowedActions), context: json(context),
        expectedOutputSchema: json(expectedOutputSchema), modelProfileSnapshot: json(modelProfileSnapshot),
        toolPolicySnapshot: json(toolPolicySnapshot), budgetSnapshot: json(budgetSnapshot) })
      return rows([{ id }])
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"') && sql.includes("'agent.subagent.dispatch'")) {
      const { taskId } = JSON.parse(String(values[3])) as { taskId: string }
      dispatchedTaskIds.push(taskId)
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('AS "turnInputDigest"')) {
      expect(values.slice(0, 7)).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, graphItemId,
        revision, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
      if (changes.ownerMismatch || !changes.intentPresent) return empty
      const selected: { key: string; taskId: string }[] = JSON.parse(String(values[7]))
      return rows([...plans].reverse().filter(plan => plan.payload.receipt.nodes.some(node =>
        selected.some(selector => selector.key === node.key && selector.taskId === node.taskId))).map(plan => ({ ...plan,
        id: plan.causationId === basePlanStep ? changes.originalPlanIdentity : plan.id,
        inputCursor: plan.causationId === basePlanStep ? changes.priorCursor : "3",
        stepOrdinal: plan.causationId === basePlanStep ? 0 : 1,
        consumedInputIds: plan.causationId === basePlanStep ? changes.priorConsumedIds : changes.repairConsumedIds,
        newerInput: changes.laterInput !== undefined && (changes.laterInput.status === "accepted"
          || changes.laterInput.sequence > BigInt(plan.causationId === basePlanStep ? changes.priorCursor : "3")),
        turnInputDigest: changes.turnInputDigest })))
    }
    if (sql.includes('AS "rootInputId"')) {
      expect(values.slice(1, 7)).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "3",
        JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
      const input = changes.objectiveInput
      if (!input || input.id !== values[0] || input.userId !== scope.userId || input.targetTurnId !== scope.turnId
        || input.sessionId !== scope.sessionId || input.delivery !== "follow_up" || input.status !== "consumed"
        || !input.consumedAt || input.consumedByStepId !== basePlanStep
        || input.acceptedSequence < 1n || input.acceptedSequence > BigInt(String(values[5])) || !changes.objectiveAcceptance) return empty
      return rows([{ rootInputId: input.id, originStepId: input.consumedByStepId, acceptedSequence: input.acceptedSequence.toString(),
        acceptedEventId: changes.objectiveAcceptance, clientMessageId: input.clientMessageId, acceptedClientMessageId: input.clientMessageId }])
    }
    if (sql.startsWith("WITH current_candidates AS MATERIALIZED")) {
      const current = new Set(values[0] as string[])
      return rows([basePlanStep, repairPlanStep].filter(id => current.has(id)).map(id => ({
        ...scope, id, taskId: scope.rootTaskId, turnUserId: scope.userId, attempt: 1, checkpointInputsValid: true,
        inputThroughSequence: id === basePlanStep ? changes.priorCursor : "3", sessionEventSequence: "20",
        consumedInputIds: id === basePlanStep ? changes.priorConsumedIds : changes.repairConsumedIds,
      })))
    }
    if (sql.startsWith('SELECT item."id", item."revision", item."content"')) {
      return rows([{ id: graphItemId, revision, content: snapshot, turnSource: "user", turnExecutionMode: "canonical_task_graph" }])
    }
    if (sql.startsWith('SELECT task."id", task."status"') && Array.isArray(values[0])) {
      return rows(values[0].flatMap(id => tasks.has(String(id)) ? [tasks.get(String(id))!] : []))
    }
    if (sql.startsWith('SELECT task."turnId", task."rootTaskId"') || sql.startsWith('SELECT target."id", target."status"')) {
      const task = tasks.get(String(values[0]))
      return task ? rows([task]) : empty
    }
    if (sql.startsWith('SELECT event."type", event."itemId"')) {
      return rows(sql.includes("IN ('proposal', 'native_command')") ? plans : [...plans, ...lifecycle])
    }
    if (sql.includes('AS "eligible", plan.*')) {
      const selector = JSON.parse(String(values[6]))[0]
      return rows(plans.filter(plan => plan.payload.receipt.nodes.some(node => node.key === selector.key && node.taskId === selector.taskId))
        .map(plan => ({ ...plan, eligible: true })))
    }
    if (sql.startsWith("WITH marks AS") || sql.includes('AS "published"') || sql.startsWith('SELECT 1 FROM "agent_events"')
      || sql.includes('COUNT(item."id")') || sql.includes('WITH task_attempt_steps AS')) return empty
    if (sql.startsWith('SELECT task."id", task."sessionId"')) {
      const task = tasks.get(String(values[0]))
      return task ? rows([task]) : empty
    }
    if (sql.startsWith('SELECT item."id", item."sessionId"')) {
      return rows((receipts.get(String(values[0]))?.items ?? []).filter(receipt => receipt.attempt === values[6]))
    }
    if (sql.startsWith('SELECT event."id"') && Array.isArray(values[3])) {
      const ids = new Set(values[3])
      return rows([...receipts.values()].flatMap(source => source.events.filter(event => ids.has(event.itemId))))
    }
    if (sql.includes('FROM "agent_turns"') && sql.includes('session."status"')) {
      return rows([{ id: scope.turnId, status: "in_progress", sessionStatus: "running", turnStatus: "in_progress", userId: scope.userId }])
    }
    throw new Error("Unexpected coverage repair fixture query: " + sql.slice(0, 100))
  }) } as unknown as pg.PoolClient
  const fixtureNode = (key: string) => snapshot.nodes.find(node => node.key === key)!
  function setTask(node: StoredTaskGraphNode, status: string, observed: readonly Finding[]) {
    const role = node.templateId === "scout" ? "scout" : "analyst", template = TASK_GRAPH_TEMPLATES[role]
    const row = { ...scope, id: node.taskId, turnRootTaskId: scope.rootTaskId,
      role, taskType: template.taskType, status, failureReason: null, attemptCount: 1, result: null,
      allowedActions: template.allowedActions, expectedOutputSchema: template.expectedOutputSchema, context: {} } as Row
    receipts.set(node.taskId, toolReceipts(node.taskId, observed))
    tasks.set(node.taskId, row)
    return row
  }
  for (const [index, node] of initial.nodes.entries()) {
    const findings = [cohortA, cohortB, originalFindings][index]!
    const task = setTask(node, "running", findings)
    const role = node.templateId === "scout" ? "scout" : "analyst"
    const proof = role === "analyst" ? await verifyCompletedScoutDependencies(client, scope, snapshot, node) : undefined
    const verified = await verifyTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: node.taskId, attemptCount: 1 }, snapshot, node,
      structuredResult: evidenceResult(role, findings), dependencies: proof?.projections })
    expect(verified.report.status).toBe(role === "scout" ? "passed" : "failed")
    expect(verified.projection).toBeDefined()
    task.status = role === "scout" ? "completed" : "failed"
    task.failureReason = role === "scout" ? null : "task_graph_verification_failed"
    task.result = { ...envelope(verified.structuredResult, findings.length), taskGraphVerificationReport: verified.report }
  }

  const repairId = fixtureNode("repair").taskId, originalId = fixtureNode("analysis").taskId
  function persist(outcome: Finished) {
    const task = tasks.get(repairId)!
    task.status = outcome.status
    task.failureReason = outcome.failureReason ?? null
    task.result = outcome.result
    const graph = outcome.graph
    if (!graph || "blocked" in graph) throw new Error("Fixture finish did not bind the child graph")
    revision = graph.state.revision
    lifecycle.push({ type: "task_graph.lifecycle", itemId: graphItemId, taskId: repairId,
      payload: { kind: "lifecycle", revision, event: graph.event, item: { schemaVersion: AGENT_STREAM_SCHEMA_VERSION,
        id: graphItemId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, type: "task_graph", revision, content: snapshot } } })
  }
  async function finish(finds: readonly Finding[], observed = finds) {
    setTask(fixtureNode("repair"), "running", observed)
    return prepareTaskGraphFinish(client, { taskId: repairId, sessionId: scope.sessionId, attemptCount: 1, ownerId: "child-worker",
      status: "completed", retry: false, taskRole: "analyst", taskType: "job_analysis",
      result: envelope(evidenceResult("analyst", finds), observed.length) })
  }
  function dropCompletion(taskId: string) {
    const source = receipts.get(taskId)!
    source.events = source.events.filter(event => event.type !== "tool_call.completed")
  }
  function replacePlan() {
    const replacement = { ...fixtureNode("scout-a"), taskId: "replacement-scout-a-task" }
    snapshot = parseTaskGraphSnapshot({ ...snapshot, nodes: snapshot.nodes.map(node => node.key === replacement.key ? replacement : node) })
    const node = fixtureNode("scout-a")
    setTask(node, "queued", [])
    plans.push(makePlan(snapshot, ++revision, "replacement-step", [node]))
  }
  async function appendDownstream() {
    const loaded = await loadTaskGraph(client, scope)
    if (!loaded.state) throw new Error("Missing current graph")
    const appended = appendTaskGraphProposal(loaded.state, { expectedRevision: revision, nodes: [{
      key: "next-analysis", templateId: "analyst", goal: "Continue from the repaired Analyst",
      successCriteria: ["Use the complete verified findings"], dependsOn: ["analysis"],
      verification: { ...analystContract, criteria: analystContract.criteria.slice(1) },
    }] }, { registeredTemplateIds: new Set(["scout", "analyst"]), maxDepth: TASK_GRAPH_LIMITS.maxDepth, maxNodes: TASK_GRAPH_LIMITS.maxNodes })
    if (!appended.ok) throw new Error(appended.error.code)
    const ids = new Map([...snapshot.nodes.map(item => [item.key, item.taskId] as const), ["next-analysis", "next-analysis-task"]])
    snapshot = taskGraphSnapshot(appended.state, ids)
    revision = appended.state.revision
    const node = fixtureNode("next-analysis")
    setTask(node, "queued", [])
    plans.push(makePlan(snapshot, revision, "unrelated-append-step", [node]))
    return loadTaskGraphDependencyResults(client, scope, ["analysis"], snapshot.nodes, loaded.state.unavailableResultNodeKeys)
  }
  async function planNext(dependencies: string[]) {
    const graph = await loadTaskGraph(client, scope)
    if (!graph.state || !graph.snapshot) throw new Error("Fixture graph unavailable")
    return createGraphTasks(client, { scope: { ...readScope, stepId: "fresh-plan-step" },
      templates: { scout: TASK_GRAPH_TEMPLATES.scout, analyst: TASK_GRAPH_TEMPLATES.analyst },
      proposal: { expectedRevision: graph.state.revision, nodes: [{ key: "fresh-scout", templateId: "scout", goal: "Search the updated scope",
        successCriteria: ["Verify four candidates"], dependsOn: dependencies, verification: scoutContract }] },
    }, parent, graph.state, new Map(graph.snapshot.nodes.map(node => [node.key, node.taskId])))
  }
  return { client, changes, tasks, receipts, finish, persist, dropCompletion, replacePlan, appendDownstream, repairId, originalId,
    planNext, dispatchedTaskIds,
    port: createPgTaskGraphCommandPort({ connect: async () => client } as unknown as Pick<pg.Pool, "connect">),
    gate: () => checkTaskGraphTerminalVerification(client, lease, scope.rootTaskId, false, true) }
}

function storedResult(result: unknown) {
  return result as { structuredResult: { findings: Finding[] }; taskGraphVerificationReport: { evidenceDigest: string; resultDigest: string };
    taskGraphRepairReceipt?: { evidenceDigest: string; criterionIds: string[] } }
}

async function objectiveStartPlanCheckpoints(): Promise<readonly [StepCheckpoint, StepCheckpoint, StoredAgentInput]> {
  const now = new Date(1)
  let input: StoredAgentInput = { ...scope, id: objectiveStartInputId, targetTurnId: scope.turnId, clientMessageId: "objective-start",
    delivery: "follow_up", status: "accepted", content: [{ type: "text", text: "Verify both Scout groups" }],
    acceptedSequence: 3n, consumedByStepId: null, consumedAt: null, createdAt: now }
  const checkpoints = new Map<string, StepCheckpoint>([[basePlanStep, { inputThroughSequence: 0n, consumedInputIds: [] }]])
  const client = { release: () => undefined, async query(sql: string, values: readonly unknown[] = []) {
    const rows = (items: readonly unknown[]) => ({ rows: items, rowCount: items.length })
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT set_config")) return rows([])
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return rows([{ id: scope.sessionId }])
    if (sql.startsWith('SELECT turn."id"') && sql.includes("FOR UPDATE")) return rows([{ id: scope.turnId }])
    if (sql.startsWith('SELECT "inputThroughSequence", "consumedInputIds"')) return rows([checkpoints.get(String(values[0]))])
    if (sql.startsWith("WITH candidates AS")) {
      if (values[6] !== input.id || input.status !== "accepted") return rows([])
      input = { ...input, status: "consumed", consumedByStepId: String(values[4]), consumedAt: now }
      return rows([input])
    }
    if (sql.startsWith('UPDATE "agent_steps"')) {
      checkpoints.set(String(values[2]), { inputThroughSequence: BigInt(String(values[0])), consumedInputIds: JSON.parse(String(values[1])) as string[] })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_inputs"') && sql.includes('FOR SHARE')) return rows(values[3] === input.id ? [input] : [])
    if (sql.includes('FROM "agent_inputs"') && sql.includes('FOR UPDATE')) return rows([])
    throw new Error("Unexpected Objective start checkpoint query")
  } }
  const store = createPgInputClaimStore({ connect: async () => client } as unknown as Pick<pg.Pool, "connect">, scope)
  const builder = new StepContextBuilder(store)
  const request = { ...scope, scope, taskId: scope.rootTaskId, now,
    snapshot: { system: [], profile: [], toolObservations: [], businessRefs: [], steerHistory: [] } }
  await builder.build({ ...request, stepId: basePlanStep, rootInputId: input.id })
  const initial = checkpoints.get(basePlanStep)!
  // A new Root Step carries the cursor from the previous Step while recording its own consumed input IDs.
  checkpoints.set(repairPlanStep, { inputThroughSequence: initial.inputThroughSequence, consumedInputIds: [] })
  await builder.build({ ...request, stepId: repairPlanStep })
  return [initial, checkpoints.get(repairPlanStep)!, input]
}

describe("canonical Analyst coverage repair finish and readback", () => {
  it("uses the same owned Objective-start follow-up across the first plan and later repair Step", async () => {
    const [initial, repair, objectiveInput] = await objectiveStartPlanCheckpoints()
    expect(initial).toEqual({ inputThroughSequence: 3n, consumedInputIds: [objectiveStartInputId] })
    expect(repair).toEqual({ inputThroughSequence: 3n, consumedInputIds: [] })
    const fixture = await makeFixture()
    fixture.changes.objectiveInput = objectiveInput
    fixture.changes.priorConsumedIds = [...initial.consumedInputIds]
    fixture.changes.repairConsumedIds = [...repair.consumedInputIds]
    const outcome = await fixture.finish([finding(b)])
    expect(outcome.status).toBe("completed")
    fixture.persist(outcome)
    expect((await fixture.gate()).ok).toBe(true)
    fixture.changes.laterInput = { status: "consumed", sequence: 10n }
    const historical = await loadTaskGraph(fixture.client, scope)
    expect(historical.state?.unavailableResultNodeKeys).toEqual(new Set(["analysis", "repair"]))
    fixture.changes.objectiveAcceptance = "unmatched-accepted-event"
    expect((await fixture.gate()).ok).toBe(false)
  })

  it.each(["wrong input at the same cursor", "missing acceptance", "wrong Step", "later steer"] as const)(
    "does not grant inherited follow-up authority with %s", async defect => {
      const [initial, repair, objectiveInput] = await objectiveStartPlanCheckpoints()
      const { changes, finish } = await makeFixture()
      changes.objectiveInput = defect === "wrong Step" ? { ...objectiveInput, consumedByStepId: "another-step" } : objectiveInput
      changes.priorConsumedIds = defect === "wrong input at the same cursor" ? ["another-input"] : [...initial.consumedInputIds]
      changes.repairConsumedIds = [...repair.consumedInputIds]
      if (defect === "missing acceptance") changes.objectiveAcceptance = ""
      if (defect === "later steer") changes.laterInput = { status: "accepted", sequence: 10n }
      const outcome = await finish([finding(b)])
      expect(outcome.status).toBe("failed")
      expect(storedResult(outcome.result).taskGraphRepairReceipt).toBeUndefined()
    },
  )

  it("uses only the repair's B receipts, then independently binds the original A and the delta at final readback", async () => {
    const fixture = await makeFixture()
    const originalBefore = structuredClone(fixture.tasks.get(fixture.originalId))
    const sourceBefore = structuredClone(fixture.receipts.get(fixture.originalId))
    const outcome = await fixture.finish([finding(b)])
    const result = storedResult(outcome.result)
    expect(outcome).toMatchObject({ status: "completed", reconcileDependents: true })
    expect(result.structuredResult.findings.map(item => item.jobId)).toEqual([b])
    expect(result.taskGraphRepairReceipt).toMatchObject({ criterionIds: ["each-scout"], evidenceDigest: result.taskGraphVerificationReport.evidenceDigest })
    fixture.persist(outcome)
    const completion = await fixture.gate()
    expect(completion.ok).toBe(true)
    if (!completion.ok) throw new Error("Missing final proof")
    expect(completion[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.summary.analyzedJobs.map(item => item.jobId)).toEqual([a, b])
    const newLeaseScope = { ...scope, turnLeaseOwner: "new-root-lease", turnLeaseVersion: 23 }
    const rebound = await loadTaskGraph(fixture.client, newLeaseScope)
    expect(rebound.state?.repairSatisfiedNodeKeys).toEqual(["analysis"])
    expect(fixture.tasks.get(fixture.originalId)).toEqual(originalBefore)
    expect(fixture.receipts.get(fixture.originalId)).toEqual(sourceBefore)
  })

  it("coalesces overlapping findings, while keeping each Job unique and refusing incompatible findings", async () => {
    const fixture = await makeFixture(true)
    const conflict = await fixture.finish([finding(shared, 7), finding(b)])
    expect(conflict.status).toBe("failed")
    expect(storedResult(conflict.result).taskGraphRepairReceipt).toBeUndefined()
    const descriptionConflict = await fixture.finish([
      { ...finding(shared), description: "Different witnessed job description" }, finding(b),
    ])
    expect(descriptionConflict.status).toBe("failed")
    expect(storedResult(descriptionConflict.result).taskGraphRepairReceipt).toBeUndefined()
    const duplicateOnly = await fixture.finish([finding(shared)])
    expect(duplicateOnly.status).toBe("failed")
    expect(storedResult(duplicateOnly.result).taskGraphRepairReceipt).toBeUndefined()
    const outcome = await fixture.finish([finding(shared), finding(b)])
    expect(outcome.status).toBe("completed")
    fixture.persist(outcome)
    const completion = await fixture.gate()
    expect(completion.ok).toBe(true)
    if (!completion.ok) throw new Error("Missing final proof")
    expect(completion[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.summary.analyzedJobs.map(item => item.jobId)).toEqual([a, b, shared])
  })

  it("keeps the original repair readable after a same-input downstream append", async () => {
    const fixture = await makeFixture()
    fixture.changes.priorConsumedIds = ["confirmed-b", "confirmed-a"]
    fixture.changes.repairConsumedIds = ["confirmed-a", "confirmed-b"]
    const outcome = await fixture.finish([finding(b)])
    expect(outcome.status).toBe("completed")
    fixture.persist(outcome)
    const [dependency] = await fixture.appendDownstream()
    expect(dependency).toMatchObject({ status: "completed", repairComposite: true })
    expect(storedResult(dependency?.result).structuredResult.findings.map(item => item.jobId)).toEqual([a, b])
    const reopened = await loadTaskGraph(fixture.client, scope)
    expect(reopened.state?.repairSatisfiedNodeKeys).toEqual(["analysis"])
    expect(reopened.snapshot?.nodes.map(node => node.key)).toContain("next-analysis")
  })

  it.each(["accepted", "consumed"] as const)("keeps the graph readable after later %s input without making its repair usable", async status => {
    const fixture = await makeFixture()
    const outcome = await fixture.finish([finding(b)])
    expect(outcome.status).toBe("completed")
    fixture.persist(outcome)
    await fixture.appendDownstream()
    const recorded = structuredClone([...fixture.tasks])
    fixture.changes.laterInput = { status, sequence: 10n }
    const graph = await loadTaskGraph(fixture.client, scope)
    const { current } = await fixture.port.readCurrentForPlanning!(readScope)
    expect(current.revision).toBe(graph.item?.revision)
    expect(current.nodes.find(node => node.key === "repair")).toMatchObject({ status: "completed", resultSummary: null })
    expect(current.nodes.find(node => node.key === "repair")?.verificationReport).toBeUndefined()
    expect(current.nodes.find(node => node.key === "repair")?.repairReceipt).toBeUndefined()
    expect(current.planningFacts).toBeUndefined()
    expect(graph.state?.repairSatisfiedNodeKeys).toEqual([])
    expect(graph.state?.unavailableResultNodeKeys).toEqual(new Set(["analysis", "repair", "next-analysis"]))
    expect(deriveTaskGraphReadModel(graph.state!).find(node => node.key === "next-analysis")?.readiness).toBe("blocked_dependency")
    const dependencies = await loadTaskGraphDependencyResults(fixture.client, scope, ["analysis", "repair", "scout-a"],
      graph.snapshot!.nodes, graph.state?.unavailableResultNodeKeys)
    expect(dependencies.map(dependency => dependency.key)).toEqual(["scout-a"])
    expect(await fixture.gate()).toMatchObject({ ok: false, feedback: expect.stringContaining("issue=result_applicability") })
    expect([...fixture.tasks]).toEqual(recorded)
    expect(currentTaskGraph(graph).nodes.find(node => node.key === "analysis")?.status).toBe("failed")

    fixture.dropCompletion(fixture.repairId)
    await expect(loadTaskGraph(fixture.client, scope)).rejects.toThrow("task_graph_verification_report_invalid")
  })

  it("schedules independent work on the same Root and rejects plans that use either historical result", async () => {
    const fixture = await makeFixture()
    const outcome = await fixture.finish([finding(b)])
    fixture.persist(outcome)
    fixture.changes.laterInput = { status: "consumed", sequence: 10n }
    for (const key of ["analysis", "repair"]) {
      await expect(fixture.planNext([key])).rejects.toThrow("task_graph_dependency_blocked")
    }
    expect(fixture.dispatchedTaskIds).toEqual([])
    const planned = await fixture.planNext([])
    expect(planned.created).toMatchObject([{ key: "fresh-scout", status: "queued" }])
    expect(fixture.dispatchedTaskIds).toEqual(planned.readyTaskIds)
    expect(fixture.tasks.get(planned.readyTaskIds[0]!)).toMatchObject({ rootTaskId: scope.rootTaskId, turnId: scope.turnId, context: {} })
  })

  it("removes historical Wait evidence from the actual current Root graph refresh", async () => {
    const fixture = await makeFixture()
    fixture.persist(await fixture.finish([finding(b)]))
    fixture.changes.laterInput = { status: "accepted", sequence: 10n }
    const coordination = createCanonicalTurnCoordination({ enabled: true, commandPort: fixture.port, lease })
    coordination.bindRoot({ id: scope.rootTaskId, attemptCount: 1 })
    const repair = { taskId: fixture.repairId, status: "completed", result: "old-result", repairReceipt: "old-receipt" }
    const scout = { taskId: "scout-a-task", status: "completed", result: "available-scout-result" }
    const input = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{ id: "tool-result:prior-wait",
      content: { toolName: "agent.wait", status: "completed", output: { status: "ready", tasks: [repair, scout], aggregate: "old-aggregate" } } }] }
    const refreshed = await coordination.refresh(input)
    expect(refreshed.toolObservations[0]).toMatchObject({ content: { output: { status: "ready",
      tasks: [{ taskId: repair.taskId, status: "completed", result: null }, scout] } } })
    const context = JSON.stringify(refreshed)
    expect(context).not.toContain("old-receipt")
    expect(context).not.toContain("old-result")
    expect(context).not.toContain("old-aggregate")
    expect(JSON.stringify(input)).toContain("old-result")
  })

  it("omits a still-current repair and its Wait when later steering is claimed after the graph refresh", async () => {
    const fixture = await makeFixture()
    const outcome = await fixture.finish([finding(b)])
    fixture.persist(outcome)
    const digest = storedResult(outcome.result).taskGraphVerificationReport.evidenceDigest
    const coordination = createCanonicalTurnCoordination({ enabled: true, commandPort: fixture.port, lease })
    coordination.bindRoot({ id: scope.rootTaskId, attemptCount: 1 })
    const snapshot = await coordination.refresh({ system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [{
      id: "tool-result:prior-wait", content: { toolName: "agent.wait", status: "completed", output: { status: "ready", tasks: [
        { taskId: fixture.repairId, status: "completed", result: "OLD_REPAIR_WAIT", verificationReport: { evidenceDigest: digest } },
        { taskId: "scout-a-task", status: "completed", result: "UNAFFECTED_SCOUT_WAIT" },
      ] } },
    }] })
    expect(JSON.stringify(snapshot)).toContain(digest)
    expect(JSON.stringify(snapshot)).not.toContain("inputThroughSequenceByTaskId")
    const stepId = "next-model-step", now = new Date(1)
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: false } } as unknown as ModelAdapter
    const input: StoredAgentInput = { ...scope, id: "late-steer", targetTurnId: scope.turnId, clientMessageId: "late-steer",
      acceptedSequence: 10n, delivery: "steer", status: "accepted", consumedByStepId: null, consumedAt: null, createdAt: now,
      content: [{ type: "text", text: "NEW_USER_STEER" }] }
    async function modelContext(inputs: readonly StoredAgentInput[]) {
      const store: InputClaimStore = { scope, async withTransaction(work) { return work({
        getCheckpoint: async () => ({ inputThroughSequence: 0n, consumedInputIds: [] }),
        claimInputs: async () => ({
          inputs: inputs.map(item => ({ ...item, status: "consumed", consumedByStepId: stepId, consumedAt: now })),
          newlyClaimedInputIds: inputs.map(item => item.id),
        }),
        persistCheckpoint: async () => undefined,
      }) } }
      const context = await new StepContextBuilder(store).build({ scope, sessionId: scope.sessionId, turnId: scope.turnId,
        taskId: scope.rootTaskId, stepId, now, snapshot })
      const request = buildModelRequest({ context, model, tools: [], ...scope, taskId: scope.rootTaskId, stepId, signal: new AbortController().signal })
      return { context, request: JSON.stringify(request.messages) }
    }

    expect((await modelContext([{ ...input, acceptedSequence: 3n }])).request).toContain(digest)
    const claimed = await modelContext([input])
    expect(claimed.context).toMatchObject({ inputThroughSequence: 10n, consumedInputIds: ["late-steer"] })
    expect(claimed.request).toContain("NEW_USER_STEER")
    expect(claimed.request).toContain("UNAFFECTED_SCOUT_WAIT")
    expect(claimed.request).not.toContain(digest)
    expect(claimed.request).not.toContain("OLD_REPAIR_WAIT")
    expect(claimed.context.canonicalJson).not.toContain("inputThroughSequenceByTaskId")
  })

  it.each(["original receipt", "scout receipt", "repair receipt", "copied finding", "changed input", "stale source step", "wrong owner",
    "different consumed inputs at the same cursor", "ordinary intent missing", "replacement plan"] as const)(
    "leaves the repair unresolved after %s at finish", async failure => {
      const fixture = await makeFixture()
      if (failure === "original receipt") fixture.dropCompletion(fixture.originalId)
      if (failure === "scout receipt") fixture.dropCompletion("scout-a-task")
      if (failure === "changed input") fixture.changes.laterInput = { status: "accepted", sequence: 10n }
      if (failure === "stale source step") fixture.changes.priorCursor = "2"
      if (failure === "different consumed inputs at the same cursor") fixture.changes.priorConsumedIds = ["another-input"]
      if (failure === "wrong owner") fixture.changes.ownerMismatch = true
      if (failure === "ordinary intent missing") fixture.changes.intentPresent = false
      if (failure === "replacement plan") fixture.replacePlan()
      const finds = failure === "copied finding" ? [finding(a), finding(b)] : [finding(b)]
      const observed = failure === "repair receipt" ? [] : [finding(b)]
      const outcome = await fixture.finish(finds, observed)
      expect(outcome.status).toBe("failed")
      expect(storedResult(outcome.result).taskGraphRepairReceipt).toBeUndefined()
    },
  )

  it.each(["original receipt", "scout receipt", "repair receipt", "same-shaped false digest", "changed intent value",
    "different consumed inputs at the same cursor", "replacement plan", "original plan identity", "attempt drift"] as const)(
    "denies final readback after %s", async failure => {
      const fixture = await makeFixture()
      const outcome = await fixture.finish([finding(b)])
      expect(outcome.status).toBe("completed")
      fixture.persist(outcome)
      expect((await fixture.gate()).ok).toBe(true)
      if (failure === "original receipt") fixture.dropCompletion(fixture.originalId)
      if (failure === "scout receipt") fixture.dropCompletion("scout-a-task")
      if (failure === "repair receipt") fixture.dropCompletion(fixture.repairId)
      if (failure === "changed intent value") fixture.changes.turnInputDigest = "d".repeat(64)
      if (failure === "different consumed inputs at the same cursor") fixture.changes.priorConsumedIds = ["another-input"]
      if (failure === "replacement plan") fixture.replacePlan()
      if (failure === "original plan identity") fixture.changes.originalPlanIdentity = "different-plan-event"
      if (failure === "attempt drift") fixture.tasks.get(fixture.repairId)!.attemptCount = 2
      if (failure === "same-shaped false digest") {
        const result = storedResult(fixture.tasks.get(fixture.repairId)!.result)
        result.taskGraphVerificationReport.evidenceDigest = "d".repeat(64)
        result.taskGraphRepairReceipt!.evidenceDigest = "d".repeat(64)
      }
      await expect(loadTaskGraph(fixture.client, scope)).rejects.toThrow("task_graph_verification_report_invalid")
      expect((await fixture.gate()).ok).toBe(false)
    },
  )

  it("keeps a standalone full result and its existing repair receipt readable with no composite lookup", async () => {
    const fixture = await makeFixture()
    fixture.changes.ownerMismatch = true
    const outcome = await fixture.finish([finding(a), finding(b)])
    expect(outcome.status).toBe("completed")
    fixture.persist(outcome)
    expect((await fixture.gate()).ok).toBe(true)
    expect(vi.mocked(fixture.client.query).mock.calls.some(([sql]) => typeof sql === "string" && sql.includes('AS "turnInputDigest"'))).toBe(false)
  })
})
