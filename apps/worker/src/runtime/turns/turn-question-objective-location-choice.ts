import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { canonicalJson, hashContent } from "@jobcopilot/shared"
import { resolveRootTaskObjective, resolveRootTaskVerificationRequirements } from "../context/root-task-objective.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { appendTaskGraphReceipt } from "../subagents/task-graph-pg-events.js"
import { steeringReconciliationId, steeringReconciliationSequence } from "../subagents/steering-reconciliation-contract.js"
import { readTaskGraphConfirmedLocationSteer, readTaskGraphConfirmedLocationSteerAtSequence,
  type TaskGraphConfirmedLocationSteerResult } from "../subagents/task-graph-confirmed-location-steer.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, OBJECTIVE_ANALYST_LOCATION_QUESTION, TURN_QUESTION_MAX_CHOICES } from "./turn-question-contract.js"
import { parseTurnQuestionPlanningReceipt, turnQuestionPlanningEventKey, TURN_QUESTION_PLANNING_EVENT_TYPE,
  type TurnQuestionPlanningReadOwner, type TurnQuestionPlanningReceipt, type TurnQuestionPlanningWaitRef } from "./turn-question-planning-contract.js"
import { questionConflict, questionId, questionItemId, type CompletedQuestionResult, type TurnQuestionQueryClient } from "./turn-question-store-guards.js"

const EVENT_TYPE = "agent.plan.objective_location_question"
const SCHEMA_VERSION = "agent-harness.v2.objective-location-question.v1"
type Row = Record<string, unknown>
type Authority = Readonly<{
  rootAttemptCount: number
  inputThroughSequence: bigint
  criterionId: string
  locations: readonly string[]
  objectiveScopeDigest: string
}>
type LocationChoiceReceipt = Readonly<TurnQuestionPlanningReadOwner & TurnQuestionPlanningWaitRef & {
  schemaVersion: typeof SCHEMA_VERSION
  callItemId: string
  resultItemId: string
  rootAttemptCount: number
  graphRevisionAtAsk: number
  inputThroughSequence: string
  criterionId: string
  objectiveScopeDigest: string
  confirmedLocationSteerSequence: string | null
  locations: readonly string[]
}>

function scope(owner: TurnQuestionPlanningReadOwner): TurnQuestionPlanningReadOwner {
  return { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
}

function exactWait(owner: TurnQuestionPlanningReadOwner, wait: TurnQuestionPlanningWaitRef, call: CompletedQuestionResult): boolean {
  return call.intent.purpose === OBJECTIVE_ANALYST_LOCATION_PURPOSE
    && [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, wait.stepId, wait.toolCallId,
      call.callItemId, call.resultItemId].every(steeringReconciliationId)
    && wait.waitId === questionId(owner, wait.stepId, wait.toolCallId) && wait.questionItemId === questionItemId(wait.waitId)
}

function eventKey(turnId: string, waitId: string): string {
  return `turn:${turnId}:event:objective-location-question:${waitId}`
}

async function readAuthority(client: TurnQuestionQueryClient, owner: TurnQuestionPlanningReadOwner, wait: TurnQuestionPlanningWaitRef,
  call: CompletedQuestionResult, lease?: TurnExecutionOwnerFence): Promise<Authority | null> {
  const live = lease ? `AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $8 AND turn."leaseVersion" = $9
      AND turn."leaseExpiresAt" > clock_timestamp() AND root."status" = 'running' AND root."leaseOwner" = $8
      AND root."leaseExpiresAt" > clock_timestamp() AND root."interruptRequestedAt" IS NULL AND step."status" = 'streaming'
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS newer WHERE newer."sessionId" = step."sessionId"
        AND newer."turnId" = step."turnId" AND newer."taskId" = step."taskId" AND newer."ordinal" > step."ordinal")
      FOR UPDATE OF root` : ""
  const result = await client.query<Row>(`SELECT turn."input", root."goal", root."successCriteria", root."attemptCount", step."inputThroughSequence"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = session."id" AND root."turnId" = turn."id"
      AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
    JOIN "agent_steps" AS step ON step."id" = $5 AND step."sessionId" = session."id" AND step."turnId" = turn."id"
      AND step."taskId" = root."id" AND step."attempt" = root."attemptCount"
    JOIN "agent_items" AS tool_result ON tool_result."id" = $6 AND tool_result."sessionId" = session."id"
      AND tool_result."turnId" = turn."id" AND tool_result."stepId" = step."id" AND tool_result."taskId" = root."id"
      AND tool_result."type" = 'tool_result' AND tool_result."status" = 'completed' AND tool_result."content" ? 'nativeQuestionAttestation'
    WHERE session."id" = $1 AND session."userId" = $2 AND turn."id" = $3 AND root."id" = $4
      AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $7::jsonb ${live}`,
  [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, wait.stepId, call.resultItemId,
    JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), ...(lease ? [lease.ownerId, lease.leaseVersion] : [])])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row) return null
  const rootAttemptCount = Number(row.attemptCount)
  const inputThroughSequence = steeringReconciliationSequence(row.inputThroughSequence)
  const objective = resolveRootTaskObjective(row.input, { goal: row.goal, successCriteria: row.successCriteria })
  const typed = resolveRootTaskVerificationRequirements(row.input)
  if (!Number.isSafeInteger(rootAttemptCount) || rootAttemptCount < 1 || inputThroughSequence === null
    || !objective.goal || objective.turnGoalConflict || !objective.criteriaValid || typed.status !== "valid") return null
  const requirements = [...typed.requirements].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const [location, ...otherLocations] = requirements.filter(item => item.kind === "candidate_location_in")
  if (!location || otherLocations.length > 0) return null
  return { rootAttemptCount, inputThroughSequence, criterionId: location.id, locations: location.locations,
    objectiveScopeDigest: hashContent({ goal: objective.goal, criteria: objective.criteria, requirements }) }
}

