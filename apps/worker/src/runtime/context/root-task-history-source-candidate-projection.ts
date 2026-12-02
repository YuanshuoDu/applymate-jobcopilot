import type pg from "pg"
import { ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import type { RootTaskHistorySourceRow } from "./root-task-history-source-page.js"

/** Shared lifecycle validation input for the raw pages and the exact proved source. */
export function rootTaskHistoryCandidateProjectionSql(mode: "same" | "indexed" | "cross"): string {
  const indexed = mode === "indexed"
  const crossSession = mode === "cross"
  const projectionColumns = indexed ? `, turn."objectiveDigest" AS "turnObjectiveDigest",
      turn."canonicalOriginDigest" AS "turnCanonicalOriginDigest",
      turn."objectiveIndexSemanticsVersion" AS "turnObjectiveIndexSemanticsVersion",
      turn."terminalEventSequence" AS "indexedTerminalSequence", turn."terminalEventAt" AS "indexedTerminalAt"` : ""
  const locatorGuard = indexed ? `AND terminal."sequence" = roots."indexedTerminalSequence"
      AND terminal."createdAt" = roots."indexedTerminalAt"` : ""
  return `roots AS (
      SELECT turn."id" AS "turnId", turn."sessionId", turn."userId", turn."rootTaskId", turn."status" AS "turnStatus", turn."input",
        turn."source" AS "turnSource", turn."executionMode" AS "turnExecutionMode"${projectionColumns}, session."userId" AS "sourceSessionUserId", session."status" AS "sourceSessionStatus",
        terminal_event."terminalEventId" AS "windowTerminalEventId", terminal_event."terminalWitnessEventId",
        terminal_event."terminalWitnessXid8", terminal_event."terminalWitnessCount",
        task."id" AS "taskId", task."turnId" AS "taskTurnId", task."rootTaskId" AS "taskRootTaskId", task."parentTaskId",
        task."role" AS "taskRole", task."taskType", task."status" AS "taskStatus", task."goal", task."successCriteria"
      FROM terminal_window AS terminal_event
      JOIN "agent_turns" AS turn ON turn."id" = terminal_event."turnId" AND turn."sessionId" = terminal_event."sessionId"
      JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $2
      JOIN "sub_agent_tasks" AS task ON task."id" = turn."rootTaskId" AND task."sessionId" = turn."sessionId"
        AND task."turnId" = turn."id" AND task."rootTaskId" = task."id"
      WHERE terminal_event."isPageWatermark" = FALSE AND turn."userId" = $2 AND turn."id" <> $3
        AND terminal_event."taskId" = turn."rootTaskId"
        AND turn."status" IN ('completed', 'failed', 'interrupted')
        AND task."status" IN ('completed', 'failed', 'interrupted')
        AND task."parentTaskId" IS NULL AND task."role" = 'orchestrator' AND task."taskType" = 'root'
    ), candidates AS (
    SELECT roots.*,
      started."turnId" AS "startTurnId", started."taskId" AS "startTaskId", started."itemId" AS "startItemId",
      started."sequence" AS "startSequence", started."type" AS "startType", started."actor" AS "startActor",
      started."correlationId" AS "startCorrelationId", started."idempotencyKey" AS "startIdempotencyKey",
      started."payload" AS "startPayload", started."startEventCount",
      terminal."turnId" AS "terminalTurnId", terminal."taskId" AS "terminalTaskId", terminal."itemId" AS "terminalItemId",
      terminal."sequence" AS "terminalSequence", terminal."type" AS "terminalType", terminal."actor" AS "terminalActor",
      terminal."correlationId" AS "terminalCorrelationId", terminal."idempotencyKey" AS "terminalIdempotencyKey",
      terminal."payload" AS "terminalPayload", terminal."createdAt" AS "terminalCreatedAt", terminal."id" AS "terminalEventId", terminal."terminalEventCount",
      terminal_step."id" AS "terminalStepId", terminal_step."sessionId" AS "terminalStepSessionId",
      terminal_step."turnId" AS "terminalStepTurnId", terminal_step."taskId" AS "terminalStepTaskId",
      terminal_step."status" AS "terminalStepStatus",
      terminal_step_event."sessionId" AS "terminalStepEventSessionId", terminal_step_event."turnId" AS "terminalStepEventTurnId",
      terminal_step_event."taskId" AS "terminalStepEventTaskId", terminal_step_event."itemId" AS "terminalStepEventItemId",
      terminal_step_event."sequence" AS "terminalStepEventSequence", terminal_step_event."type" AS "terminalStepEventType",
      terminal_step_event."actor" AS "terminalStepEventActor", terminal_step_event."correlationId" AS "terminalStepEventCorrelationId",
      terminal_step_event."idempotencyKey" AS "terminalStepEventIdempotencyKey", terminal_step_event."payload" AS "terminalStepEventPayload",
      terminal_step_event."stepCompletedEventCount" AS "terminalStepEventCount"
    FROM roots
    JOIN LATERAL (
      SELECT event."id", event."turnId", event."taskId", event."itemId", event."sequence", event."type", event."actor",
        event."correlationId", event."idempotencyKey", event."payload", event."createdAt", COUNT(*) OVER () AS "terminalEventCount"
      FROM "agent_events" AS event WHERE event."sessionId" = roots."sessionId" AND event."turnId" = roots."turnId"
        AND event."taskId" = roots."rootTaskId" AND event."type" IN ('turn.completed', 'turn.failed', 'turn.interrupted')
      ORDER BY event."sequence" DESC LIMIT 1
    ) AS terminal ON true
    LEFT JOIN LATERAL (
      SELECT step."id", step."sessionId", step."turnId", step."taskId", step."status"
      FROM "agent_steps" AS step
      WHERE terminal."type" = 'turn.completed'
        AND step."id" = terminal."correlationId"
        AND step."sessionId" = roots."sessionId"
        AND step."turnId" = roots."turnId"
        AND step."taskId" = roots."rootTaskId"
      LIMIT 1
    ) AS terminal_step ON true
    LEFT JOIN LATERAL (
      SELECT event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence", event."type", event."actor",
        event."correlationId", event."idempotencyKey", event."payload", COUNT(*) OVER () AS "stepCompletedEventCount"
      FROM "agent_events" AS event
      WHERE terminal."type" = 'turn.completed' AND event."sessionId" = roots."sessionId"
        AND event."turnId" = roots."turnId" AND event."taskId" = roots."rootTaskId"
        AND (event."idempotencyKey" = ('turn:' || roots."turnId" || ':event:step-completed:' || terminal_step."id")
          OR (event."type" = 'step.completed' AND event."correlationId" = terminal_step."id"))
      ORDER BY event."sequence" DESC LIMIT 1
    ) AS terminal_step_event ON true
    LEFT JOIN LATERAL (
      SELECT event."turnId", event."taskId", event."itemId", event."sequence", event."type", event."actor",
        event."correlationId", event."idempotencyKey", event."payload", COUNT(*) OVER () AS "startEventCount"
      FROM "agent_events" AS event WHERE event."sessionId" = roots."sessionId" AND event."turnId" = roots."turnId"
        AND event."taskId" = roots."rootTaskId" AND event."type" = 'turn.started'
      ORDER BY event."sequence" DESC LIMIT 1
    ) AS started ON true
    WHERE ${crossSession ? 'terminal."id" = roots."windowTerminalEventId"' : 'terminal."sequence" < $4::bigint'}
      ${locatorGuard}
      AND (terminal."type" <> 'turn.completed' OR terminal_step."id" = terminal."correlationId")
    )`
}

const EXACT_SOURCE_PROJECTION = `WITH terminal_window AS MATERIALIZED (
  SELECT event."id" AS "terminalEventId", event."sessionId", event."turnId", event."taskId",
    witness."id" AS "terminalWitnessEventId", witness."payload"->>'xid8' AS "terminalWitnessXid8",
    COUNT(*) OVER () AS "terminalWitnessCount", FALSE AS "isPageWatermark"
  FROM "agent_events" AS event
  JOIN "agent_events" AS witness ON witness."id" = $7 AND witness."sessionId" = event."sessionId"
    AND witness."turnId" = event."turnId" AND witness."taskId" = event."taskId"
    AND witness."type" = '${ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE}' AND witness."causationId" = event."id"
    AND witness."payload"->>'xid8' = $8::text
  JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
    AND turn."userId" = $2 AND turn."rootTaskId" = event."taskId"
  JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    AND session."userId" = $2 AND session."status" NOT IN ('aborted', 'archived')
  WHERE event."id" = $6 AND event."sessionId" = $1 AND event."turnId" = $4
    AND event."turnId" <> $3 AND event."taskId" = $5
), ${rootTaskHistoryCandidateProjectionSql("cross")}
SELECT candidates.*, (candidates."turnId" IS NOT NULL) AS "candidatePresent",
  bound."terminalEventId" AS "boundTerminalEventId", bound."terminalWitnessEventId" AS "boundWitnessEventId",
  bound."terminalWitnessXid8" AS "boundXid8", bound."terminalWitnessCount" AS "boundWitnessCount"
FROM terminal_window AS bound LEFT JOIN candidates ON TRUE`

/** Reads lifecycle fields for the one already proved C8A source in this transaction. */
export async function readRootTaskHistorySourceCandidateRow(client: Pick<pg.PoolClient, "query">,
  source: RootTaskHistoryEligibleSourceTuple, currentTurnId: string): Promise<RootTaskHistorySourceRow | undefined> {
  const { rows } = await client.query<RootTaskHistorySourceRow>(EXACT_SOURCE_PROJECTION, [source.sessionId, source.userId,
    currentTurnId, source.turnId, source.rootTaskId, source.terminalEventId, source.witnessEventId, source.xid8])
  const row = rows[0]
  // C8A has already counted all raw matches and verified outboxes. Here the exact persisted binding must still exist.
  if (rows.length !== 1 || !row || row.boundTerminalEventId !== source.terminalEventId
    || row.boundWitnessEventId !== source.witnessEventId || row.boundXid8 !== source.xid8
    || (row.boundWitnessCount !== "1" && row.boundWitnessCount !== 1 && row.boundWitnessCount !== 1n)
    || typeof row.candidatePresent !== "boolean"
    || (row.candidatePresent && (row.sessionId !== source.sessionId || row.turnId !== source.turnId
      || row.rootTaskId !== source.rootTaskId || row.terminalEventId !== source.terminalEventId
      || row.terminalWitnessEventId !== source.witnessEventId || row.terminalWitnessXid8 !== source.xid8))) {
    throw new Error("root_task_history_certified_source_mismatch")
  }
  return row.candidatePresent ? row : undefined
}
