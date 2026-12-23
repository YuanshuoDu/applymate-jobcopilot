import { redactAgentEvent } from "@jobcopilot/shared"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, TurnQuestionStoreError } from "../turns/turn-question-contract.js"
import { readObjectiveLocationQuestionProof } from "../turns/turn-question-objective-location-choice.js"
import { completedQuestionResult, questionId, questionItemId } from "../turns/turn-question-store-guards.js"
import type { Queryable } from "./pg-store-persistence.js"
import { steeringReconciliationId, steeringReconciliationRevision, steeringReconciliationSequence } from "./steering-reconciliation-contract.js"
import { assertSteeringReconciliationCall } from "./steering-reconciliation-history.js"
import type { TaskGraphExecutionScope } from "./task-graph-command-port.js"
import { readTaskGraphConfirmedLocationSteer } from "./task-graph-confirmed-location-steer.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"
import { canonicalTaskGraphJson, taskGraphFingerprint } from "./task-graph-snapshot.js"

const ISSUANCE_EVENT = "agent.plan.objective_location_question"
const GENERATED_PLAN_ID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
type Row = Record<string, unknown>
type PlanScope = GraphIdentityScope & Readonly<{ stepId: string }>
type ConsumptionScope = PlanScope & Pick<TaskGraphExecutionScope, "parentAttemptCount">
export type ConsumedObjectiveLocationAnswer = Readonly<{
  issuanceEventId: string
  rootAttemptCount: number
  objectiveScopeDigest: string
  criterionId: string
  selectedLocation: string
  confirmedLocationSteerSequence: string | null
  inputThroughSequence: string
  askStepId: string
  askCallId: string
  askCallItemId: string
  askResultItemId: string
  waitId: string
  questionItemId: string
  questionRevision: number
  questionStartedEventId: string
  answerEventId: string
  wakeupEventId: string
  resumeEventId: string
  planStepStartedEventId: string
  planCallSequence: string
}>

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

/** Detect purpose independently of the Answer and issuance proof, so losing either cannot disable the guard. */
export async function readObjectiveLocationOptInStep(client: Queryable, scope: PlanScope): Promise<string | null | undefined> {
  const result = await client.query<Row>(`WITH marks AS (
      SELECT item."stepId" FROM "agent_items" AS item
      WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."taskId" = $3 AND item."type" = 'tool_call'
        AND item."content"->>'toolName' = 'agent.ask_user' AND item."content"->'input'->>'purpose' = $6
      UNION
      SELECT event."payload"->>'stepId' FROM "agent_events" AS event
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = $7
        AND (event."taskId" = $3 OR event."payload"->>'rootTaskId' = $3)
    )
    SELECT marks."stepId", ask."ordinal" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $4
    LEFT JOIN "agent_steps" AS plan ON plan."id" = $5 AND plan."sessionId" = session."id"
      AND plan."turnId" = turn."id" AND plan."taskId" = turn."rootTaskId"
    CROSS JOIN marks
    LEFT JOIN "agent_steps" AS ask ON ask."id" = marks."stepId" AND ask."sessionId" = session."id"
      AND ask."turnId" = turn."id" AND ask."taskId" = turn."rootTaskId"
    WHERE session."id" = $1 AND turn."id" = $2 AND turn."rootTaskId" = $3 AND turn."userId" = $4
      AND (ask."ordinal" IS NULL OR plan."id" IS NULL OR ask."ordinal" <= plan."ordinal")
    ORDER BY ask."ordinal" DESC NULLS FIRST, marks."stepId" LIMIT 2`,
  [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.stepId, OBJECTIVE_ANALYST_LOCATION_PURPOSE, ISSUANCE_EVENT])
  const [latest, preceding] = result.rows
  if (!latest) return undefined
  return steeringReconciliationId(latest.stepId) && steeringReconciliationRevision(latest.ordinal)
    && latest.ordinal !== preceding?.ordinal ? latest.stepId : null
}

