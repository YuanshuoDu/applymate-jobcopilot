import { Buffer } from "node:buffer"
import type { RootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-directory-generation.js"
import type pg from "pg"
import { rootTaskHistoryCandidateProjectionSql } from "./root-task-history-source-candidate-projection.js"
import type { RootTaskHistoryFence, RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { parseRootTaskHistoryChronologyXid8, readRootTaskHistoryChronologyWitness } from "./root-task-history-chronology-witness.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { scheduledAutomationHistoryCompatibilitySql } from "../subagents/scheduled-automation-snapshot.js"
import { buildRootTaskHistoryCrossSessionWindow, buildRootTaskHistoryFootprintCrossSessionWindow,
  ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL,
  type RootTaskHistoryCrossSessionCursor } from "./root-task-history-source-window.js"
import { parseRootTaskHistoryPage, scanRootTaskHistoryPages, validateRootTaskHistoryCandidate, validateRootTaskHistoryFootprintCandidate,
  buildRootTaskHistorySameSessionPageWindow,
  type RootTaskHistoryCandidate, type RootTaskHistoryPage, type RootTaskHistorySourceCursor } from "./root-task-history-source-page.js"
type Client = pg.PoolClient
type Row = Record<string, unknown>
export type { RootTaskHistoryCandidate } from "./root-task-history-source-page.js"
async function objectiveHistoryIndexReady(client: Client): Promise<boolean> {
  const result = await client.query<Row>(`SELECT "indexName", "semanticsVersion", "isReady"
    FROM "agent_objective_history_index_readiness"
    WHERE "indexName" = $1 AND "semanticsVersion" = $2 AND "isReady" = TRUE
    FOR SHARE`,
  ["agent_turns_objective_history", OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
  return result.rows.length === 1 && result.rows[0]?.indexName === "agent_turns_objective_history"
    && result.rows[0]?.semanticsVersion === OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
    && result.rows[0]?.isReady === true
}
async function readCandidateWindowPage(client: Client, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  indexed: boolean, cursor: RootTaskHistorySourceCursor | undefined, limit: number, footprint = false, exact?: RootTaskHistoryEligibleCandidate): Promise<RootTaskHistoryPage> {
  const crossSession = input.crossSessionRootTaskHistoryEnabled === true
  const compatibilityParameter = indexed ? "$7" : "$5"
  const compatibility = scheduledAutomationHistoryCompatibilitySql(compatibilityParameter)
  const crossCursor = crossSession ? cursor as RootTaskHistoryCrossSessionCursor | undefined : undefined
  const startWitness = footprint ? fence.searchFootprintStartWitness : fence.currentStartWitness
  const canonicalOrigin = footprint ? fence.searchFootprintOrigin : fence.currentOrigin
  const crossWindow = crossSession && startWitness && canonicalOrigin
    ? (footprint ? buildRootTaskHistoryFootprintCrossSessionWindow : buildRootTaskHistoryCrossSessionWindow)({
      currentSessionId: input.lease.sessionId, userId: input.lease.userId, currentTurnId: input.lease.turnId,
      currentStartXid8: startWitness.xid8,
      scheduledCriteria: fence.scheduledAutomationCriteria ? JSON.stringify(fence.scheduledAutomationCriteria) : null,
      objectiveDigest: fence.objectiveDigest, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
      canonicalOrigin, limit, ...(crossCursor ? { afterCursor: crossCursor } : {}),
    }) : undefined
  const legacyWindow = `SELECT event."id" AS "terminalEventId", event."sessionId", event."turnId", event."taskId", event."sequence",
      NULL::timestamptz AS "createdAt",
      NULL::text AS "terminalWitnessEventId", NULL::text AS "terminalWitnessXid8", 0::bigint AS "terminalWitnessCount"
    FROM "agent_events" AS event
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
    WHERE event."sessionId" = $1 AND event."sequence" < $4::bigint
      AND turn."userId" = $2 AND ${ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL}
      AND event."type" IN ('turn.completed', 'turn.failed', 'turn.interrupted') AND ${compatibility}
      /* ROOT_HISTORY_CURSOR */
      ORDER BY event."sequence" DESC, event."turnId"::text COLLATE "C" DESC, event."id"::text COLLATE "C" DESC`
  const indexedWindow = `SELECT NULL::text AS "terminalEventId", turn."sessionId", turn."id" AS "turnId",
        turn."rootTaskId" AS "taskId", turn."terminalEventSequence" AS "sequence", turn."terminalEventAt" AS "createdAt",
        NULL::text AS "terminalWitnessEventId",
        NULL::text AS "terminalWitnessXid8", 0::bigint AS "terminalWitnessCount"
      FROM "agent_turns" AS turn
      WHERE turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" <> $3
        AND turn."terminalEventSequence" < $4::bigint AND turn."objectiveDigest" = $5
        AND turn."objectiveIndexSemanticsVersion" = $6
        AND ${ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL}
        AND ${compatibility}
      /* ROOT_HISTORY_CURSOR */
      ORDER BY turn."terminalEventSequence" DESC, turn."id"::text COLLATE "C" DESC`
  const sameWindow = indexed ? indexedWindow : legacyWindow
  const samePageWindow = crossWindow ? undefined : buildRootTaskHistorySameSessionPageWindow(sameWindow, indexed, cursor, limit)
  const window = exact ? `WITH bounded_witnesses AS MATERIALIZED (
    SELECT event."id" AS "terminalEventId", event."sessionId", event."turnId", event."taskId", witness."id" AS "terminalWitnessEventId", witness."payload"->>'xid8' AS "terminalWitnessXid8"
    FROM "agent_events" event JOIN "agent_events" witness ON witness."sessionId" = event."sessionId" AND witness."turnId" = event."turnId" AND witness."taskId" = event."taskId" AND witness."causationId" = event."id" AND witness."type" = 'agent.plan.root_task_history_chronology_witness'
      AND witness."actor" = 'orchestrator' AND witness."itemId" IS NULL AND witness."correlationId" = event."taskId" AND witness."idempotencyKey" = ('root-task-history-chronology-witness:root_terminal:' || event."id" || ':v1')
    WHERE event."sessionId" = $4 AND event."turnId" = $5 AND event."taskId" = $6 AND event."type" IN ('turn.completed', 'turn.failed', 'turn.interrupted') AND $1::text <> $4::text LIMIT 2
    ), witnessed AS MATERIALIZED (SELECT bounded_witnesses.*, COUNT(*) OVER () AS "terminalWitnessCount" FROM bounded_witnesses), matched AS MATERIALIZED (SELECT * FROM witnessed WHERE "terminalEventId" = $7 AND "terminalWitnessEventId" = $8 AND "terminalWitnessXid8" = $9 AND "terminalWitnessCount" = 1)
    SELECT matched.*, FALSE AS "isPageWatermark", NULL::text AS "pageCursorXid8", NULL::text AS "pageCursorTurnId",
      NULL::text AS "pageCursorTerminalEventId", NULL::text AS "pageCursorWitnessEventId", NULL::integer AS "pageRawRowCount" FROM matched UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, TRUE, (SELECT "terminalWitnessXid8" FROM matched),
      (SELECT "turnId" FROM matched), (SELECT "terminalEventId" FROM matched), (SELECT "terminalWitnessEventId" FROM matched), (SELECT COUNT(*)::integer FROM matched)` : crossWindow?.sql ?? samePageWindow!.sql
  const pageSequenceProjection = crossSession ? 'NULL::text AS "pageCursorSequence"' : 'page."pageCursorSequence"'
  const scheduleCriteria = fence.scheduledAutomationCriteria ? JSON.stringify(fence.scheduledAutomationCriteria) : null
  const values: unknown[] = exact ? [input.lease.sessionId, input.lease.userId, input.lease.turnId, exact.sessionId, exact.turnId, exact.rootTaskId, exact.terminalEventId, exact.witnessEventId, exact.xid8] : crossWindow ? [...crossWindow.values] : (indexed
    ? [input.lease.sessionId, input.lease.userId, input.lease.turnId, String(fence.currentStartSequence),
        fence.objectiveHistoryIndexObjectiveDigest, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, scheduleCriteria, limit,
        ...samePageWindow!.cursorValues]
    : [input.lease.sessionId, input.lease.userId, input.lease.turnId, String(fence.currentStartSequence), scheduleCriteria, limit,
        ...samePageWindow!.cursorValues])
  const result = await client.query<Row>(`WITH terminal_window AS MATERIALIZED (${window}), page_meta AS MATERIALIZED (
      SELECT ${pageSequenceProjection}, page."pageCursorXid8", page."pageCursorTurnId",
        page."pageCursorTerminalEventId", page."pageCursorWitnessEventId", page."pageRawRowCount",
        COUNT(*) OVER ()::integer AS "pageSentinelCount", current_setting('server_encoding') AS "pageServerEncoding"
      FROM terminal_window AS page WHERE page."isPageWatermark" = TRUE
    ), ${rootTaskHistoryCandidateProjectionSql(crossSession ? "cross" : indexed ? "indexed" : "same")}
    SELECT candidates.*, (candidates."turnId" IS NULL) AS "isPageWatermark",
      page_meta."pageCursorSequence", page_meta."pageCursorXid8", page_meta."pageCursorTurnId",
      page_meta."pageCursorTerminalEventId", page_meta."pageCursorWitnessEventId",
      page_meta."pageRawRowCount", page_meta."pageSentinelCount", page_meta."pageServerEncoding"
    FROM page_meta LEFT JOIN candidates ON TRUE
    ORDER BY CASE WHEN candidates."turnId" IS NULL THEN 1 ELSE 0 END,
      ${crossSession
        ? '(candidates."terminalWitnessXid8")::numeric DESC NULLS LAST, candidates."turnId"::text COLLATE "C" DESC NULLS LAST, candidates."terminalEventId"::text COLLATE "C" DESC NULLS LAST, candidates."terminalWitnessEventId"::text COLLATE "C" DESC NULLS LAST'
        : 'candidates."terminalSequence" DESC NULLS LAST, candidates."turnId"::text COLLATE "C" DESC NULLS LAST, candidates."terminalEventId"::text COLLATE "C" DESC NULLS LAST'}`,
  values)
  const page = parseRootTaskHistoryPage(result.rows, crossSession)
  if (!page) throw new Error("Root task history page metadata is invalid")
  return page
}
/** Private hydration only after the wrapper proves this tuple on the same chronology transaction. */
export async function readExactRootTaskHistorySource(client: Client, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  tuple: RootTaskHistoryEligibleCandidate): Promise<RootTaskHistoryCandidate | undefined> {
  return (await readExactRootTaskHistorySourceWithInput(client, input, fence, tuple))?.candidate
}
/** Input is stage-local evidence from the same exact, verified source row; never add it to the candidate. */
export async function readExactRootTaskHistorySourceWithInput(client: Client, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence,
  tuple: RootTaskHistoryEligibleCandidate): Promise<{ candidate: RootTaskHistoryCandidate; sourceInput: unknown } | undefined> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || tuple.userId !== input.lease.userId || tuple.sessionId === input.lease.sessionId || !fence.currentStartWitness || !fence.currentOrigin) return undefined
  const page = await readCandidateWindowPage(client, input, fence, false, undefined, 1, false, tuple)
  if (page.rawRowCount !== 1 || page.rows.length !== 1) return undefined
  const value = validateRootTaskHistoryCandidate(page.rows[0]!, input, fence, false)
  if (!value || value.sessionId !== tuple.sessionId || value.turnId !== tuple.turnId || value.rootTaskId !== tuple.rootTaskId || value.terminalEventId !== tuple.terminalEventId || value.terminalWitnessEventId !== tuple.witnessEventId || value.terminalXid8 !== tuple.xid8) return undefined
  const witness = await readRootTaskHistoryChronologyWitness(client, { boundaryEventId: tuple.terminalEventId, boundary: "root_terminal", userId: tuple.userId, sessionId: tuple.sessionId, turnId: tuple.turnId, rootTaskId: tuple.rootTaskId })
  return witness?.eventId === tuple.witnessEventId && witness.xid8 === tuple.xid8
    ? { candidate: value, sourceInput: page.rows[0]!.input } : undefined
}
async function readCandidateWindow(client: Client, input: RootTaskHistoryFenceInput,
  fence: RootTaskHistoryFence, footprint = false): Promise<RootTaskHistoryCandidate[]> {
  const crossSession = input.crossSessionRootTaskHistoryEnabled === true
  const canUseIndex = !crossSession && input.objectiveHistoryIndexEnabled === true
    && !!fence.objectiveHistoryIndexObjectiveDigest
  const indexed = canUseIndex && await objectiveHistoryIndexReady(client)
  return scanRootTaskHistoryPages({
    crossSession,
    readPage: (cursor, limit) => readCandidateWindowPage(client, input, fence, indexed, cursor, limit, footprint),
    validate: async row => {
      const value = footprint ? validateRootTaskHistoryFootprintCandidate(row, input, fence)
        : validateRootTaskHistoryCandidate(row, input, fence, indexed)
      if (!value || !crossSession) return value
      const witness = await readRootTaskHistoryChronologyWitness(client, { boundaryEventId: value.terminalEventId,
        boundary: "root_terminal", userId: input.lease.userId, sessionId: value.sessionId,
        turnId: value.turnId, rootTaskId: value.rootTaskId })
      return witness && witness.eventId === value.terminalWitnessEventId && witness.xid8 === value.terminalXid8 ? value : undefined
    },
    identity: value => JSON.stringify([value.turnId, value.rootTaskId]),
  })
}

export async function readRootTaskHistorySameSessionChronologyLane(client: Client, input: RootTaskHistoryFenceInput,
  sameSession: readonly RootTaskHistoryCandidate[], startXid8: bigint): Promise<{
    candidates: RootTaskHistoryCandidate[]; unverified: boolean
  }> {
  const orderedSameSession: RootTaskHistoryCandidate[] = []
  let unverified = false
  for (const source of sameSession) {
    const witness = await readRootTaskHistoryChronologyWitness(client, { boundaryEventId: source.terminalEventId,
      boundary: "root_terminal", userId: input.lease.userId, sessionId: source.sessionId, turnId: source.turnId, rootTaskId: source.rootTaskId })
    const terminalXid8 = witness && parseRootTaskHistoryChronologyXid8(witness.xid8)
    if (!witness) { orderedSameSession.push(source); unverified = true; continue }
    if (!terminalXid8) { unverified = true; continue }
    if (terminalXid8 >= startXid8) continue
    orderedSameSession.push({ ...source, terminalXid8: witness.xid8, terminalWitnessEventId: witness.eventId })
  }
  return { candidates: orderedSameSession, unverified }
}

export function mergeRootTaskHistoryChronologyLanes(sameSession: readonly RootTaskHistoryCandidate[],
  crossSession: readonly RootTaskHistoryCandidate[]): RootTaskHistoryCandidate[] {
  return [...sameSession, ...crossSession].sort((left, right) => {
    const leftXid = BigInt(left.terminalXid8!), rightXid = BigInt(right.terminalXid8!)
    if (leftXid !== rightXid) return leftXid > rightXid ? -1 : 1
    const turnOrder = Buffer.compare(Buffer.from(right.turnId, "utf8"), Buffer.from(left.turnId, "utf8"))
    if (turnOrder !== 0) return turnOrder
    const eventOrder = Buffer.compare(Buffer.from(right.terminalEventId, "utf8"), Buffer.from(left.terminalEventId, "utf8"))
    if (eventOrder !== 0) return eventOrder
    return Buffer.compare(Buffer.from(right.terminalWitnessEventId ?? "", "utf8"), Buffer.from(left.terminalWitnessEventId ?? "", "utf8"))
  })
}

export async function readRootTaskHistoryCandidates(client: Client, input: RootTaskHistoryFenceInput, fence: RootTaskHistoryFence): Promise<RootTaskHistoryCandidate[]> {
  if (input.crossSessionRootTaskHistoryEnabled !== true) return readCandidateWindow(client, input, fence)
  if (!fence.currentStartWitness || !fence.currentOrigin) return readCandidateWindow(client, { ...input, crossSessionRootTaskHistoryEnabled: false }, fence)
  const sameSession = await readCandidateWindow(client, { ...input, crossSessionRootTaskHistoryEnabled: false }, fence)
  const startXid8 = parseRootTaskHistoryChronologyXid8(fence.currentStartWitness.xid8)
  if (!startXid8) return sameSession
  const local = await readRootTaskHistorySameSessionChronologyLane(client, input, sameSession, startXid8)
  if (local.unverified) return local.candidates
  return mergeRootTaskHistoryChronologyLanes(local.candidates, await readCandidateWindow(client, input, fence))
}

/** Reads only prior cross-Session candidates through the independently fenced footprint origin. */
export async function readRootTaskHistoryFootprintCandidates(client: Client, input: RootTaskHistoryFenceInput,
  fence: RootTaskHistoryFence): Promise<RootTaskHistoryCandidate[]> {
  if (input.crossSessionRootTaskHistoryEnabled !== true || !fence.searchFootprintOrigin || !fence.searchFootprintStartWitness) return []
  return readCandidateWindow(client, input, fence, true)
}
