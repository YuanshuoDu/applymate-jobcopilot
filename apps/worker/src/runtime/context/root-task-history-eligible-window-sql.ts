export type RootTaskHistoryEligibleSqlKind = "first" | "after" | "run"
export function rootTaskHistoryEligibleSql(kind: RootTaskHistoryEligibleSqlKind): string {
  if (kind === "run") return runSql()
  const cursor = kind === "after" ? `AND (candidate."terminalWitnessXid8", candidate."turnId" COLLATE "C",
      candidate."terminalEventId" COLLATE "C", candidate."terminalWitnessEventId" COLLATE "C")
      < ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")`
    : 'AND candidate."terminalWitnessXid8" < $5::xid8'
  return `SELECT candidate."userId", candidate."semanticsVersion", candidate."sourceGeneration"::text AS "sourceGeneration",
      candidate."scopeKey", candidate."sessionId", candidate."turnId", candidate."rootTaskId",
      candidate."terminalEventId", candidate."terminalWitnessEventId",
      candidate."terminalWitnessXid8"::text AS "xid8", current_setting('server_encoding') AS "serverEncoding"
    FROM "agent_root_history_eligible_candidates" AS candidate
    WHERE candidate."userId" = $1 AND candidate."semanticsVersion" = $2
      AND candidate."sourceGeneration" = $3::bigint AND candidate."scopeKey" = $4 ${cursor}
    ORDER BY candidate."terminalWitnessXid8" DESC, candidate."turnId" COLLATE "C" DESC,
      candidate."terminalEventId" COLLATE "C" DESC, candidate."terminalWitnessEventId" COLLATE "C" DESC
    LIMIT 1`
}
function runSql(): string {
  return `WITH nearest AS MATERIALIZED (
      SELECT run.* FROM "agent_root_history_session_runs" AS run
      WHERE run."userId" = $1 AND run."semanticsVersion" = $2 AND run."sourceGeneration" = $3::bigint
        AND run."scopeKey" = $4 AND run."sessionId" = $5
        AND (run."newestXid8", run."newestTurnId" COLLATE "C", run."newestTerminalEventId" COLLATE "C",
          run."newestWitnessEventId" COLLATE "C") >= ($6::xid8, $7::text COLLATE "C", $8::text COLLATE "C", $9::text COLLATE "C")
      ORDER BY run."newestXid8" ASC, run."newestTurnId" COLLATE "C" ASC,
        run."newestTerminalEventId" COLLATE "C" ASC, run."newestWitnessEventId" COLLATE "C" ASC
      LIMIT 1
    )
    SELECT run."userId", run."semanticsVersion", run."sourceGeneration"::text AS "sourceGeneration",
      run."scopeKey", run."sessionId", run."isCertified",
      run."newestXid8"::text AS "newestXid8", run."newestTurnId", run."newestTerminalEventId", run."newestWitnessEventId",
      run."oldestXid8"::text AS "oldestXid8", run."oldestTurnId", run."oldestTerminalEventId", run."oldestWitnessEventId",
      run."newestCandidateId"::text AS "newestCandidateId", newest_endpoint."candidateId"::text AS "newestEndpointCandidateId",
      newest_endpoint."userId" AS "newestCandidateUserId", newest_endpoint."semanticsVersion" AS "newestCandidateSemanticsVersion",
      newest_endpoint."sourceGeneration"::text AS "newestCandidateSourceGeneration",
      newest_endpoint."scopeKey" AS "newestCandidateScopeKey", newest_endpoint."sessionId" AS "newestCandidateSessionId",
      newest_endpoint."terminalWitnessXid8" AS "newestCandidateXid8", newest_endpoint."turnId" AS "newestCandidateTurnId",
      newest_endpoint."terminalEventId" AS "newestCandidateTerminalEventId", newest_endpoint."terminalWitnessEventId" AS "newestCandidateWitnessEventId",
      run."oldestCandidateId"::text AS "oldestCandidateId", oldest_endpoint."candidateId"::text AS "oldestEndpointCandidateId",
      oldest_endpoint."userId" AS "oldestCandidateUserId", oldest_endpoint."semanticsVersion" AS "oldestCandidateSemanticsVersion",
      oldest_endpoint."sourceGeneration"::text AS "oldestCandidateSourceGeneration",
      oldest_endpoint."scopeKey" AS "oldestCandidateScopeKey", oldest_endpoint."sessionId" AS "oldestCandidateSessionId",
      oldest_endpoint."terminalWitnessXid8" AS "oldestCandidateXid8", oldest_endpoint."turnId" AS "oldestCandidateTurnId",
      oldest_endpoint."terminalEventId" AS "oldestCandidateTerminalEventId", oldest_endpoint."terminalWitnessEventId" AS "oldestCandidateWitnessEventId"
    FROM nearest AS run
    JOIN LATERAL (SELECT newest."candidateId"::text AS "candidateId", newest."userId", newest."semanticsVersion", newest."sourceGeneration",
        newest."scopeKey", newest."sessionId", newest."terminalWitnessXid8"::text AS "terminalWitnessXid8",
        newest."turnId", newest."terminalEventId", newest."terminalWitnessEventId"
      FROM "agent_root_history_eligible_candidates" AS newest
      WHERE newest."candidateId" = run."newestCandidateId" LIMIT 1) AS newest_endpoint ON TRUE
    JOIN LATERAL (SELECT oldest."candidateId"::text AS "candidateId", oldest."userId", oldest."semanticsVersion", oldest."sourceGeneration",
        oldest."scopeKey", oldest."sessionId", oldest."terminalWitnessXid8"::text AS "terminalWitnessXid8",
        oldest."turnId", oldest."terminalEventId", oldest."terminalWitnessEventId"
      FROM "agent_root_history_eligible_candidates" AS oldest
      WHERE oldest."candidateId" = run."oldestCandidateId" LIMIT 1) AS oldest_endpoint ON TRUE`
}
