import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { AGENT_STREAM_SCHEMA_VERSION, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
  OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
  TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA, formatObjectiveLocationSteerMessage } from "@jobcopilot/agent-protocol"
import { appendTaskGraphProposal, reduceTaskGraphEvent, TASK_GRAPH_LIMITS, type TaskGraphEvent } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { taskGraphFinalSummaryCopiesMatch } from "../finalizer.js"
import { checkTaskGraphTerminalVerification } from "../turns/turn-execution-completion-gate.js"
import type { TurnLease } from "../turns/lease.js"
import { prepareTaskGraphFinish } from "./pg-store-lifecycle.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { buildTaskGraphFinalSummaryBinding, sameTaskGraphFinalSummaryBinding, TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./task-graph-final-summary-binding.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { verifyTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { writeTaskLifecycleReceipt } from "./task-graph-pg-events.js"
import { parseTaskGraphSnapshot, taskGraphItemId, taskGraphLifecycleKey, taskGraphProposalKey, taskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"

import { taskGraphState } from "./task-graph-snapshot.js"
import { taskGraphCompletionApplicability } from "../turns/task-graph-completion-applicability.js"
import { readTaskGraphTerminalAnalystReplacement, taskGraphTerminalAnalystReplacement } from "./task-graph-terminal-analyst-replacement.js"
import { readTaskGraphTerminalAnalystFreshPlan, taskGraphTerminalAnalystFreshPlan } from "./task-graph-terminal-analyst-fresh-plan.js"
import { buildTaskGraphFinalSourceManifest } from "./task-graph-final-source-manifest.js"
import { buildGroundedTaskGraphFinalResponse } from "./task-graph-final-response.js"
import { formatTaskGraphFinalSummary } from "./task-graph-final-summary-format.js"
import { validateTaskGraphFollowUpBinding } from "./task-graph-follow-up-validation.js"
import { nativeVerificationTypedCriteriaReady } from "./native-verification-pg-readback.js"
import { loadNativeVerificationOwnedState, nativeVerificationBindingDigest, nativeVerificationFrontier,
  nativeVerificationGraphLeavesReadiness } from "./native-verification-pg-bindings.js"
import { loadTaskGraph } from "./task-graph-pg-state.js"
import { buildNativeRootPacketContent } from "./native-verification-pg-evidence.js"

const confirmed = { acceptedInputId: "accepted-steer", acceptedInputSequence: 10n, locations: ["dublin"] } as const
const acceptedSteerEventId = "steer-accepted-event"
const planStep = "owned-steer-plan-step"
const readScope = { ...scopeIds(), turnLeaseOwner: "worker", turnLeaseVersion: 3, parentLeaseOwner: "worker", parentAttemptCount: 1 }
function scopeIds() { return { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" } }
const turnInput = { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, goal: "Review matching roles" }

type Row = Record<string, unknown>
type Finding = Readonly<{ jobId: string; score: number; description?: string }>
type ReceiptRows = { items: Row[]; events: Row[] }
type Finished = Awaited<ReturnType<typeof prepareTaskGraphFinish>>

const scope = scopeIds()
const lease: TurnLease = { ...scope, ownerId: "worker", leaseVersion: 3, leaseStartedAt: new Date(0), leaseExpiresAt: new Date(2e12) }
const graphItemId = taskGraphItemId(scope.rootTaskId)
const a = "ca00000000000000000000001", b = "cb00000000000000000000001"
const basePlanStep = "initial-plan-step", repairPlanStep = "repair-plan-step"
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
      content: { toolCallId: callId, output: { job: { id: jobId, source: "greenhouse", location: "Dublin", ...(description ? { description } : {}) } }, errorCode: null } })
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

async function makeFixture(options: { includeIndependentScout?: boolean; pinObjective?: boolean } = {}) {
  const cohortA = [finding(a), finding("ca00000000000000000000002"),
    finding("ca00000000000000000000003"), finding("ca00000000000000000000004")]
  const cohortB = [finding(b), finding("cb00000000000000000000002"),
    finding("cb00000000000000000000003"), finding("cb00000000000000000000004")]
  const cohortC = [finding("cc00000000000000000000001"), finding("cc00000000000000000000002"),
    finding("cc00000000000000000000003"), finding("cc00000000000000000000004")]
  const originalFindings = [finding(a)]
  const scoutContract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
    criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 4 } }] }
  const coverage = { id: "each-scout", check: { kind: "findings_cover_each_scout_candidates_gte",
    dependencyNodeKeys: ["scout-a", "scout-b"], minimumPercent: 25 } }
  const analystContract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [coverage,
    { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] }
  const sources = ["scout-a", "scout-b"]
  const initial = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
    ...(options.pinObjective ? { rootSuccessCriteria: ["Preserve four candidates and 25 percent coverage in each Scout group"] } : {}), nodes: [
    ...sources.map(key => storedNode(key, "scout", scoutContract, [])),
    ...(options.includeIndependentScout ? [storedNode("independent-scout", "scout", scoutContract, [])] : []),
    storedNode("analysis", "analyst", analystContract, sources),
  ] })
  const repair = storedNode("repair", "analyst", { ...analystContract, criteria: [coverage] }, sources,
    { graphRootTaskId: scope.rootTaskId, nodeKey: "analysis", taskId: "analysis-task", criterionIds: ["each-scout"] })
  let snapshot = parseTaskGraphSnapshot({ ...initial, nodes: [...initial.nodes, repair] })
  let revision = 5
  const plans = [makePlan(initial, 1, basePlanStep, initial.nodes), makePlan(snapshot, revision, repairPlanStep, snapshot.nodes.slice(-1))]
  const lifecycle: Row[] = []
  let eventSequence = 100
  const tasks = new Map<string, Row>(), receipts = new Map<string, ReceiptRows>()
  const changes = { newerInput: false, priorCursor: "3", ownerMismatch: false, intentPresent: true, turnInputDigest: "b".repeat(64),
    originalPlanIdentity: "plan-event-1", priorConsumedIds: [] as string[], repairConsumedIds: [] as string[] }
  const rows = (items: Row[]) => ({ rows: items, rowCount: items.length })
  const empty = rows([])
  let planOptions: { wrongCause?: boolean; unconsumed?: boolean; duplicate?: boolean; driftedPlan?: boolean; foreignLocation?: boolean } = {}
  const { userId, sessionId, turnId, rootTaskId } = scope
  const { acceptedInputId, acceptedInputSequence, locations } = confirmed
  const locationParts = [{ type: "text", text: formatObjectiveLocationSteerMessage(locations) }]
  const locationOwnership = { turnRootTaskId: rootTaskId, turnUserId: userId, sessionUserId: userId }
  const client = { query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (values[2] === OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE && sql.includes('ORDER BY event."sequence" DESC LIMIT 1')) {
      expect(values).toEqual([sessionId, turnId, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, userId])
      return rows([{ id: "locations-confirmed-event", sessionId, turnId, taskId: rootTaskId, sequence: 11n,
        type: OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, actor: "user", correlationId: turnId,
        causationId: acceptedSteerEventId, itemId: null, ...locationOwnership,
        turnUserId: planOptions.foreignLocation ? "other-owner" : userId,
        turnSource: "user", turnExecutionMode: "canonical_task_graph",
        payload: { schemaVersion: OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, acceptedInputSequence: Number(acceptedInputSequence), locations },
      }])
    }
    if (sql.includes('FROM "agent_events" AS accepted_event')) {
      expect(values).toEqual([acceptedSteerEventId, userId, sessionId, turnId])
      const clientMessageId = "location-steer", source = "user", disposition = "steered", delivery = "steer"
      const acceptedItemId = "steer-item"
      return rows([{ inputId: acceptedInputId, inputSessionId: sessionId, inputTurnId: turnId, inputUserId: userId,
        clientMessageId, delivery, status: "consumed", inputContent: locationParts, acceptedSequence: acceptedInputSequence,
        consumedByStepId: planStep, consumedAt: new Date(0), cancelledAt: null, acceptedEventId: acceptedSteerEventId,
        acceptedSessionId: sessionId, acceptedTurnId: turnId, acceptedEventSequence: acceptedInputSequence,
        acceptedType: "input.accepted", acceptedActor: source, acceptedTaskId: null, acceptedCorrelationId: turnId, acceptedCausationId: null,
        acceptedPayload: { clientMessageId, delivery, disposition, inputId: acceptedInputId, source },
        acceptedItemId, acceptedItemJoinedId: acceptedItemId, acceptedItemSessionId: sessionId, acceptedItemTurnId: turnId,
        acceptedItemType: "user_message", acceptedItemTaskId: null, acceptedItemStepId: null,
        acceptedItemStatus: "completed", acceptedItemPhase: "commentary", acceptedItemRevision: 0,
        acceptedItemContent: { clientMessageId, disposition, parts: locationParts, source },
      }])
    }
    if (sql.startsWith('SELECT step."id" AS "stepId", step."sessionId"')) {
      expect(values).toEqual([planStep, sessionId, turnId, rootTaskId, userId])
      return rows([{ stepId: planStep, sessionId, turnId, taskId: rootTaskId, ordinal: 3, attempt: 1, status: "completed",
        inputThroughSequence: acceptedInputSequence, consumedInputIds: [acceptedInputId], ...locationOwnership }])
    }
    if (sql.includes('AS "consumed"')) {
      if (values[0] !== scope.userId || values[1] !== scope.sessionId || values[2] !== scope.turnId
        || values[3] !== scope.rootTaskId || values[4] !== graphItemId || values[5] !== JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
        || values[7] !== readScope.turnLeaseOwner || values[8] !== readScope.turnLeaseVersion
        || values[9] !== confirmed.acceptedInputId || values[10] !== "10") return empty
      if (planOptions.driftedPlan) return empty
      const plan = plans.at(-1)!
      if (sql.includes(`event."payload"->'receipt'->'nodes' @> $7::jsonb`)) {
        if (values[11] !== "10") return empty
        expect(JSON.parse(String(values[6]))).toEqual(plan.payload.receipt.nodes.map(({ key, taskId }) => ({ key, taskId })))
      } else {
        if (values[6] !== planStep || values[11] !== String(plan.payload.revision)) return empty
        expect(plan.causationId).toBe(values[6])
      }
      const row = { ...plan, sequence: plan.eventSequence, cursor: "10", consumed: !planOptions.unconsumed, input: turnInput,
        ...(planOptions.wrongCause ? { causationId: "another-step" } : {}),
        ...(planOptions.driftedPlan ? { payload: { ...plan.payload, fingerprint: "malformed" } } : {}) }
      return rows(planOptions.duplicate ? [row, { ...row, id: "another-plan" }] : [row])
    }
    if (sql.startsWith('UPDATE "agent_items" AS item SET "revision"')) {
      expect(values.slice(0, 6)).toEqual([graphItemId, sessionId, turnId, rootTaskId, "task_graph", revision + 1])
      expect(values.slice(7)).toEqual([revision, userId])
      revision++
      const time = new Date(0)
      return rows([{ stepId: planStep, status: "streaming", phase: null, startedAt: time, completedAt: null, createdAt: time }])
    }
    if (sql.startsWith('UPDATE "agent_sessions"')) return rows([{ eventSequence: String(++eventSequence) }])
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      expect(values.slice(1, 4)).toEqual([sessionId, turnId, graphItemId])
      const payload = JSON.parse(String(values[10])) as Row
      expect(payload).toMatchObject({ kind: "lifecycle", revision })
      lifecycle.push({ id: values[0], type: values[6], itemId: values[3], taskId: values[4], payload })
      return rows([])
    }
    if (sql.startsWith('SELECT root."goal", root."successCriteria", turn."input"')) {
      return rows([{ goal: turnInput.goal, successCriteria: [turnInput.goal], input: turnInput }])
    }
    if (sql.startsWith('SELECT task."id", task."parentTaskId", task."rootTaskId"')) {
      return rows((values[0] as string[]).map(id => tasks.get(id)!))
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
        consumedInputIds: plan.causationId === basePlanStep ? changes.priorConsumedIds : changes.repairConsumedIds,
        newerInput: changes.newerInput, turnInputDigest: changes.turnInputDigest })))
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
    throw new Error("Unexpected coverage repair fixture query")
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
  const initialFindings = [cohortA, cohortB, ...(options.includeIndependentScout ? [cohortC] : []), originalFindings]
  for (const [index, node] of initial.nodes.entries()) {
    const findings = initialFindings[index]!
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

  async function freshPlan(options: {
    weak?: boolean; missingGroup?: boolean; changedScoutKeys?: boolean; freshScoutGroup?: boolean
    weakerScoutContract?: boolean; staleFreshScout?: boolean; missingScoutReceipts?: boolean
    noFreshReceipts?: boolean; receiptDrift?: boolean; freshReportDrift?: boolean; advanceFreshLifecycle?: boolean
  } & typeof planOptions = {}) {
    const outcome = await finish([finding(b)])
    expect(outcome.status).toBe("completed")
    persist(outcome)
    const unchanged = await checkTaskGraphTerminalVerification(client, lease, scope.rootTaskId, false, true)
    expect(unchanged.ok).toBe(true)
    if (unchanged.ok) expect(unchanged[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.summary.analyzedJobs.map(item => item.jobId)).toEqual([a, b])
    const current = await loadTaskGraph(client, scope)
    const archived = new Map([originalId, repairId].map(id => [id, structuredClone(tasks.get(id))]))
    const freshScoutKeys = options.freshScoutGroup ? ["fresh-scout-a", "fresh-scout-b"] : []
    const dependencies = options.freshScoutGroup ? freshScoutKeys
      : options.changedScoutKeys ? [sources[0]!, "alternate-scout"] : sources
    const verification = options.weak ? { ...analystContract, criteria: analystContract.criteria.slice(1) }
      : { ...analystContract, criteria: [{ ...coverage, check: { ...coverage.check, dependencyNodeKeys: dependencies } }, analystContract.criteria[1]!] }
    const proposal = { key: "fresh", templateId: "analyst", goal: "Analyze the confirmed location", successCriteria: ["Verify the selected coverage"], dependsOn: dependencies, verification }
    const alternate = { templateId: "scout", key: "alternate-scout", goal: "Find a different cohort", successCriteria: ["Verify the alternate cohort"],
      dependsOn: [], verification: scoutContract }
    const freshScoutContract = options.weakerScoutContract ? { ...scoutContract,
      criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }] } : scoutContract
    const freshScoutNodes = freshScoutKeys.map(key => ({ key, templateId: "scout", goal: "Find the current cohort",
      successCriteria: ["Verify the candidate count"], dependsOn: [], verification: freshScoutContract }))
    const planNodes = options.freshScoutGroup ? [...freshScoutNodes, proposal]
      : options.changedScoutKeys ? [alternate, proposal] : [proposal]
    const appended = appendTaskGraphProposal(current.state!, { expectedRevision: revision, nodes: planNodes },
      { registeredTemplateIds: new Set(["scout", "analyst"]), maxDepth: TASK_GRAPH_LIMITS.maxDepth, maxNodes: TASK_GRAPH_LIMITS.maxNodes })
    if (!appended.ok) throw new Error(appended.error.code)
    snapshot = taskGraphSnapshot(appended.state, new Map([...snapshot.nodes.map(item => [item.key, item.taskId] as const),
      ["fresh", "fresh-task"], ["alternate-scout", "alternate-scout-task"],
      ["fresh-scout-a", "fresh-scout-a-task"], ["fresh-scout-b", "fresh-scout-b-task"]]))
    const admittedRevision = appended.state.revision
    revision = admittedRevision
    const node = fixtureNode("fresh"), findings = [finding(a), ...(options.missingGroup ? [] : [finding(b)])]
    const plannedScouts = options.freshScoutGroup ? freshScoutKeys.map(fixtureNode)
      : options.changedScoutKeys ? [fixtureNode("alternate-scout")] : []
    for (const [index, source] of plannedScouts.entries()) {
      const sourceFindings = source.key === "scout-a" || source.key === "fresh-scout-a" ? cohortA : cohortB
      const sourceTask = setTask(source, "running", sourceFindings)
      const result = await verifyTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: source.taskId, attemptCount: 1 },
        snapshot, node: source, structuredResult: evidenceResult("scout", sourceFindings) })
      expect(result.report.status).toBe("passed")
      sourceTask.status = "completed"
      sourceTask.result = { ...envelope(result.structuredResult, sourceFindings.length), taskGraphVerificationReport: result.report }
    }
    plans.push(makePlan(snapshot, revision, planStep, [...plannedScouts, node]))
    const task = setTask(node, "running", findings)
    const scouts = await verifyCompletedScoutDependencies(client, scope, snapshot, node)
    const verified = await verifyTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: node.taskId, attemptCount: 1 },
      snapshot, node, structuredResult: evidenceResult("analyst", findings), dependencies: scouts?.projections, dependencyBindings: scouts?.bindings })
    expect(verified.report.status).toBe(options.missingGroup ? "failed" : "passed")
    task.status = verified.verified ? "completed" : "failed"
    task.failureReason = verified.verified ? null : "task_graph_verification_failed"
    task.result = { ...envelope(verified.structuredResult, findings.length), taskGraphVerificationReport: {
      ...verified.report, ...(verified.verified && scouts?.bindings.length ? { dependencyBindings: scouts.bindings } : {}),
    } }
    if (options.freshReportDrift) {
      const current = task.result as Row
      const report = current.taskGraphVerificationReport as Row
      task.result = { ...current, taskGraphVerificationReport: { ...report, evidenceDigest: "3".repeat(64) } }
    }
    if (options.missingScoutReceipts) for (const source of plannedScouts) receipts.delete(source.taskId)
    if (options.noFreshReceipts) receipts.delete(node.taskId)
    if (options.receiptDrift) {
      const row = tasks.get(repairId)!
      const result = row.result as { taskGraphRepairReceipt: Row }
      row.result = { ...result, taskGraphRepairReceipt: { ...result.taskGraphRepairReceipt, evidenceDigest: "2".repeat(64) } }
    }
    let lifecycleState = appended.state
    if (options.advanceFreshLifecycle) {
      for (const member of [...plannedScouts, node]) {
        const status = lifecycleState.nodes.find(candidate => candidate.key === member.key)?.status
        const events = [...(status === "waiting" ? ["task.queued" as const] : []), "task.started", "task.completed"] as const
        for (const type of events) {
          const event: TaskGraphEvent = { type, nodeKey: member.key, expectedRevision: lifecycleState.revision,
            idempotencyKey: taskGraphLifecycleKey(rootTaskId, member.key, 1, type) }
          const next = reduceTaskGraphEvent(lifecycleState, event)
          if (!next.ok) throw new Error(next.error.code)
          const persisted = await writeTaskLifecycleReceipt(client, scope, graphItemId, member.taskId, event,
            lifecycleState.revision, snapshot, new Date(0), { stream: false })
          expect(persisted).toBe(next.state.revision)
          lifecycleState = next.state
        }
      }
    }
    planOptions = options
    const loaded = {
      ...current, item: { ...current.item!, revision, content: snapshot }, snapshot,
      tasks: new Map([...tasks].map(([id, row]) => [id, row as unknown as (typeof current.tasks extends ReadonlyMap<string, infer T> ? T : never)])),
      state: { ...taskGraphState(snapshot, revision, new Map([...tasks].map(([id, row]) => [id, {
        status: row.status as "completed" | "failed", failureReason: row.failureReason as string | null,
      }])), lifecycleState.appliedEvents), unavailableResultNodeKeys: new Set(["analysis", "repair"]) },
      sourceInputCheckpointByNodeKey: new Map(snapshot.nodes.map(node => [node.key,
        { inputThroughSequence: options.staleFreshScout && node.key === "fresh-scout-b" ? 9n
         : node.key === "fresh" || node.key === "alternate-scout" || node.key === "independent-scout"
          || node.key === "fresh-scout-a" || node.key === "fresh-scout-b" ? 10n : 3n }])),
    }
    const reconciliation = { originalInputId: "objective-input", currentRevision: revision, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null,
      lastReconciledInputThroughSequence: 10n, unresolvedInputs: [],
      latestUserRevision: { resultingRevision: admittedRevision, stepId: planStep, inputThroughSequence: 10n, soleSteerSequence: 10n,
        acceptedSteerInputs: [{ id: confirmed.acceptedInputId, acceptedSequence: 10n }] },
    }
    return { client, loaded, reconciliation, archived }
  }
  return { freshPlan }
}

