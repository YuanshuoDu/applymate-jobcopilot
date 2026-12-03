import type pg from "pg"
import { isDeepStrictEqual } from "node:util"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT } from "../subagents/task-graph-analyst-location-binding.js"
import { readTaskGraphConfirmedLocationSteerAtSequence } from "../subagents/task-graph-confirmed-location-steer.js"
import { steeringReconciliationId, steeringReconciliationSequence } from "../subagents/steering-reconciliation-contract.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, TurnQuestionStoreError } from "../turns/turn-question-contract.js"
import { readObjectiveLocationQuestionProof } from "../turns/turn-question-objective-location-choice.js"
import type { TurnQuestionPlanningWaitRef } from "../turns/turn-question-planning-contract.js"
import { completedQuestionResult, questionId, questionItemId } from "../turns/turn-question-store-guards.js"
import type { RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { resolveRootTaskVerificationRequirements } from "./root-task-objective.js"

const LOCATION_ISSUANCE = "agent.plan.objective_location_question"
const MAX_SCOPE_MARKS = 8
const ANSWER_EVENTS = ["question.answered", "turn.wakeup", "turn.resumed"]
type Client = Pick<pg.PoolClient, "query">
type Source = RootTaskHistoryEligibleSourceTuple
type Wait = TurnQuestionPlanningWaitRef
type Row = Record<string, unknown>

async function readTerminalMarks(client: Client, source: Source, terminalSequence: bigint): Promise<readonly Row[]> {
  const result = await client.query<Row>(`WITH owned_terminal AS (
    SELECT turn."userId", turn."sessionId", turn."id" AS "turnId", root."id" AS "rootTaskId", root."attemptCount",
      terminal_step."inputThroughSequence" AS "terminalInputThroughSequence",
      to_jsonb(ARRAY(
        SELECT jsonb_build_object('sequence', event."sequence"::text, 'inputSequence', event."payload"->>'acceptedInputSequence')
        FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $3 AND event."type" = $13
        ORDER BY event."sequence" LIMIT $12
      )) AS "locationSteers"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $2
      AND session."status" NOT IN ('aborted', 'archived')
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id" AND root."status" = turn."status"
      AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
    JOIN "agent_events" AS receipt ON receipt."id" = turn."terminalEventId" AND receipt."taskId" = root."id"
      AND receipt."sessionId" = turn."sessionId" AND receipt."turnId" = turn."id"
      AND receipt."type" = 'turn.' || turn."status" AND receipt."actor" = 'orchestrator'
    LEFT JOIN "agent_steps" AS terminal_step ON receipt."type" = 'turn.completed' AND terminal_step."id" = receipt."correlationId"
      AND terminal_step."sessionId" = $1 AND terminal_step."turnId" = $3 AND terminal_step."taskId" = $4
      AND terminal_step."status" = 'completed' AND terminal_step."attempt" = root."attemptCount"
    WHERE turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" = $3 AND root."id" = $4
      AND turn."status" IN ('completed', 'failed', 'interrupted') AND receipt."id" = $5
      AND turn."terminalWitnessEventId" = $6 AND turn."terminalWitnessXid8" = $7::xid8 AND receipt."sequence" = $8::bigint
  ), marks AS (
    SELECT item."stepId", item."content"->>'toolCallId' AS "toolCallId", FALSE AS "issued", FALSE AS "late"
    FROM "agent_items" AS item
    WHERE item."sessionId" = $1 AND item."turnId" = $3 AND item."taskId" = $4 AND (
      (item."type" = 'tool_call' AND item."content"->>'toolName' = 'agent.ask_user' AND item."content"->'input'->>'purpose' = $9)
      OR (item."type" = 'question' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item."content"->'options') = 'array'
          THEN item."content"->'options' ELSE '[]'::jsonb END) AS choice(option)
        WHERE starts_with(choice.option->>'value', 'objective-location:v1_')
      )))
    UNION ALL
    SELECT event."payload"->>'stepId', event."payload"->>'toolCallId', TRUE, event."sequence" >= $8::bigint
    FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $3 AND event."type" = $10
      AND (event."taskId" = $4 OR event."payload"->>'rootTaskId' = $4)
    UNION ALL
    SELECT NULL, NULL, TRUE, FALSE FROM "agent_events" AS event
      WHERE event."sessionId" = $1 AND event."turnId" = $3 AND event."type" = $11
  )
  SELECT owned_terminal.*, candidate.*
  FROM owned_terminal LEFT JOIN LATERAL (
    SELECT marks."stepId", marks."toolCallId", bool_or(marks."issued") AS "issued", bool_or(marks."late") AS "late",
      ask."status" AS "askStatus", ask."attempt" AS "askAttempt", ask."errorCode" AS "askError", TRUE AS "expected"
    FROM marks LEFT JOIN "agent_steps" AS ask ON ask."id" = marks."stepId" AND ask."sessionId" = $1
      AND ask."turnId" = $3 AND ask."taskId" = $4
    GROUP BY marks."stepId", marks."toolCallId", ask."status", ask."attempt", ask."errorCode"
    ORDER BY marks."stepId", marks."toolCallId" LIMIT $12
  ) AS candidate ON TRUE`, [
    source.sessionId, source.userId, source.turnId, source.rootTaskId, source.terminalEventId, source.witnessEventId,
    source.xid8, terminalSequence.toString(), OBJECTIVE_ANALYST_LOCATION_PURPOSE, LOCATION_ISSUANCE,
    OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, MAX_SCOPE_MARKS + 1, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
  ])
  return result.rows
}

async function relatedItems(client: Client, source: Source, wait: Wait, includeTools: boolean): Promise<readonly Row[]> {
  const result = await client.query<Row>(`SELECT "id", "stepId", "taskId", "type", "status", "revision", "content"
    FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND ("id" = $3 OR ("stepId" = $4 AND (
      ("type" = 'question' AND ("content"->>'toolCallId' = $5 OR "content"->>'questionId' = $6))
      OR ($8::boolean AND "taskId" = $7 AND "type" IN ('tool_call', 'tool_result') AND "content"->>'toolCallId' = $5)
    ))) LIMIT 3`, [
    source.sessionId, source.turnId, wait.questionItemId, wait.stepId, wait.toolCallId, wait.waitId, source.rootTaskId, includeTools,
  ])
  return result.rows
}

async function hasWaitEvents(client: Client, source: Source, wait: Wait, types: readonly string[]): Promise<boolean> {
  const result = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "type" = ANY($6::text[]) AND ("itemId" = $3 OR "payload"->>'waitId' = $4
      OR "payload"->>'toolCallId' = $5 OR "correlationId" = $4) LIMIT 1`,
  [source.sessionId, source.turnId, wait.questionItemId, wait.waitId, wait.toolCallId, types])
  return result.rows.length > 0
}

function cancelledItem(item: Row | undefined, source: Source, wait: Wait, content: Row): item is Row & { id: string } {
  return !!item && steeringReconciliationId(item.id) && item.stepId === wait.stepId
    && item.taskId === source.rootTaskId && item.status === "interrupted" && isDeepStrictEqual(item.content, content)
}

async function confirmedPreIssuanceCancellation(client: Client, source: Source, wait: Wait, terminalSequence: bigint): Promise<boolean> {
  const { stepId, toolCallId, waitId } = wait
  const items = await relatedItems(client, source, wait, true)
  const call = items.find(row => row.type === "tool_call"), result = items.find(row => row.type === "tool_result")
  const cancelled = { toolCallId, status: "cancelled", errorCode: null }
  const callContent = { ...cancelled, toolName: "agent.ask_user", toolVersion: "1" }
  const resultContent = { ...cancelled, output: null }
  if (items.length !== (result ? 2 : 1)
    || !cancelledItem(call, source, wait, { ...callContent, input: { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE } })
    || (result && !cancelledItem(result, source, wait, resultContent))) return false

  const base = `turn:${source.turnId}:event:question-pause:${waitId}`
  const keys = [`${base}:call`, `${base}:item`, `${base}:result`, `${base}:step`]
  const found = await client.query<Row>(`SELECT "id", "sequence", "itemId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "idempotencyKey" = ANY($4::text[])
    ORDER BY "sequence" LIMIT 5`, [source.sessionId, source.turnId, source.rootTaskId, keys])
  const [callEvent] = found.rows
  if (!callEvent || !(callEvent.causationId === null || steeringReconciliationId(callEvent.causationId))) return false
  const callEventId = `agent-question-pause-call-${waitId}`, itemEventId = `agent-question-pause-item-${waitId}`
  const resultEventId = `agent-question-pause-result-${waitId}`
  const expected = [
    { id: callEventId, type: "tool_call.failed", itemId: call.id, correlationId: toolCallId, causationId: callEvent.causationId,
      idempotencyKey: keys[0], payload: { ...cancelled, toolName: "agent.ask_user", taskId: source.rootTaskId } },
    { id: itemEventId, type: "item.delta", itemId: call.id, correlationId: call.id, causationId: callEventId,
      idempotencyKey: keys[1], payload: { itemId: call.id, status: "interrupted", content: callContent } },
    ...(result ? [{ id: resultEventId, type: "item.delta", itemId: result.id, correlationId: result.id, causationId: itemEventId,
      idempotencyKey: keys[2], payload: { itemId: result.id, status: "interrupted", content: resultContent } }] : []),
    { id: `agent-question-pause-step-${waitId}`, type: "step.completed", itemId: null, correlationId: stepId,
      causationId: result ? resultEventId : itemEventId, idempotencyKey: keys[3],
      payload: { stepId, status: "interrupted", errorCode: "session_pause_requested", toolCallCount: 1, taskId: source.rootTaskId } },
  ]
  let previous = 0n
  if (found.rows.length !== expected.length) return false
  for (const [index, { sequence, ...event }] of found.rows.entries()) {
    const position = steeringReconciliationSequence(sequence)
    if (position === null || position <= previous || position >= terminalSequence
      || !isDeepStrictEqual(event, { ...expected[index], actor: "orchestrator" })) return false
    previous = position
  }
  return !await hasWaitEvents(client, source, wait, ["item.started", "question.cancelled", ...ANSWER_EVENTS])
}

async function issuedWithoutAnswer(client: Client, source: Source, wait: Wait, attempt: number): Promise<boolean> {
  const items = await relatedItems(client, source, wait, false)
  const item = items[0], content = item?.content
  if (items.length !== 1 || !item || item.id !== wait.questionItemId || item.stepId !== wait.stepId
    || item.taskId !== source.rootTaskId || item.type !== "question"
    || !content || typeof content !== "object" || Array.isArray(content)) return false
  const projection = content as Row
  const answered = item.status === "completed" && item.revision === 1 && projection.answerAvailable === true
  const closed = (item.status === "failed" || item.status === "interrupted") && projection.answerAvailable === false
  if (!answered && !closed) return false
  const call = await completedQuestionResult(client, { ...source, taskId: source.rootTaskId }, wait.stepId, wait.toolCallId)
  const receipt = await readObjectiveLocationQuestionProof(client, source, wait, call, projection)
  return receipt?.receipt.rootAttemptCount === attempt && closed && receipt.selectedLocation === null
    && !await hasWaitEvents(client, source, wait, ANSWER_EVENTS)
}

async function steersPreserveStarterScope(client: Client, source: Source, terminal: Row, terminalSequence: bigint,
  starterLocations: readonly string[] | undefined): Promise<boolean> {
  const marks = terminal.locationSteers
  if (!Array.isArray(marks) || marks.length > MAX_SCOPE_MARKS) return false
  if (!marks.length) return true
  const cutoff = steeringReconciliationSequence(terminal.terminalInputThroughSequence)
  if (!starterLocations || cutoff === null || cutoff >= terminalSequence) return false

  const { userId, sessionId, turnId, rootTaskId } = source
  const owner = { userId, sessionId, turnId, rootTaskId }
  const seen = new Set<bigint>()
  let previous = 0n
  for (const mark of marks) {
    if (!mark || typeof mark !== "object" || Array.isArray(mark)) return false
    const eventSequence = steeringReconciliationSequence(mark.sequence)
    const inputSequence = steeringReconciliationSequence(mark.inputSequence)
    if (eventSequence === null || eventSequence <= previous || eventSequence >= terminalSequence
      || inputSequence === null || inputSequence >= eventSequence || inputSequence > cutoff || seen.has(inputSequence)) return false
    previous = eventSequence
    seen.add(inputSequence)
    const steer = await readTaskGraphConfirmedLocationSteerAtSequence(client, owner, cutoff, inputSequence)
    if (steer.kind !== "confirmed" || !isDeepStrictEqual(steer.locations, starterLocations)) return false
  }
  return true
}

/** The certified key describes the starter scope. Admit only sources proved to have kept it. */
export async function terminalHistorySourcePreservesLocationScope(client: Client, source: Source, terminalSequence: bigint,
  turnInput: unknown): Promise<boolean> {
  const requirements = resolveRootTaskVerificationRequirements(turnInput)
  if (requirements.status === "invalid") return false
  const locations = requirements.status === "valid" ? requirements.requirements.filter(item => item.kind === "candidate_location_in") : []
  const rows = await readTerminalMarks(client, source, terminalSequence)
  const [terminal] = rows
  if (!terminal || rows.length > MAX_SCOPE_MARKS || new Set(rows.map(row => row.stepId)).size !== rows.length
    || rows.some(row => row.userId !== source.userId || row.sessionId !== source.sessionId || row.turnId !== source.turnId
      || row.rootTaskId !== source.rootTaskId)) return false
  if (!await steersPreserveStarterScope(client, source, terminal, terminalSequence,
    locations.length === 1 ? locations[0]?.locations : undefined)) return false
  if (rows.length === 1 && terminal.expected === null) return terminal.stepId === null && terminal.toolCallId === null
  for (const mark of rows) {
    const { stepId, toolCallId, attemptCount } = mark
    if (mark.expected !== true || mark.late !== false || !steeringReconciliationId(stepId) || !steeringReconciliationId(toolCallId)
      || typeof attemptCount !== "number" || !Number.isSafeInteger(attemptCount) || attemptCount < 1 || mark.askAttempt !== attemptCount) return false
    const waitId = questionId(source, stepId, toolCallId)
    const wait = { stepId, toolCallId, waitId, questionItemId: questionItemId(waitId) }
    if (mark.issued === false && mark.askStatus === "interrupted" && mark.askError === "session_pause_requested") {
      if (!await confirmedPreIssuanceCancellation(client, source, wait, terminalSequence)) return false
    } else {
      if (mark.issued !== true || mark.askStatus !== "waiting_for_user") return false
      try {
        if (!await issuedWithoutAnswer(client, source, wait, attemptCount)) return false
      } catch (error) {
        if (error instanceof TurnQuestionStoreError) return false
        throw error
      }
    }
  }
  return true
}