async function readQuestion(client: Queryable, scope: PlanScope, askStepId: string, planCallId: string, live: boolean) {
  const result = await client.query<Row>(`SELECT question."id", question."revision", question."status", question."content",
      plan."ordinal" AS "planOrdinal", plan."inputThroughSequence", call."id" AS "planCallItemId", call."content"->'input' AS "planInput"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $4
    JOIN "agent_steps" AS ask ON ask."id" = $6 AND ask."sessionId" = session."id" AND ask."turnId" = turn."id"
      AND ask."taskId" = turn."rootTaskId" AND ask."status" = 'waiting_for_user' AND ask."attempt" = 1
    JOIN "agent_steps" AS plan ON plan."id" = $5 AND plan."sessionId" = session."id" AND plan."turnId" = turn."id"
      AND plan."taskId" = turn."rootTaskId" AND plan."attempt" = 1 AND (NOT $8::boolean OR plan."status" = 'streaming')
    JOIN "agent_items" AS question ON question."sessionId" = session."id" AND question."turnId" = turn."id"
      AND question."taskId" = turn."rootTaskId" AND question."stepId" = ask."id" AND question."type" = 'question'
    JOIN "agent_items" AS call ON call."sessionId" = session."id" AND call."turnId" = turn."id"
      AND call."taskId" = turn."rootTaskId" AND call."stepId" = plan."id" AND call."type" = 'tool_call'
      AND call."content"->>'toolCallId' = $7 AND call."content"->>'toolName' = 'agent.plan' AND call."content"->>'toolVersion' = '1'
    WHERE session."id" = $1 AND turn."id" = $2 AND turn."rootTaskId" = $3 AND turn."userId" = $4
      AND ask."ordinal" < plan."ordinal"
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS between_steps WHERE between_steps."sessionId" = session."id"
        AND between_steps."turnId" = turn."id" AND between_steps."taskId" = turn."rootTaskId"
        AND between_steps."ordinal" > ask."ordinal" AND between_steps."ordinal" < plan."ordinal")
    LIMIT 2`, [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.stepId, askStepId, planCallId, live])
  return result.rows.length === 1 ? result.rows[0] : undefined
}

type Wait = Readonly<{ waitId: string; questionItemId: string; toolCallId: string; stepId: string }>
type QuestionResumeChain = Pick<ConsumedObjectiveLocationAnswer, "questionStartedEventId" | "answerEventId" | "wakeupEventId" | "resumeEventId">
type ResumeChain = QuestionResumeChain & Pick<ConsumedObjectiveLocationAnswer, "planStepStartedEventId">
type QuestionScope = Pick<PlanScope, "sessionId" | "turnId" | "rootTaskId">

function matchesEventFields(row: Row, scope: QuestionScope, expected: Row): boolean {
  return row.sessionId === scope.sessionId && row.turnId === scope.turnId
    && Object.entries(expected).every(([key, value]) => Object.hasOwn(row, key) && canonicalTaskGraphJson(row[key]) === canonicalTaskGraphJson(value))
}

function matchesEvent(row: Row, scope: QuestionScope, expected: Row): row is Row & { id: string; idempotencyKey: string } {
  return steeringReconciliationId(row.id) && steeringReconciliationId(row.idempotencyKey) && matchesEventFields(row, scope, expected)
}

