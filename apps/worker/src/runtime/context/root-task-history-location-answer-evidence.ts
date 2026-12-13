import type pg from "pg"
import { redactAgentEvent } from "@jobcopilot/shared"
import {
  steeringReconciliationId, steeringReconciliationRevision, steeringReconciliationSequence,
} from "../subagents/steering-reconciliation-contract.js"
import { canonicalTaskGraphJson } from "../subagents/task-graph-snapshot.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, TurnQuestionStoreError } from "../turns/turn-question-contract.js"
import { readObjectiveLocationQuestionProof } from "../turns/turn-question-objective-location-choice.js"
import { hasQuestionPauseEvents } from "../turns/turn-question-store-cancellation.js"
import { completedQuestionResult, questionId, questionItemId } from "../turns/turn-question-store-guards.js"
import type { TurnQuestionPlanningReadOwner, TurnQuestionPlanningWaitRef } from "../turns/turn-question-planning-contract.js"
import type { RootTaskHistoryFenceInput } from "./root-task-history-fence.js"

const LOCATION_ISSUANCE = "agent.plan.objective_location_question"
const MAX_NATIVE_WAITS = 8
type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Scope = Pick<RootTaskHistoryFenceInput, "lease" | "rootTaskId" | "rootAttemptCount" | "stepId">
type Evidence = "no_location_answer" | "location_answer_resumed" | "unavailable"

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

/** Independently nominate typed calls and issuances so the loss of either witness cannot re-enable history. */
async function readExpectedWaits(client: Queryable, scope: Scope) {
  const { lease, rootTaskId, stepId } = scope
  return client.query<Row>(`WITH current_step AS (
    SELECT step."ordinal", turn."revision"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $4
    JOIN "agent_steps" AS step ON step."id" = $5 AND step."sessionId" = session."id"
      AND step."turnId" = turn."id" AND step."taskId" = turn."rootTaskId"
      AND step."attempt" = 1 AND step."status" = 'streaming'
    WHERE session."id" = $1 AND turn."id" = $2 AND turn."rootTaskId" = $3 AND turn."userId" = $4
      AND turn."leaseOwnerId" = $6 AND turn."leaseVersion" = $7 AND turn."status" = 'in_progress'
  ), marks AS (
    SELECT item."stepId", item."content"->>'toolCallId' AS "toolCallId", FALSE AS "issued" FROM "agent_items" AS item
    WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."taskId" = $3 AND item."type" = 'tool_call'
      AND item."content"->>'toolName' = 'agent.ask_user' AND item."content"->'input'->>'purpose' = $8
    UNION ALL
    SELECT event."payload"->>'stepId', event."payload"->>'toolCallId', TRUE FROM "agent_events" AS event
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = $9
      AND (event."taskId" = $3 OR event."payload"->>'rootTaskId' = $3)
  )
  SELECT active."ordinal" AS "currentOrdinal", active."revision" AS "turnRevision", candidate.*
  FROM current_step AS active LEFT JOIN LATERAL (
    SELECT marks."stepId", marks."toolCallId", bool_or(marks."issued") AS "issued",
      ask."ordinal" AS "askOrdinal", ask."status" AS "askStatus", ask."attempt" AS "askAttempt",
      ask."errorCode" AS "askError", TRUE AS "expected"
    FROM marks LEFT JOIN "agent_steps" AS ask ON ask."id" = marks."stepId" AND ask."sessionId" = $1
      AND ask."turnId" = $2 AND ask."taskId" = $3
    WHERE ask."ordinal" IS NULL OR ask."ordinal" <= active."ordinal"
    GROUP BY marks."stepId", marks."toolCallId", ask."ordinal", ask."status", ask."attempt", ask."errorCode"
    ORDER BY ask."ordinal" DESC NULLS FIRST, marks."stepId", marks."toolCallId" LIMIT $10
  ) AS candidate ON TRUE`, [lease.sessionId, lease.turnId, rootTaskId, lease.userId, stepId, lease.ownerId,
    lease.leaseVersion, OBJECTIVE_ANALYST_LOCATION_PURPOSE, LOCATION_ISSUANCE, MAX_NATIVE_WAITS + 1])
}

function eventMatches(row: Row, owner: TurnQuestionPlanningReadOwner, expected: Row): row is Row & { id: string; idempotencyKey: string } {
  return row.sessionId === owner.sessionId && row.turnId === owner.turnId
    && steeringReconciliationId(row.id) && steeringReconciliationId(row.idempotencyKey)
    && Object.entries(expected).every(([key, value]) => Object.hasOwn(row, key)
      && canonicalTaskGraphJson(row[key]) === canonicalTaskGraphJson(value))
}

