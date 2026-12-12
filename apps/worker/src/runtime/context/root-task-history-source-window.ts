import { scheduledAutomationHistoryCompatibilitySql } from "../subagents/scheduled-automation-snapshot.js"
import { ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION } from "./root-task-history-chronology-witness.js"

export type RootTaskHistoryCrossSessionWindowInput = Readonly<{
  currentSessionId: string; userId: string; currentTurnId: string; currentStartXid8: string
  scheduledCriteria: string | null; objectiveDigest: string; semanticsVersion: number; canonicalOrigin: string
  limit: number
  afterCursor?: RootTaskHistoryCrossSessionCursor
}>

export type RootTaskHistoryCrossSessionCursor = Readonly<{
  xid8: string; turnId: string; terminalEventId: string; witnessEventId: string
}>

const MAX_PAGE_SIZE = 64

/** Necessary graph-item identity for all production history consumers; loadTaskGraph still validates its contents. */
export const ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM "agent_items" AS graph_item
  JOIN "agent_turns" AS graph_turn ON graph_turn."id" = graph_item."turnId"
    AND graph_turn."sessionId" = graph_item."sessionId"
  JOIN "agent_sessions" AS graph_session ON graph_session."id" = graph_item."sessionId"
  WHERE graph_item."id" = ('task-graph-' || encode(sha256(convert_to(turn."rootTaskId", 'UTF8')), 'hex'))
    AND graph_item."sessionId" = turn."sessionId" AND graph_item."turnId" = turn."id"
    AND graph_item."taskId" = turn."rootTaskId" AND graph_item."type" = 'task_graph'
    AND graph_turn."userId" = $2 AND graph_session."userId" = $2
)`

function validIntent(json: string): string {
  return `(jsonb_typeof(${json}) = 'object' AND ${json} ?& ARRAY['kind','version']
    AND (${json} - 'kind' - 'version') = '{}'::jsonb
    AND ${json}->>'kind' = 'interactive_discovery_shortlist' AND ${json}->'version' = '1'::jsonb)`
}

function canonicalOriginMatches(parameter: string): string {
  const input = `turn."input"`, nested = `(${input}->'input')`, source = `turn."source"`
  const outerIntent = `(${input}->'intent')`, nestedIntent = `(${nested}->'intent')`
  return `CASE
    WHEN jsonb_typeof(${input}) IS DISTINCT FROM 'object' THEN FALSE
    WHEN ${input} ? 'input' AND jsonb_typeof(${nested}) IS DISTINCT FROM 'object' THEN FALSE
    WHEN ${source} IS NULL OR ${source} = '' OR ${source} ~ '^[[:space:]]|[[:space:]]$' THEN FALSE
    WHEN ${input} ? 'intent' AND NOT ${validIntent(outerIntent)} THEN FALSE
    WHEN ${nested} ? 'intent' AND NOT ${validIntent(nestedIntent)} THEN FALSE
    WHEN ${input} ? 'intent' OR ${nested} ? 'intent'
      THEN jsonb_build_array(${source}, 'interactive_discovery_shortlist', 1) = ${parameter}::jsonb
    ELSE jsonb_build_array(${source}, 'none') = ${parameter}::jsonb
  END`
}

function footprintOriginMatches(parameter: string): string {
  const input = `turn."input"`, nested = `(${input}->'input')`, source = `turn."source"`
  const outerIntent = `(${input}->'intent')`, nestedIntent = `(${nested}->'intent')`
  const validObjectiveIntent = (json: string) => `(CASE
    WHEN jsonb_typeof(${json}) = 'object' THEN (${json} ?& ARRAY['kind','version']
      AND (${json} - 'kind' - 'version') = '{}'::jsonb
      AND ${json}->>'kind' = 'objective_task_graph_execution' AND ${json}->'version' = '1'::jsonb)
    ELSE FALSE
  END)`
  return `CASE
    WHEN ${source} IS DISTINCT FROM 'user' THEN FALSE
    WHEN jsonb_typeof(${input}) IS DISTINCT FROM 'object' THEN FALSE
    WHEN ${input} ? 'input' AND jsonb_typeof(${nested}) IS DISTINCT FROM 'object' THEN FALSE
    WHEN ${input} ? 'intent' AND NOT ${validObjectiveIntent(outerIntent)} THEN FALSE
    WHEN ${nested} ? 'intent' AND NOT ${validObjectiveIntent(nestedIntent)} THEN FALSE
    WHEN ${input} ? 'intent' OR ${nested} ? 'intent'
      THEN jsonb_build_array(${source}, 'objective_task_graph_execution', 1) = ${parameter}::jsonb
    ELSE FALSE
  END`
}

/** Builds a total-order page; complete witness counts precede the cursor and the sentinel is metadata only. */
function buildCrossSessionWindow(input: RootTaskHistoryCrossSessionWindowInput, originMatches: (parameter: string) => string): Readonly<{
  sql: string; values: readonly unknown[]
}> {
  const compatibility = scheduledAutomationHistoryCompatibilitySql("$5")
  const origin = originMatches("$8")
  const limit = Number.isFinite(input.limit) ? Math.min(MAX_PAGE_SIZE, Math.max(0, Math.floor(input.limit))) : 0
  const cursorFilter = input.afterCursor ? `WHERE ((candidate."terminalWitnessXid8")::numeric,
        candidate."turnId" COLLATE "C", candidate."terminalEventId" COLLATE "C",
        candidate."terminalWitnessEventId" COLLATE "C")
        < ($10::numeric, $11::text COLLATE "C", $12::text COLLATE "C", $13::text COLLATE "C")` : ""
  const cursorValues = input.afterCursor ? [input.afterCursor.xid8, input.afterCursor.turnId,
    input.afterCursor.terminalEventId, input.afterCursor.witnessEventId] : []
  return {
    sql: `WITH eligible_candidates AS (
      SELECT event."id" AS "terminalEventId", event."sessionId", event."turnId", event."taskId", event."sequence",
        witness."id" AS "terminalWitnessEventId", witness.payload->>'xid8' AS "terminalWitnessXid8",
        COUNT(*) OVER (PARTITION BY event."id") AS "terminalWitnessCount"
      FROM "agent_events" AS event
      JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
      JOIN "sub_agent_tasks" AS task ON task."id" = turn."rootTaskId" AND task."sessionId" = turn."sessionId"
        AND task."turnId" = turn."id" AND task."rootTaskId" = task."id"
      JOIN "agent_sessions" AS current_session ON current_session."id" = $1 AND current_session."userId" = $2
        AND current_session."status" NOT IN ('aborted', 'archived')
      JOIN "agent_sessions" AS source_session ON source_session."id" = event."sessionId"
        AND source_session."userId" = $2 AND source_session."status" NOT IN ('aborted', 'archived')
      JOIN "agent_outbox" AS terminal_dispatch ON terminal_dispatch."id" = ('agent-outbox-' || event."id")
        AND terminal_dispatch."topic" = 'agent.events' AND terminal_dispatch."aggregateId" = event."sessionId"
        AND terminal_dispatch."idempotencyKey" = ('agent-event:' || event."id")
        AND terminal_dispatch."payload" = jsonb_build_object('eventId', event."id", 'sessionId', event."sessionId",
          'turnId', event."turnId", 'taskId', event."taskId", 'itemId', event."itemId", 'sequence', event."sequence"::text,
          'type', event."type", 'actor', event."actor", 'correlationId', event."correlationId",
          'causationId', event."causationId", 'idempotencyKey', event."idempotencyKey", 'payload', event.payload)
      JOIN "agent_events" AS witness ON witness."sessionId" = event."sessionId" AND witness."turnId" = event."turnId"
        AND witness."taskId" = event."taskId" AND witness."itemId" IS NULL
        AND witness."type" = 'agent.plan.root_task_history_chronology_witness' AND witness."actor" = 'orchestrator'
        AND witness."correlationId" = event."taskId" AND witness."causationId" = event."id"
        AND witness."idempotencyKey" = ('root-task-history-chronology-witness:root_terminal:' || event."id" || ':v1')
        AND witness.payload = jsonb_build_object('schemaVersion', '${ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION}',
          'boundary', 'root_terminal', 'boundaryEventId', event."id", 'xid8', witness.payload->>'xid8')
        AND jsonb_typeof(witness.payload->'xid8') = 'string'
        AND witness.payload->>'xid8' ~ '^[1-9][0-9]{0,19}$'
        AND (witness.payload->>'xid8')::numeric <= 18446744073709551615
      JOIN "agent_outbox" AS dispatch ON dispatch."id" = ('agent-outbox-' || witness."id")
        AND dispatch."topic" = 'agent.events' AND dispatch."aggregateId" = witness."sessionId"
        AND dispatch."idempotencyKey" = ('agent-event:' || witness."id")
        AND dispatch."payload" = jsonb_build_object('eventId', witness."id", 'sessionId', witness."sessionId",
          'turnId', witness."turnId", 'taskId', witness."taskId", 'itemId', NULL, 'sequence', witness."sequence"::text,
          'type', witness."type", 'actor', witness."actor", 'correlationId', witness."correlationId",
          'causationId', witness."causationId", 'idempotencyKey', witness."idempotencyKey", 'payload', witness.payload)
      WHERE event."sessionId" <> $1 AND event."type" IN ('turn.completed', 'turn.failed', 'turn.interrupted')
        AND event."taskId" = turn."rootTaskId" AND turn."userId" = $2
        AND turn."status" IN ('completed', 'failed', 'interrupted') AND task."status" = turn."status"
        AND task."parentTaskId" IS NULL AND task."role" = 'orchestrator' AND task."taskType" = 'root'
        AND ${ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL}
        AND event."type" = CASE turn."status" WHEN 'completed' THEN 'turn.completed'
          WHEN 'failed' THEN 'turn.failed' WHEN 'interrupted' THEN 'turn.interrupted' END
        AND NOT (turn."input" ? 'selectedJobPreparation')
        AND (NOT (turn."input" ? 'input') OR (jsonb_typeof(turn."input"->'input') = 'object'
          AND NOT ((turn."input"->'input') ? 'selectedJobPreparation')))
        AND (witness.payload->>'xid8')::numeric < $4::numeric
        AND turn."objectiveDigest" = $6 AND turn."objectiveIndexSemanticsVersion" = $7
        AND ${origin} AND ${compatibility}
    ), page AS MATERIALIZED (
      -- Keep pagination outside the count window so a split witness set stays ambiguous.
      SELECT candidate.* FROM eligible_candidates AS candidate
      ${cursorFilter}
      ORDER BY (candidate."terminalWitnessXid8")::numeric DESC, candidate."turnId" COLLATE "C" DESC,
        candidate."terminalEventId" COLLATE "C" DESC, candidate."terminalWitnessEventId" COLLATE "C" DESC
      LIMIT $9
    ), watermark AS (
      SELECT page."terminalWitnessXid8", page."turnId", page."terminalEventId", page."terminalWitnessEventId"
      FROM page
      ORDER BY (page."terminalWitnessXid8")::numeric ASC, page."turnId" COLLATE "C" ASC,
        page."terminalEventId" COLLATE "C" ASC, page."terminalWitnessEventId" COLLATE "C" ASC
      LIMIT 1
    ), window_rows AS (
      SELECT page.*, FALSE AS "isPageWatermark", NULL::text AS "pageCursorXid8",
        NULL::text AS "pageCursorTurnId", NULL::text AS "pageCursorTerminalEventId",
        NULL::text AS "pageCursorWitnessEventId", NULL::integer AS "pageRawRowCount"
      FROM page
      UNION ALL
      SELECT NULL::text AS "terminalEventId", NULL::text AS "sessionId", NULL::text AS "turnId",
        NULL::text AS "taskId", NULL::bigint AS "sequence", NULL::text AS "terminalWitnessEventId",
        NULL::text AS "terminalWitnessXid8", NULL::bigint AS "terminalWitnessCount",
        TRUE AS "isPageWatermark",
        (SELECT "terminalWitnessXid8" FROM watermark) AS "pageCursorXid8",
        (SELECT "turnId" FROM watermark) AS "pageCursorTurnId",
        (SELECT "terminalEventId" FROM watermark) AS "pageCursorTerminalEventId",
        (SELECT "terminalWitnessEventId" FROM watermark) AS "pageCursorWitnessEventId",
        (SELECT COUNT(*)::integer FROM page) AS "pageRawRowCount"
    )
    SELECT * FROM window_rows
    ORDER BY "isPageWatermark" ASC, ("terminalWitnessXid8")::numeric DESC NULLS LAST,
      "turnId" COLLATE "C" DESC NULLS LAST, "terminalEventId" COLLATE "C" DESC NULLS LAST,
      "terminalWitnessEventId" COLLATE "C" DESC NULLS LAST`,
    values: [input.currentSessionId, input.userId, input.currentTurnId, input.currentStartXid8,
      input.scheduledCriteria, input.objectiveDigest, input.semanticsVersion, input.canonicalOrigin, limit,
      ...cursorValues],
  }
}

export function buildRootTaskHistoryCrossSessionWindow(input: RootTaskHistoryCrossSessionWindowInput): Readonly<{
  sql: string; values: readonly unknown[]
}> {
  return buildCrossSessionWindow(input, canonicalOriginMatches)
}

export function buildRootTaskHistoryFootprintCrossSessionWindow(input: RootTaskHistoryCrossSessionWindowInput): Readonly<{
  sql: string; values: readonly unknown[]
}> {
  return buildCrossSessionWindow(input, footprintOriginMatches)
}