/** Wakeup is a separate broker/worker lineage. Root Step events are ordered after it but have their own causation. */
async function readResumeChain(client: Queryable, scope: PlanScope, wait: Wait, planOrdinal: number, callSequence: bigint): Promise<ResumeChain | null> {
  const stepKey = `turn:${scope.turnId}:event:step-started:${scope.stepId}`
  const result = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "sequence", "type", "actor",
      "taskId", "itemId", "correlationId", "causationId", "idempotencyKey", "payload" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND (
      ("itemId" = $3 AND "type" IN ('item.started', 'question.answered', 'turn.wakeup', 'turn.resumed'))
      OR "idempotencyKey" = $4
      OR ("type" = 'turn.resumed' AND "sequence" < $5 AND "sequence" > (
        SELECT min(start."sequence") FROM "agent_events" AS start WHERE start."sessionId" = $1 AND start."turnId" = $2
          AND start."itemId" = $3 AND start."type" = 'item.started')))
    ORDER BY "sequence" LIMIT 6`, [scope.sessionId, scope.turnId, wait.questionItemId, stepKey, callSequence.toString()])
  const [started, answer, wake, resume, step] = result.rows
  if (result.rows.length !== 5 || !started || !answer || !wake || !resume || !step) return null
  let previous = 0n
  for (const row of result.rows) {
    const sequence = steeringReconciliationSequence(row.sequence)
    if (sequence === null || sequence <= previous || sequence >= callSequence) return null
    previous = sequence
  }
  const chain = verifyObjectiveLocationQuestionResumeEvents(scope, wait, [started, answer, wake, resume])
  if (!chain || !matchesEvent(step, scope, { type: "step.started", actor: "orchestrator", taskId: scope.rootTaskId, itemId: null,
    correlationId: scope.stepId, idempotencyKey: stepKey, payload: { stepId: scope.stepId, ordinal: planOrdinal, taskId: scope.rootTaskId } })) return null
  return { ...chain, planStepStartedEventId: step.id }
}

export function verifyObjectiveLocationQuestionResumeEvents(scope: QuestionScope, wait: Wait, rows: readonly Row[]): QuestionResumeChain | null {
  const [started, answer, wake, resume] = rows
  if (rows.length !== 4 || !started || !answer || !wake || !resume) return null
  let before = 0n
  for (const row of rows) {
    const sequence = steeringReconciliationSequence(row.sequence)
    if (sequence === null || sequence <= before) return null
    before = sequence
  }
  const answerRevision = record(answer.payload)?.nextTurnRevision
  if (!steeringReconciliationRevision(answerRevision) || answerRevision === 0) return null
  const identity = { waitKind: "question", waitId: wait.waitId, itemId: wait.questionItemId, turnId: scope.turnId,
    toolCallId: wait.toolCallId, status: "answered" }
  const payload = { ...identity, nextTurnRevision: answerRevision, answerAvailable: true }
  if (!steeringReconciliationId(answer.id)) return null
  // The Broker persists Wakeup through the shared redactor, unlike the Resume written by the Worker.
  const wakeupPayload = redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing: {
    sessionId: scope.sessionId, turnId: scope.turnId, itemId: wait.questionItemId, taskId: null, actor: "user",
    correlationId: scope.turnId, causationId: answer.id, outboxTopic: "agent.turn.wakeup",
  } }).data
  if (!matchesEvent(started, scope, { type: "item.started", actor: "orchestrator", taskId: scope.rootTaskId,
    itemId: wait.questionItemId, correlationId: wait.questionItemId, causationId: wait.waitId,
    idempotencyKey: `agent-wait:${wait.questionItemId}:started`, payload: { itemId: wait.questionItemId, waitKind: "question",
      questionId: wait.waitId, toolCallId: wait.toolCallId } })
    || !matchesEvent(answer, scope, { type: "question.answered", actor: "user", taskId: null,
      itemId: wait.questionItemId, correlationId: wait.waitId, causationId: wait.questionItemId, payload })
    || !matchesEvent(wake, scope, { type: "turn.wakeup", actor: "user", taskId: null, itemId: wait.questionItemId,
      correlationId: scope.turnId, causationId: answer.id, idempotencyKey: `${answer.idempotencyKey}:wakeup`, payload: wakeupPayload })
    || !matchesEvent(resume, scope, { type: "turn.resumed", actor: "system", taskId: null, itemId: wait.questionItemId,
      correlationId: scope.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`,
      payload: { ...identity, resumedFromEventId: wake.id } })) return null
  return { questionStartedEventId: started.id, answerEventId: answer.id, wakeupEventId: wake.id, resumeEventId: resume.id }
}

/** The Root writer appends a UUID to the exact Turn and Call prefix when generating these IDs. */
function matchesHistoricalPlanId(value: unknown, prefix: string): boolean {
  if (steeringReconciliationId(value)) return true
  return typeof value === "string" && value.length === prefix.length + 36 && value.startsWith(prefix)
    && GENERATED_PLAN_ID_UUID.test(value.slice(prefix.length))
}

async function historicalPlanCallSequence(client: Queryable, scope: PlanScope, callId: string, itemId: unknown): Promise<bigint | null> {
  if (!steeringReconciliationId(scope.turnId) || !steeringReconciliationId(callId)) return null
  const prefix = `turn:${scope.turnId}`
  if (!matchesHistoricalPlanId(itemId, `${prefix}:item:tool-call:${callId}:`)) return null
  const key = `${prefix}:event:tool-started:${callId}`
  // Include a misattached exact key so the final identity check can reject it.
  const result = await client.query<Row>(`SELECT "id", "sequence", "sessionId", "turnId", "type", "actor", "taskId",
      "itemId", "correlationId", "idempotencyKey", "payload" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND ("idempotencyKey" = $3
      OR ("type" = 'tool_call.started' AND "taskId" = $4 AND "correlationId" = $5
        AND "itemId" = $6)) LIMIT 2`,
  [scope.sessionId, scope.turnId, key, scope.rootTaskId, callId, itemId])
  const [event] = result.rows
  return result.rows.length === 1 && event && matchesHistoricalPlanId(event.id, `${key}:`) && matchesEventFields(event, scope, {
    type: "tool_call.started", actor: "orchestrator", taskId: scope.rootTaskId, itemId, correlationId: callId, idempotencyKey: key,
    payload: { toolCallId: callId, toolName: "agent.plan", taskId: scope.rootTaskId },
  }) ? steeringReconciliationSequence(event.sequence) : null
}