function buildReceipt(owner: TurnQuestionPlanningReadOwner, plan: TurnQuestionPlanningReceipt, call: CompletedQuestionResult,
  authority: Authority, steer: TaskGraphConfirmedLocationSteerResult): LocationChoiceReceipt | null {
  if (plan.inputCheckpoint.throughSequence !== authority.inputThroughSequence.toString()
    || (steer.kind !== "absent" && steer.kind !== "confirmed")
    || (steer.kind === "confirmed" && steer.acceptedInputSequence > authority.inputThroughSequence)) return null
  const locations = steer.kind === "confirmed" ? authority.locations.filter(location => steer.locations.includes(location))
    : authority.locations
  if (locations.length < 2 || locations.length > TURN_QUESTION_MAX_CHOICES || locations.some(location => /\p{C}/u.test(location))) return null
  return { schemaVersion: SCHEMA_VERSION, ...scope(owner), stepId: plan.stepId, toolCallId: plan.toolCallId,
    waitId: plan.waitId, questionItemId: plan.questionItemId, callItemId: call.callItemId, resultItemId: call.resultItemId,
    rootAttemptCount: authority.rootAttemptCount, graphRevisionAtAsk: plan.graphRevisionAtAsk,
    inputThroughSequence: plan.inputCheckpoint.throughSequence, criterionId: authority.criterionId,
    objectiveScopeDigest: authority.objectiveScopeDigest,
    confirmedLocationSteerSequence: steer.kind === "confirmed" ? steer.acceptedInputSequence.toString() : null, locations }
}

function options(receipt: LocationChoiceReceipt) {
  return receipt.locations.map(label => ({ label, value: `objective-location:v1_${hashContent([receipt.waitId, label]).slice("sha256:".length)}` }))
}

/** Issue the choice and its private proof inside the caller's existing wait transaction. */
export async function issueObjectiveLocationQuestion(client: TurnQuestionQueryClient, lease: TurnExecutionOwnerFence,
  plan: TurnQuestionPlanningReceipt | null, call: CompletedQuestionResult) {
  if (!plan || plan.sessionId !== lease.sessionId || plan.turnId !== lease.turnId || plan.rootTaskId !== lease.rootTaskId
    || !exactWait(lease, plan, call)) throw questionConflict("planning clarification Objective scope")
  const owner = scope(lease)
  const authority = await readAuthority(client, owner, plan, call, lease)
  if (!authority) throw questionConflict("planning clarification Objective scope")
  const steer = await readTaskGraphConfirmedLocationSteer(client, owner, authority.inputThroughSequence)
  const receipt = buildReceipt(owner, plan, call, authority, steer)
  if (!receipt) throw questionConflict("planning clarification Objective location choices")
  await appendTaskGraphReceipt(client, {
    scope: { ...owner, parentTaskId: owner.rootTaskId, stepId: plan.stepId }, itemId: null, type: EVENT_TYPE,
    idempotencyKey: eventKey(owner.turnId, plan.waitId), payload: receipt,
    actor: "orchestrator", taskId: owner.rootTaskId, outbox: false,
  })
  return { question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: options(receipt) }
}

function exactProjection(content: Row, expected: ReturnType<typeof options>): boolean {
  const keys = ["answer", "answerAvailable", "options", "question", "questionId", "stage", "toolCallId", "waitKind"]
  const answered = content.answerAvailable === true
  if (answered) {
    keys.push("answeredAt")
    const at = content.answeredAt
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) return false
  }
  if (Object.keys(content).length !== keys.length || !keys.every(key => Object.hasOwn(content, key))) return false
  try {
    return content.question === OBJECTIVE_ANALYST_LOCATION_QUESTION && canonicalJson(content.options) === canonicalJson(expected)
      && (answered ? expected.some(option => option.value === content.answer)
        : content.answerAvailable === false && content.answer === null)
  } catch { return false }
}

