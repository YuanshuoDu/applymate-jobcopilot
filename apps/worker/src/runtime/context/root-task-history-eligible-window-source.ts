import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import {
  isScheduledAutomationTurn, scheduledAutomationCriteria, scheduledAutomationHistoryCompatibilitySql,
} from "../subagents/scheduled-automation-snapshot.js"
import { isValidRootObjectiveHistoryTerminalReceipt, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { lockRootTerminalChronologyLocator } from "./root-task-history-chronology-locator.js"
import {
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION, assertRootTaskHistoryChronologyTransaction,
  parseRootTaskHistoryChronologyXid8, readVerifiedRootTerminalChronologyReceipt,
  type RootTaskHistoryChronologyLock, type RootTaskHistoryChronologyOwner, type RootTerminalChronologyScope,
} from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { rootTaskHistoryObjectiveDigest, rootTaskHistoryOrigin } from "./root-task-history-fence.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
  EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS,
} from "./root-task-history-origin.js"
import { ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL } from "./root-task-history-source-window.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type TerminalStatus = RootTerminalChronologyScope["status"]
export type RootTaskHistoryEligibleSourceIncompatibility =
  | "ambiguous_raw_candidates" | "locator_mismatch" | "invalid_scope" | "invalid_receipt"
export type RootTaskHistoryEligibleSourceTuple = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string
  terminalEventId: string; witnessEventId: string; xid8: string; semanticsVersion: number; scopeKey: string
}>
export type RootTaskHistoryEligibleSourceResult =
  | Readonly<{ status: "ineligible" }>
  | Readonly<{ status: "incompatible"; reason: RootTaskHistoryEligibleSourceIncompatibility }>
  | Readonly<{ status: "proved"; source: RootTaskHistoryEligibleSourceTuple }>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate source could not be locked.")
}
function terminalStatus(value: unknown): value is TerminalStatus {
  return value === "completed" || value === "failed" || value === "interrupted"
}
function dispatchJoin(event: "event" | "witness", dispatch: string): string {
  return `JOIN "agent_outbox" AS ${dispatch} ON ${dispatch}."id" = ('agent-outbox-' || ${event}."id")
      AND ${dispatch}."topic" = 'agent.events' AND ${dispatch}."aggregateId" = ${event}."sessionId"
      AND ${dispatch}."idempotencyKey" = ('agent-event:' || ${event}."id")
      AND ${dispatch}."payload" = jsonb_build_object('eventId', ${event}."id", 'sessionId', ${event}."sessionId",
        'turnId', ${event}."turnId", 'taskId', ${event}."taskId", 'itemId', ${event}."itemId", 'sequence', ${event}."sequence"::text,
        'type', ${event}."type", 'actor', ${event}."actor", 'correlationId', ${event}."correlationId",
        'causationId', ${event}."causationId", 'idempotencyKey', ${event}."idempotencyKey", 'payload', ${event}.payload)`
}
function ordinaryIntentMatches(input: string): string {
  const intent = `(${input}->'intent')`
  return `CASE WHEN NOT COALESCE(${input} ? 'intent', FALSE) THEN TRUE
    WHEN jsonb_typeof(${intent}) IS DISTINCT FROM 'object' THEN FALSE
    ELSE (${intent} ?& ARRAY['kind','version'] AND (${intent} - 'kind' - 'version') = '{}'::jsonb
      AND ${intent}->>'kind' = 'interactive_discovery_shortlist' AND ${intent}->'version' = '1'::jsonb) IS NOT FALSE END`
}

const TURN_INPUT = 'turn."input"'
const NESTED_INPUT = `(${TURN_INPUT}->'input')`
const LEGACY_ORIGIN_FILTER = `turn."source" <> '' AND turn."source" !~ '^[[:space:]]|[[:space:]]$'
    AND (${ordinaryIntentMatches(TURN_INPUT)}) AND (${ordinaryIntentMatches(NESTED_INPUT)})`