async function readWaitEvents(client: Queryable, owner: TurnQuestionPlanningReadOwner, wait: TurnQuestionPlanningWaitRef,
  stepId: string, issuanceId: string | null) {
  const stepKey = `turn:${owner.turnId}:event:step-started:${stepId}`
  const result = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "sequence", "type", "actor",
      "taskId", "itemId", "correlationId", "causationId", "idempotencyKey", "payload" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND ("id" = $3 OR "idempotencyKey" = $4
      OR ("type" = 'step.started' AND "taskId" = $5 AND "correlationId" = $6)
      OR (("type" IN ('item.started', 'question.answered', 'turn.wakeup', 'turn.resumed')
        OR ($3::text IS NULL AND "type" = 'question.cancelled')) AND (
        "itemId" = $7 OR "payload"->>'waitId' = $8 OR ("type" = 'question.answered' AND "correlationId" = $8))))
    ORDER BY "sequence" LIMIT 7`,
  [owner.sessionId, owner.turnId, issuanceId, stepKey, owner.rootTaskId, stepId, wait.questionItemId, wait.waitId])
  return { rows: result.rows, stepKey }
}

function matchesCurrentStep(row: Row, owner: TurnQuestionPlanningReadOwner, stepId: string, stepKey: string, ordinal: unknown): boolean {
  return eventMatches(row, owner, { type: "step.started", actor: "orchestrator", taskId: owner.rootTaskId,
    itemId: null, correlationId: stepId, idempotencyKey: stepKey, payload: { stepId, ordinal, taskId: owner.rootTaskId } })
}

function matchesCancelledToolItem(item: Row | undefined, owner: TurnQuestionPlanningReadOwner,
  wait: TurnQuestionPlanningWaitRef, content: Row): item is Row & { id: string } {
  return item !== undefined && steeringReconciliationId(item.id) && item.stepId === wait.stepId
    && item.taskId === owner.rootTaskId && item.status === "interrupted"
    && canonicalTaskGraphJson(item.content) === canonicalTaskGraphJson(content)
}

/** A pre-issuance pause can leave a typed call without ever opening a Question. */
async function hasPreIssuanceCancellation(client: Queryable, scope: Scope, owner: TurnQuestionPlanningReadOwner,
  wait: TurnQuestionPlanningWaitRef, currentOrdinal: unknown): Promise<boolean> {
  const { stepId, toolCallId, waitId, questionItemId: itemId } = wait
  const { rows } = await client.query<Row>(`SELECT "id", "stepId", "taskId", "type", "status", "content"
    FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND ("id" = $3 OR ("stepId" = $4 AND (
      ("type" = 'question' AND ("content"->>'toolCallId' = $5 OR "content"->>'questionId' = $6))
      OR ("taskId" = $7 AND "type" IN ('tool_call', 'tool_result') AND "content"->>'toolCallId' = $5)
    ))) LIMIT 3`, [owner.sessionId, owner.turnId, itemId, stepId, toolCallId, waitId, owner.rootTaskId])
  const call = rows.find(row => row.type === "tool_call"), result = rows.find(row => row.type === "tool_result")
  const cancelled = { toolCallId, status: "cancelled", errorCode: null }
  if (rows.length !== (result ? 2 : 1)
    || !matchesCancelledToolItem(call, owner, wait, { ...cancelled, toolName: "agent.ask_user", toolVersion: "1",
      input: { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE } })
    || (result && !matchesCancelledToolItem(result, owner, wait, { ...cancelled, output: null }))) return false

  const { rows: events, stepKey } = await readWaitEvents(client, owner, wait, scope.stepId, null)
  if (events.length !== 1 || !events[0] || !matchesCurrentStep(events[0], owner, scope.stepId, stepKey, currentOrdinal)) return false
  return hasQuestionPauseEvents(client, { ...scope.lease, kind: "turn", rootTaskId: owner.rootTaskId, taskId: owner.rootTaskId },
    stepId, toolCallId, call.id, result ? String(result.id) : null)
}

function orderedEvents(rows: readonly Row[]): boolean {
  let previous = 0n
  for (const row of rows) {
    const sequence = steeringReconciliationSequence(row.sequence)
    if (sequence === null || sequence <= previous) return false
    previous = sequence
  }
  return true
}

function matchesAnswerAndResume(answer: Row, wake: Row, resume: Row, owner: TurnQuestionPlanningReadOwner,
  wait: TurnQuestionPlanningWaitRef, turnRevision: number): boolean {
  const nextTurnRevision = record(answer.payload)?.nextTurnRevision
  if (!steeringReconciliationRevision(nextTurnRevision) || nextTurnRevision === 0 || nextTurnRevision >= turnRevision) return false
  const { turnId, sessionId } = owner, { questionItemId: itemId, waitId, toolCallId } = wait
  const identity = { waitKind: "question", waitId, itemId, turnId, toolCallId, status: "answered" }
  const payload = { ...identity, nextTurnRevision, answerAvailable: true }
  if (!eventMatches(answer, owner, { type: "question.answered", actor: "user", taskId: null,
    itemId, correlationId: waitId, causationId: itemId, payload })) return false
  const wakeRouting = { sessionId, turnId, itemId, taskId: null, actor: "user" as const,
    correlationId: turnId, causationId: answer.id, outboxTopic: "agent.turn.wakeup" }
  const redacted = redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing: wakeRouting }).data
  return eventMatches(wake, owner, { type: "turn.wakeup", actor: "user", taskId: null, itemId, correlationId: turnId,
    causationId: answer.id, idempotencyKey: `${answer.idempotencyKey}:wakeup`, payload: redacted })
    && eventMatches(resume, owner, { type: "turn.resumed", actor: "system", taskId: null, itemId, correlationId: turnId,
      causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`, payload: { ...identity, resumedFromEventId: wake.id } })
}