async function readConsumption(client: Queryable, scope: ConsumptionScope, askStepId: string, planCallId: string,
  expectedRevision: number, fingerprint: string, liveCallSequence?: bigint): Promise<ConsumedObjectiveLocationAnswer | null> {
  const question = await readQuestion(client, scope, askStepId, planCallId, liveCallSequence !== undefined)
  const content = record(question?.content), planInput = record(question?.planInput)
  const askCallId = content?.toolCallId, cursor = steeringReconciliationSequence(question?.inputThroughSequence)
  if (!question || !content || question.status !== "completed" || question.revision !== 1 || content.answerAvailable !== true
    || !steeringReconciliationId(askCallId) || !steeringReconciliationRevision(question.planOrdinal)
    || cursor === null || !planInput || planInput.expectedRevision !== expectedRevision || taskGraphFingerprint(planInput) !== fingerprint) return null
  const waitId = questionId(scope, askStepId, askCallId)
  const wait = { waitId, questionItemId: questionItemId(waitId), stepId: askStepId, toolCallId: askCallId }
  if (question.id !== wait.questionItemId) return null
  const call = await completedQuestionResult(client, { ...scope, taskId: scope.rootTaskId }, askStepId, askCallId)
    .catch((error: unknown) => { if (error instanceof TurnQuestionStoreError) return null; throw error })
  if (!call) return null
  const issuance = await readObjectiveLocationQuestionProof(client, scope, wait, call, content)
  if (!issuance?.selectedLocation || issuance.receipt.rootAttemptCount !== scope.parentAttemptCount
    || issuance.receipt.graphRevisionAtAsk !== expectedRevision
    || issuance.receipt.inputThroughSequence !== cursor.toString()) return null
  const { userId, sessionId, turnId, rootTaskId } = scope
  const steer = await readTaskGraphConfirmedLocationSteer(client, { userId, sessionId, turnId, rootTaskId }, cursor)
  const expectedSteerSequence = issuance.receipt.confirmedLocationSteerSequence
  if (expectedSteerSequence === null ? steer.kind !== "absent"
    : steer.kind !== "confirmed" || steer.acceptedInputSequence.toString() !== expectedSteerSequence
      || !steer.locations.includes(issuance.selectedLocation)) return null
  const callSequence = liveCallSequence ?? await historicalPlanCallSequence(client, scope, planCallId, question.planCallItemId)
  const chain = callSequence === null ? null : await readResumeChain(client, scope, wait, question.planOrdinal, callSequence)
  if (!chain || callSequence === null) return null
  return {
    issuanceEventId: issuance.eventId, rootAttemptCount: issuance.receipt.rootAttemptCount,
    objectiveScopeDigest: issuance.receipt.objectiveScopeDigest, criterionId: issuance.receipt.criterionId,
    selectedLocation: issuance.selectedLocation, confirmedLocationSteerSequence: expectedSteerSequence, inputThroughSequence: cursor.toString(),
    askStepId, askCallId, askCallItemId: call.callItemId, askResultItemId: call.resultItemId, waitId, questionItemId: wait.questionItemId,
    questionRevision: question.revision, ...chain, planCallSequence: callSequence.toString(),
  }
}

/** Called inside the live Root plan transaction after admission fences lock the graph. */
export async function readConsumedObjectiveLocationAnswer(client: Queryable, scope: TaskGraphExecutionScope,
  askStepId: string, planCallId: string, proposal: TaskGraphProposal): Promise<ConsumedObjectiveLocationAnswer | null> {
  const callSequence = await assertSteeringReconciliationCall(client, scope, planCallId, "revise", proposal.expectedRevision)
  return callSequence === null ? null : readConsumption(client, scope, askStepId, planCallId,
    proposal.expectedRevision, taskGraphFingerprint(proposal), callSequence)
}

/** Rebind the same admitted source after the Root Step has closed, without accepting a fabricated lease. */
export async function revalidateConsumedObjectiveLocationAnswer(client: Queryable, scope: ConsumptionScope,
  askStepId: string, planCallId: string, expectedRevision: number, fingerprint: string): Promise<ConsumedObjectiveLocationAnswer | null> {
  return readConsumption(client, scope, askStepId, planCallId, expectedRevision, fingerprint)
}