const EXPLICIT_OBJECTIVE_ORIGIN_FILTER = `turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
    AND (${TURN_INPUT} ? 'intent' OR COALESCE(${NESTED_INPUT} ? 'intent', FALSE))
    AND (NOT (${TURN_INPUT} ? 'intent') OR ${TURN_INPUT}->'intent' = $8::jsonb)
    AND (NOT COALESCE(${NESTED_INPUT} ? 'intent', FALSE) OR ${NESTED_INPUT}->'intent' = $8::jsonb)
    AND NOT (${TURN_INPUT} ?| $9::text[]) AND NOT COALESCE(${NESTED_INPUT} ?| $9::text[], FALSE)
    AND NOT COALESCE(${NESTED_INPUT} ? 'input', FALSE)`

// Count the raw positions independently of the locator and post-page receipt.
function rawCandidates(originFilter: string): string {
  return `SELECT event."id" AS "terminalEventId", witness."id" AS "witnessEventId",
    witness.payload->>'xid8' AS "xid8"
  FROM "agent_turns" AS turn
  JOIN "agent_events" AS event ON event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
    AND event."taskId" = turn."rootTaskId" AND event."type" = 'turn.' || turn."status"
  ${dispatchJoin("event", "terminal_dispatch")}
  JOIN "agent_events" AS witness ON witness."sessionId" = event."sessionId" AND witness."turnId" = event."turnId"
    AND witness."taskId" = event."taskId" AND witness."itemId" IS NULL
    AND witness."type" = 'agent.plan.root_task_history_chronology_witness' AND witness."actor" = 'orchestrator'
    AND witness."correlationId" = event."taskId" AND witness."causationId" = event."id"
    AND witness."idempotencyKey" = ('root-task-history-chronology-witness:root_terminal:' || event."id" || ':v1')
    AND witness.payload = jsonb_build_object('schemaVersion', '${ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION}',
      'boundary', 'root_terminal', 'boundaryEventId', event."id", 'xid8', witness.payload->>'xid8')
    AND jsonb_typeof(witness.payload->'xid8') = 'string'
    AND CASE WHEN witness.payload->>'xid8' ~ '^[1-9][0-9]{0,19}$'
      THEN (witness.payload->>'xid8')::numeric <= 18446744073709551615 ELSE FALSE END
  ${dispatchJoin("witness", "dispatch")}
  WHERE turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4
    AND turn."objectiveIndexSemanticsVersion" = $6 AND turn."objectiveDigest" = $7
    AND ${ROOT_TASK_HISTORY_EXACT_GRAPH_EXISTS_SQL}
    AND jsonb_typeof(turn."input") = 'object'
    AND NOT (turn."input" ? 'selectedJobPreparation')
    AND (NOT (turn."input" ? 'input') OR (jsonb_typeof(turn."input"->'input') = 'object'
      AND NOT ((turn."input"->'input') ? 'selectedJobPreparation')))
    AND ${originFilter}
    AND ${scheduledAutomationHistoryCompatibilitySql("$5")}
  LIMIT 2`
}
const LEGACY_RAW_CANDIDATES = rawCandidates(LEGACY_ORIGIN_FILTER)
const EXPLICIT_OBJECTIVE_RAW_CANDIDATES = rawCandidates(EXPLICIT_OBJECTIVE_ORIGIN_FILTER)