/** Corroborates a lost issuance without creating an accepted location or a replacement receipt. */
export async function readMissingObjectiveLocationIssuance(client: TurnQuestionQueryClient, owner: TurnQuestionPlanningReadOwner,
  plan: TurnQuestionPlanningReceipt, call: CompletedQuestionResult, content: Row) {
  if (!exactWait(owner, plan, call) || plan.sessionId !== owner.sessionId || plan.turnId !== owner.turnId
    || plan.rootTaskId !== owner.rootTaskId || content.waitKind !== "question" || content.questionId !== plan.waitId
    || content.toolCallId !== plan.toolCallId || content.stage !== "user_input" || content.answerAvailable !== true) return null
  const matching = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND (
    "idempotencyKey" = $3 OR ("turnId" = $2 AND ("type" = $4 OR "payload"->>'schemaVersion' = $5)
      AND ("payload"->>'waitId' = $6 OR "payload"->>'questionItemId' = $7
        OR "payload"->>'stepId' = $8 OR "payload"->>'toolCallId' = $9))) LIMIT 1`,
  [owner.sessionId, owner.turnId, eventKey(owner.turnId, plan.waitId), EVENT_TYPE, SCHEMA_VERSION,
    plan.waitId, plan.questionItemId, plan.stepId, plan.toolCallId])
  if (matching.rows.length !== 0) return null
  const authority = await readAuthority(client, owner, plan, call)
  if (!authority) return null
  const steer = await readTaskGraphConfirmedLocationSteer(client, scope(owner), authority.inputThroughSequence)
  const expected = buildReceipt(owner, plan, call, authority, steer)
  return expected && exactProjection(content, options(expected))
    ? { rootAttemptCount: expected.rootAttemptCount, objectiveScopeDigest: expected.objectiveScopeDigest,
      criterionId: expected.criterionId, graphRevision: plan.graphRevisionAtAsk }
    : null
}

/** Verify issuance against the caller's exact durable call/result and Question item. Answer consumption is a separate proof. */
export async function readObjectiveLocationQuestionProof(client: TurnQuestionQueryClient, owner: TurnQuestionPlanningReadOwner,
  wait: TurnQuestionPlanningWaitRef, call: CompletedQuestionResult, content: Row) {
  if (!exactWait(owner, wait, call) || content.waitKind !== "question" || content.questionId !== wait.waitId
    || content.toolCallId !== wait.toolCallId || content.stage !== "user_input") return null
  const key = eventKey(owner.turnId, wait.waitId)
  const result = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."type",
    event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."sequence", event."payload",
    plan."payload" AS "planning", plan."sequence" AS "planningSequence",
    EXISTS (SELECT 1 FROM "agent_outbox" AS published WHERE published."idempotencyKey" = 'agent-event:' || event."id") AS "published"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $2
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = session."id" AND turn."userId" = $2
    LEFT JOIN "agent_events" AS plan ON plan."idempotencyKey" = $10 AND plan."sessionId" = session."id"
      AND plan."turnId" = $3 AND plan."taskId" = $4 AND plan."type" = $11 AND plan."actor" = 'orchestrator'
      AND plan."itemId" IS NULL AND plan."correlationId" = $3 AND plan."causationId" IS NULL
    WHERE session."id" = $1 AND (event."idempotencyKey" = $5 OR (turn."id" = $3
      AND (event."type" = $6 OR event."payload"->>'schemaVersion' = $7)
      AND (event."payload"->>'waitId' = $8 OR event."payload"->>'questionItemId' = $9))) LIMIT 2`,
  [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, key, EVENT_TYPE, SCHEMA_VERSION,
    wait.waitId, wait.questionItemId, turnQuestionPlanningEventKey(owner.turnId, wait.waitId), TURN_QUESTION_PLANNING_EVENT_TYPE])
  const event = result.rows[0]
  const sequence = steeringReconciliationSequence(event?.sequence), planningSequence = steeringReconciliationSequence(event?.planningSequence)
  if (result.rows.length !== 1 || !event || !steeringReconciliationId(event.id) || event.idempotencyKey !== key
    || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId || event.taskId !== owner.rootTaskId || event.type !== EVENT_TYPE
    || event.itemId !== null || event.actor !== "orchestrator" || event.correlationId !== owner.turnId || event.causationId !== null
    || event.published !== false || sequence === null || planningSequence === null || sequence >= planningSequence) return null
  const plan = parseTurnQuestionPlanningReceipt(event.planning)
  if (!plan || plan.sessionId !== owner.sessionId || plan.turnId !== owner.turnId || plan.rootTaskId !== owner.rootTaskId
    || plan.stepId !== wait.stepId || plan.toolCallId !== wait.toolCallId || plan.waitId !== wait.waitId
    || plan.questionItemId !== wait.questionItemId) return null
  const authority = await readAuthority(client, owner, wait, call)
  if (!authority || sequence <= authority.inputThroughSequence || !event.payload || typeof event.payload !== "object") return null
  const storedSteerSequence = (event.payload as Row).confirmedLocationSteerSequence
  const acceptedSequence = steeringReconciliationSequence(storedSteerSequence)
  const steer = storedSteerSequence === null ? { kind: "absent" as const }
    : acceptedSequence === null ? { kind: "unavailable" as const }
      : await readTaskGraphConfirmedLocationSteerAtSequence(client, scope(owner), authority.inputThroughSequence, acceptedSequence)
  const receipt = buildReceipt(owner, plan, call, authority, steer)
  if (!receipt) return null
  try { if (canonicalJson(event.payload) !== canonicalJson(receipt)) return null } catch { return null }
  const choices = options(receipt)
  if (!exactProjection(content, choices)) return null
  return { eventId: event.id, receipt, options: choices,
    selectedLocation: choices.find(option => option.value === content.answer)?.label ?? null }
}