describe("terminal replacement of a verified historical coverage repair", () => {
  it("binds the actual fresh verification and publishes only current evidence, while keeping both original rows", async () => {
    const fixture = await (await makeFixture()).freshPlan()
    const { client, loaded, reconciliation, archived } = fixture
    const result = await readTaskGraphTerminalAnalystReplacement(client, { scope: readScope, loaded, reconciliation })
    expect(result.kind).toBe("verified")
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('FROM "agent_events" AS accepted_event'),
      [acceptedSteerEventId, scope.userId, scope.sessionId, scope.turnId])
    const repeat = await readTaskGraphTerminalAnalystReplacement(client, { scope: readScope, loaded, reconciliation })
    expect(repeat).toEqual(result)
    const ids = new Set(["scout-a-task", "scout-b-task", "fresh-task"])
    const applicability = taskGraphCompletionApplicability(loaded, reconciliation.latestUserRevision, reconciliation.currentRevision,
      ids, new Set(["scout-a", "scout-b"]))
    expect(applicability).toEqual({ kind: "applicable", historicalNodeIndices: new Set([2, 3]) })
    if (applicability.kind !== "applicable") throw new Error("Missing current binding")
    const binding = buildTaskGraphFinalSummaryBinding(loaded, applicability.historicalNodeIndices)!
    expect(binding.members?.map(member => [member.kind, member.taskStatus])).toEqual([
      ["business", "completed"], ["business", "completed"], ["historical", "failed"], ["historical", "completed"], ["business", "completed"],
    ])
    expect(binding.summary.analyzedJobs.flatMap(item => item.findings.map(finding => finding.taskId))).toEqual(["fresh-task", "fresh-task"])
    expect(validateTaskGraphFollowUpBinding(binding)?.outcomes.has("analysis-task")).toBe(false)
    expect(sameTaskGraphFinalSummaryBinding(binding, buildTaskGraphFinalSummaryBinding(loaded, applicability.historicalNodeIndices))).toBe(true)
    const manifest = buildTaskGraphFinalSourceManifest(binding, "owned-final")
    expect(manifest).toMatchObject({ schemaVersion: TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
      analystReplacement: { originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 4, proof: expect.stringMatching(/^[a-f0-9]{64}$/) } })
    expect(manifest?.sources.map(source => source.nodeIndex)).toEqual([0, 1, 4])
    expect(JSON.stringify(manifest)).not.toContain("historicalRepair")
    const final = { response: buildGroundedTaskGraphFinalResponse(binding), summary: formatTaskGraphFinalSummary(binding.summary) }
    const finalContent = { text: final.response, final, taskGraphSources: manifest }
    const recomputed = buildTaskGraphFinalSummaryBinding(loaded, applicability.historicalNodeIndices)!
    expect(taskGraphFinalSummaryCopiesMatch(binding, recomputed, finalContent, JSON.stringify(final), "owned-final")).toBe(true)
    expect(taskGraphFinalSummaryCopiesMatch(binding, recomputed, finalContent, JSON.stringify(final), "another-final")).toBe(false)
    for (const [id, row] of archived) expect(loaded.tasks.get(id)).toEqual(row)
    expect(() => buildTaskGraphFinalSummaryBinding({ ...loaded }, new Set([2, 3]))).toThrow("task_graph_final_summary_historical_selection_invalid")

    const state = await loadNativeVerificationOwnedState(client, readScope, loaded.snapshot, true, loaded)
    expect(nativeVerificationTypedCriteriaReady(loaded)).toBe(true)
    expect(nativeVerificationGraphLeavesReadiness(loaded, state)).toEqual({ ready: true, pendingTaskIds: [] })
    const childBindingSetDigest = nativeVerificationBindingDigest(state, [])
    expect(nativeVerificationBindingDigest({ ...state, terminalAnalystReplacement: undefined }, [])).not.toBe(childBindingSetDigest)
    const packet = buildNativeRootPacketContent({ state, candidateText: "Current answer", childBindingSetDigest, history: [] })
    expect(packet).not.toBeNull()
    const packetText = JSON.stringify(packet)
    expect(packetText).toContain("fresh-task")
    expect(packetText).not.toContain("analysis-task")
    expect(packetText).not.toContain("repair-task")
  })

  it.each([
    { missingGroup: true }, { weak: true }, { changedScoutKeys: true }, { noFreshReceipts: true }, { receiptDrift: true },
    { duplicate: true }, { wrongCause: true }, { unconsumed: true }, { driftedPlan: true }, { foreignLocation: true },
  ])("rejects a replacement when %j", async options => {
    const { client, loaded, reconciliation } = await (await makeFixture()).freshPlan(options)
    expect(await readTaskGraphTerminalAnalystReplacement(client, { scope: readScope, loaded, reconciliation })).toEqual({ kind: "unavailable" })
    expect(taskGraphTerminalAnalystReplacement(loaded)).toBeUndefined()
    expect(nativeVerificationTypedCriteriaReady(loaded)).toBe(false)
    expect(() => buildTaskGraphFinalSummaryBinding(loaded, new Set([2, 3]))).toThrow("task_graph_final_summary_historical_selection_invalid")
  })

  it("does not extend authority to a different owner or to an unavailable dependent", async () => {
    const { client, loaded, reconciliation } = await (await makeFixture()).freshPlan()
    const foreign = { ...readScope, userId: "other-owner" }
    expect(await readTaskGraphTerminalAnalystReplacement(client, { scope: foreign, loaded, reconciliation })).toEqual({ kind: "unavailable" })
    loaded.state.unavailableResultNodeKeys.add("fresh")
    expect(await readTaskGraphTerminalAnalystReplacement(client, { scope: readScope, loaded, reconciliation })).toEqual({ kind: "unavailable" })
  })

  it("does not derive an omission from a serialized copy of the proof", async () => {
    const { client, loaded, reconciliation } = await (await makeFixture()).freshPlan()
    const result = await readTaskGraphTerminalAnalystReplacement(client, { scope: readScope, loaded, reconciliation })
    expect(result.kind).toBe("verified")
    const binding = buildTaskGraphFinalSummaryBinding(loaded, new Set([2, 3]))!
    const copy = structuredClone(binding)
    expect(validateTaskGraphFollowUpBinding(copy)).toBeNull()
    expect(() => buildTaskGraphFinalSourceManifest(copy, "owned-final")).toThrow("task_graph_final_source_binding_invalid")
  })

  it("binds a non-location steer to a fresh, same-contract Scout group and V6 final source", async () => {
    const { client, loaded, reconciliation } = await (await makeFixture({ includeIndependentScout: true }))
      .freshPlan({ freshScoutGroup: true })
    const result = await readTaskGraphTerminalAnalystFreshPlan(client, { scope: readScope, loaded, reconciliation })
    expect(result.kind).toBe("verified")
    if (result.kind !== "verified") throw new Error("Missing verified fresh plan")
    expect(result.proof.positions.scoutRemap).toEqual([
      { originalNodeIndex: 0, freshNodeIndex: 5 }, { originalNodeIndex: 1, freshNodeIndex: 6 },
    ])
    const currentTaskIds = new Set(["independent-scout-task", "fresh-scout-a-task", "fresh-scout-b-task", "fresh-task"])
    const applicability = taskGraphCompletionApplicability(loaded, reconciliation.latestUserRevision,
      reconciliation.currentRevision, currentTaskIds, new Set(), new Set(), result.historicalNodeIndices)
    expect(applicability).toEqual({ kind: "applicable", historicalNodeIndices: new Set([0, 1, 3, 4]) })
    if (applicability.kind !== "applicable") throw new Error("Fresh evidence was not applicable")
    const binding = buildTaskGraphFinalSummaryBinding(loaded, applicability.historicalNodeIndices)!
    expect(binding.summary.analyzedJobs.map(item => item.jobId)).toEqual([a, b])
    expect(binding.members?.map(member => member.kind)).toEqual([
      "historical", "historical", "business", "historical", "historical", "business", "business", "business",
    ])
    expect(validateTaskGraphFollowUpBinding(binding)).not.toBeNull()
    const manifest = buildTaskGraphFinalSourceManifest(binding, "owned-final")
    expect(manifest?.schemaVersion).toBe(TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA)
    expect(manifest && "historicalNodeIndices" in manifest ? manifest.historicalNodeIndices : []).toEqual([0, 1, 3, 4])
    expect(manifest?.sources.map(source => source.nodeIndex)).toEqual([2, 5, 6, 7])
    expect(manifest && "analystReplacement" in manifest ? Object.keys(manifest.analystReplacement).sort() : []).toEqual([
      "admissionDigest", "originalNodeIndex", "proof", "repairNodeIndex", "replacementNodeIndex", "scoutRemap",
    ])
    const independentlyLoaded = { ...loaded, item: { ...loaded.item! }, snapshot: structuredClone(loaded.snapshot),
      tasks: new Map([...loaded.tasks].map(([id, task]) => [id, { ...task }])),
      state: { ...loaded.state, unavailableResultNodeKeys: new Set(loaded.state.unavailableResultNodeKeys) } }
    expect(taskGraphTerminalAnalystFreshPlan(independentlyLoaded)).toBeUndefined()
    const independentProof = await readTaskGraphTerminalAnalystFreshPlan(client, {
      scope: readScope, loaded: independentlyLoaded, reconciliation,
    })
    expect(independentProof.kind).toBe("verified")
    const state = await loadNativeVerificationOwnedState(client, readScope, independentlyLoaded.snapshot, true, independentlyLoaded)
    expect(nativeVerificationTypedCriteriaReady(independentlyLoaded)).toBe(true)
    expect(nativeVerificationFrontier(state).map(node => node.key)).toEqual([])
    expect(nativeVerificationGraphLeavesReadiness(independentlyLoaded, state)).toEqual({ ready: true, pendingTaskIds: [] })
    expect(nativeVerificationBindingDigest({ ...state, terminalAnalystFreshPlan: undefined }, []))
      .not.toBe(nativeVerificationBindingDigest(state, []))
    const nativePacket = buildNativeRootPacketContent({ state, candidateText: "Current answer",
      childBindingSetDigest: nativeVerificationBindingDigest(state, []), history: [] })
    expect(nativePacket).not.toBeNull()
    const graphTaskIds = nativePacket!.evidence.filter(item => item.kind === "graph_history").flatMap(item => {
      const summary = JSON.parse(item.summary) as Row
      return typeof summary.taskId === "string" ? [summary.taskId] : []
    })
    expect(graphTaskIds).toEqual(["independent-scout-task", "fresh-scout-a-task", "fresh-scout-b-task", "fresh-task"])
  })

  it("revalidates the original admission after owned fresh children advance the graph lifecycle", async () => {
    const { client, loaded, reconciliation, archived } = await (await makeFixture({ pinObjective: true }))
      .freshPlan({ freshScoutGroup: true, advanceFreshLifecycle: true })
    expect(loaded.item.revision).toBeGreaterThan(reconciliation.latestUserRevision.resultingRevision)
    const read = await readTaskGraphTerminalAnalystFreshPlan(client, { scope: readScope, loaded, reconciliation })
    expect(read.kind).toBe("verified")
    if (read.kind !== "verified") throw new Error("Missing verified fresh plan after lifecycle advancement")
    expect(read.proof.graphRevision).toBe(loaded.item.revision)
    const currentTaskIds = new Set(["fresh-scout-a-task", "fresh-scout-b-task", "fresh-task"])
    const applicability = taskGraphCompletionApplicability(loaded, reconciliation.latestUserRevision, reconciliation.currentRevision,
      currentTaskIds, new Set(), new Set(), read.historicalNodeIndices)
    expect(applicability).toEqual({ kind: "applicable", historicalNodeIndices: new Set([0, 1, 2, 3]) })
    const binding = buildTaskGraphFinalSummaryBinding(loaded, read.historicalNodeIndices)!
    const manifest = buildTaskGraphFinalSourceManifest(binding, "owned-final")
    expect(manifest?.schemaVersion).toBe(TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA)
    expect(manifest?.sources.map(source => source.nodeIndex)).toEqual([4, 5, 6])
    for (const [id, row] of archived) expect(loaded.tasks.get(id)).toEqual(row)

    const changed = parseTaskGraphSnapshot({ ...loaded.snapshot, rootSuccessCriteria: ["A different Objective requirement"] })
    const drifted = { ...loaded, snapshot: changed, item: { ...loaded.item, content: changed } }
    await expect(readTaskGraphTerminalAnalystFreshPlan(client, { scope: readScope, loaded: drifted, reconciliation }))
      .resolves.toEqual({ kind: "unavailable" })
  })

  it.each([
    { freshScoutGroup: true, weak: true }, { freshScoutGroup: true, missingGroup: true },
    { freshScoutGroup: true, weakerScoutContract: true }, { freshScoutGroup: true, staleFreshScout: true },
    { freshScoutGroup: true, missingScoutReceipts: true },
    { freshScoutGroup: true, receiptDrift: true }, { freshScoutGroup: true, freshReportDrift: true },
    { freshScoutGroup: true, duplicate: true },
    { freshScoutGroup: true, wrongCause: true }, { freshScoutGroup: true, unconsumed: true },
    { freshScoutGroup: true, driftedPlan: true },
  ])("rejects V6 when the exact current proof is unavailable (%j)", async options => {
    const { client, loaded, reconciliation } = await (await makeFixture({ includeIndependentScout: true })).freshPlan(options)
    expect(await readTaskGraphTerminalAnalystFreshPlan(client, { scope: readScope, loaded, reconciliation }))
      .toEqual({ kind: "unavailable" })
    expect(nativeVerificationTypedCriteriaReady(loaded)).toBe(false)
    expect(() => buildTaskGraphFinalSummaryBinding(loaded, new Set([0, 1, 3, 4])))
      .toThrow("task_graph_final_summary_historical_selection_invalid")
  })
})