async function lockTerminalSource(client: Queryable, scope: RootTaskHistoryChronologyOwner): Promise<Row | undefined> {
  const session = await client.query<Row>(`SELECT "id", "userId", "status" FROM "agent_sessions"
    WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [scope.sessionId, scope.userId])
  const sessionRow = session.rows[0]
  if (session.rows.length !== 1 || sessionRow?.id !== scope.sessionId || sessionRow.userId !== scope.userId
    || typeof sessionRow.status !== "string") throw conflict()
  if (sessionRow.status === "aborted" || sessionRow.status === "archived") return undefined

  const result = await client.query<Row>(`SELECT turn."input", turn."source", turn."status", turn."objectiveDigest",
      turn."objectiveIndexSemanticsVersion", turn."executionMode", root."goal", root."successCriteria", current_setting('server_encoding') AS "serverEncoding"
    FROM "agent_turns" AS turn
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
    WHERE turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4
      AND turn."status" IN ('completed', 'failed', 'interrupted') AND root."status" = turn."status"
      AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
    FOR UPDATE OF turn, root`, [scope.sessionId, scope.userId, scope.turnId, scope.rootTaskId])
  if (result.rows.length > 1 || (result.rows[0] && !terminalStatus(result.rows[0].status))) throw conflict()
  return result.rows[0]
}

async function verifiedReceipt(client: Queryable, scope: RootTerminalChronologyScope,
  terminalEventId: string, witnessEventId: string, xid8: string): Promise<boolean> {
  if (!await isValidRootObjectiveHistoryTerminalReceipt(client, scope, terminalEventId)) return false
  try {
    const receipt = await readVerifiedRootTerminalChronologyReceipt(client, scope, terminalEventId)
    return receipt?.witness.eventId === witnessEventId && receipt.witness.xid8 === xid8
  } catch (error: unknown) {
    if (error instanceof TurnEngineError && error.code === "persistence_conflict") return false
    throw error
  }
}

/** Proves one exact Root in the selected coverage domain on the owner-chronology-locked client. */
export async function readRootTaskHistoryEligibleSource(
  client: Queryable, owner: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock,
  semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
): Promise<RootTaskHistoryEligibleSourceResult> {
  const projectionVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
  const explicit = semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
  if (!explicit && semanticsVersion !== projectionVersion) throw conflict()
  const { userId, sessionId, turnId, rootTaskId } = owner
  const identityScope = { userId, sessionId, turnId, rootTaskId }
  const identity = [userId, sessionId, turnId, rootTaskId]
  if (!identity.every(value => typeof value === "string" && value.length > 0 && !value.includes("\0"))) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, userId, lock)
  const source = await lockTerminalSource(client, identityScope)
  const objectiveDigest = source?.objectiveDigest
  if (!source || !terminalStatus(source.status) || source.objectiveIndexSemanticsVersion !== projectionVersion
    || typeof objectiveDigest !== "string" || !/^[0-9a-f]{64}$/.test(objectiveDigest)) return { status: "ineligible" }

  const scheduled = isScheduledAutomationTurn(source.source, source.input)
  const scheduledCriteria = scheduled ? scheduledAutomationCriteria(source.input) : undefined
  const scope = { ...identityScope, status: source.status }
  const locator = await lockRootTerminalChronologyLocator(client, scope)
  const raw = await client.query<Row>(explicit ? EXPLICIT_OBJECTIVE_RAW_CANDIDATES : LEGACY_RAW_CANDIDATES,
    [sessionId, userId, turnId, rootTaskId, scheduledCriteria ? JSON.stringify(scheduledCriteria) : null, projectionVersion, objectiveDigest,
      ...(explicit ? [JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
  if (raw.rows.length === 0) return { status: "ineligible" }
  if (raw.rows.length !== 1) return { status: "incompatible", reason: "ambiguous_raw_candidates" }

  const { terminalEventId, witnessEventId, xid8 } = raw.rows[0]!
  if (!locator || locator.terminalEventId !== terminalEventId || locator.terminalWitnessEventId !== witnessEventId
    || locator.terminalWitnessXid8 !== xid8) return { status: "incompatible", reason: "locator_mismatch" }
  const canonicalOrigin = rootTaskHistoryOrigin(source.source, source.input, source.executionMode)
  if (source.serverEncoding !== "UTF8" || !canonicalOrigin || explicit !== (canonicalOrigin === EXPLICIT_OBJECTIVE_HISTORY_ORIGIN)
    || (scheduled && !scheduledCriteria)
    || rootTaskHistoryObjectiveDigest(source.input, source) !== objectiveDigest || !identity.every(isEligibleHistoryIdentifier)
    || !isEligibleHistoryIdentifier(terminalEventId) || !isEligibleHistoryIdentifier(witnessEventId)
    || typeof xid8 !== "string" || parseRootTaskHistoryChronologyXid8(xid8) === undefined) {
    return { status: "incompatible", reason: "invalid_scope" }
  }
  let scopeKey: string
  try {
    scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion, objectiveDigest, canonicalOrigin, scheduledCriteria: scheduledCriteria ?? null })
  } catch {
    return { status: "incompatible", reason: "invalid_scope" }
  }
  if (!await verifiedReceipt(client, scope, terminalEventId, witnessEventId, xid8)) {
    return { status: "incompatible", reason: "invalid_receipt" }
  }
  return { status: "proved", source: Object.freeze({ ...identityScope,
    terminalEventId, witnessEventId, xid8, semanticsVersion, scopeKey }) }
}