/** Rebinds the consumed dependency wait to the parked Root, its latest Step, and the adopted Analyst. */
export async function readRenewedLocationWaitReport(client: TurnQuestionQueryClient, owner: TurnQuestionPlanningReadOwner,
  waitId: string, analystTaskId: string, planSequence: string,
): Promise<unknown> {
  const { rows } = await client.query<Row>(`SELECT wait."result"#>'{outcome,tasks,0,verificationReport}' AS "verificationReport"
    FROM "agent_wait_conditions" AS wait
    JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
      AND step."taskId" = $4 AND step."attempt" = 1 AND step."status" = 'waiting_for_tool'
    JOIN "agent_events" AS closed ON closed."sessionId" = step."sessionId" AND closed."turnId" = step."turnId"
      AND closed."taskId" = $4 AND closed."itemId" IS NULL AND closed."actor" = 'orchestrator' AND closed."type" = 'step.completed'
      AND closed."correlationId" = step."id" AND closed."idempotencyKey" = 'turn:' || $3 || ':event:step-completed:' || step."id"
      AND closed."payload" - 'toolCallCount' = jsonb_build_object('stepId', step."id", 'status', 'waiting_for_dependency', 'taskId', $4::text)
      AND closed."sequence" > $7::bigint
    JOIN "agent_events" AS resumed ON resumed."sessionId" = wait."sessionId" AND resumed."turnId" = wait."turnId"
      AND resumed."taskId" IS NULL AND resumed."itemId" IS NULL AND resumed."type" = 'turn.resumed' AND resumed."actor" = 'system'
      AND resumed."correlationId" = $3 AND resumed."causationId" = wait."id"
      AND resumed."idempotencyKey" = 'agent-wait:' || wait."id" || ':resumed' AND resumed."sequence" > closed."sequence"
      AND resumed."payload" = jsonb_build_object('waitId', wait."id", 'turnId', $3::text, 'status', 'ready', 'matchedTaskIds', jsonb_build_array($6::text))
    WHERE wait."sessionId" = $1 AND wait."userId" = $2 AND wait."turnId" = $3 AND wait."parentTaskId" = $4 AND wait."id" = $5
      AND wait."status" = 'ready' AND wait."mode" IN ('all', 'any') AND wait."suspendedAt" IS NOT NULL AND wait."resolvedAt" IS NOT NULL AND wait."consumedAt" IS NOT NULL
      AND wait."targetTaskIds" = jsonb_build_array($6::text) AND wait."matchedTaskIds" = wait."targetTaskIds"
      AND wait."result"->'outcome' @> jsonb_build_object('waitId', wait."id", 'status', 'ready')
      AND wait."result"#>'{outcome,targetTaskIds}' = wait."targetTaskIds" AND wait."result"#>'{outcome,matchedTaskIds}' = wait."matchedTaskIds"
      AND jsonb_typeof(wait."result"#>'{outcome,tasks}') = 'array' AND wait."result"#>'{outcome,tasks,1}' IS NULL
      AND wait."result"#>'{outcome,tasks,0}' @> jsonb_build_object('taskId', $6::text, 'role', 'analyst', 'status', 'completed')
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS later WHERE later."sessionId" = step."sessionId" AND later."turnId" = step."turnId"
        AND (later."taskId" = $4 OR later."taskId" IS NULL) AND later."ordinal" >= step."ordinal" AND later."id" <> step."id")
    LIMIT 2`,
  [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, waitId, analystTaskId, planSequence])
  return rows.length === 1 ? rows[0]?.verificationReport : undefined
}