async function readWaitEvidence(client: Queryable, scope: Scope, owner: TurnQuestionPlanningReadOwner,
  wait: TurnQuestionPlanningWaitRef, mark: Row): Promise<Evidence> {
  const { stepId, questionItemId: itemId, toolCallId, waitId } = wait
  const items = await client.query<Row>(`SELECT "id", "stepId", "taskId", "type", "status", "revision", "content"
    FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND ("id" = $3 OR
      ("stepId" = $4 AND "type" = 'question' AND ("content"->>'toolCallId' = $5 OR "content"->>'questionId' = $6))) LIMIT 2`,
  [owner.sessionId, owner.turnId, itemId, stepId, toolCallId, waitId])
  const [item] = items.rows, content = record(item?.content)
  if (items.rows.length !== 1 || !item || item.id !== itemId || item.stepId !== stepId
    || item.taskId !== owner.rootTaskId || item.type !== "question" || !content) return "unavailable"
  const answered = item.status === "completed" && item.revision === 1 && content.answerAvailable === true
  const unanswered = (item.status === "started" && item.revision === 0 || item.status === "failed" || item.status === "interrupted")
    && content.answerAvailable === false && content.answer === null
  if (!answered && !unanswered) return "unavailable"
  const call = await completedQuestionResult(client, { ...owner, taskId: owner.rootTaskId }, stepId, toolCallId)
  const issuance = await readObjectiveLocationQuestionProof(client, owner, wait, call, content)
  if (!issuance || issuance.receipt.rootAttemptCount !== scope.rootAttemptCount
    || (answered ? !issuance.selectedLocation : issuance.selectedLocation !== null)) return "unavailable"
  const { rows, stepKey } = await readWaitEvents(client, owner, wait, scope.stepId, issuance.eventId)
  if (rows.length !== (answered ? 6 : 3) || !orderedEvents(rows)) return "unavailable"
  const [issued, started] = rows, step = rows[rows.length - 1]
  if (!issued || !started || !step || !eventMatches(issued, owner, { id: issuance.eventId, type: LOCATION_ISSUANCE })
    || !eventMatches(started, owner, { type: "item.started", actor: "orchestrator", taskId: owner.rootTaskId,
      itemId, correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
      payload: { itemId, waitKind: "question", questionId: waitId, toolCallId } })
    || !matchesCurrentStep(step, owner, scope.stepId, stepKey, mark.currentOrdinal)) return "unavailable"
  if (!answered) return "no_location_answer"
  const [, , answer, wake, resume] = rows
  return answer && wake && resume && steeringReconciliationRevision(mark.turnRevision)
    && matchesAnswerAndResume(answer, wake, resume, owner, wait, mark.turnRevision) ? "location_answer_resumed" : "unavailable"
}

/** Private read under the caller's locked history fence, before the next Root model request. */
export async function readRootTaskHistoryLocationAnswerEvidence(client: Queryable, scope: Scope): Promise<Evidence> {
  const { userId, sessionId, turnId } = scope.lease, owner = { userId, sessionId, turnId, rootTaskId: scope.rootTaskId }
  const { rows } = await readExpectedWaits(client, scope)
  if (rows.length === 1 && rows[0]?.expected === null) return "no_location_answer"
  if (rows.length === 0 || rows.length > MAX_NATIVE_WAITS || new Set(rows.map(row => row.stepId)).size !== rows.length) return "unavailable"
  for (const mark of rows) {
    if (mark.expected !== true || !steeringReconciliationId(mark.stepId) || !steeringReconciliationId(mark.toolCallId)
      || mark.askAttempt !== 1 || !steeringReconciliationRevision(mark.askOrdinal)
      || !steeringReconciliationRevision(mark.currentOrdinal) || mark.askOrdinal >= mark.currentOrdinal) return "unavailable"
    const waitId = questionId(owner, mark.stepId, mark.toolCallId)
    const wait = { stepId: mark.stepId, toolCallId: mark.toolCallId, waitId, questionItemId: questionItemId(waitId) }
    if (mark.askStatus === "interrupted" && mark.askError === "session_pause_requested" && mark.issued === false) {
      if (!await hasPreIssuanceCancellation(client, scope, owner, wait, mark.currentOrdinal)) return "unavailable"
      continue
    }
    if (mark.askStatus !== "waiting_for_user") return "unavailable"
    const evidence = await readWaitEvidence(client, scope, owner, wait, mark)
      .catch((error: unknown) => { if (error instanceof TurnQuestionStoreError) return "unavailable" as const; throw error })
    if (evidence !== "no_location_answer") return evidence
  }
  return "no_location_answer"
}
