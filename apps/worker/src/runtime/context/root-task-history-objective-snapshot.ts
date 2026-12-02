import { createHash } from "node:crypto"
import type pg from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { matchesAgentOutboxIdentity, type AgentOutboxIdentity, type AgentOutboxPayload } from "../outbox-identity.js"
import { TurnEngineError, toRepositoryJson } from "../turns/turn-engine-output.js"
import type { TurnLease } from "../turns/lease.js"
import type { RootTaskHistoryFence } from "./root-task-history-fence.js"
import {
  ROOT_TASK_HISTORY_MEMORY_SNAPSHOT_EVENT_TYPE,
  type RootTaskHistorySessionAuthorization,
} from "./root-task-history-session-memory.js"
import type { RootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import { EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import { createRootTaskHistoryObjectiveCountsPayload, readRootTaskHistoryObjectiveCounts,
  rootTaskHistoryObjectiveCountsKey } from "./root-task-history-objective-snapshot-counts.js"
import {
  createRootTaskHistoryObjectiveSnapshotIdentity, createRootTaskHistoryObjectiveSnapshotPayload,
  readRootTaskHistoryObjectiveSnapshotPayload, rootTaskHistoryObjectiveSnapshotKey, type RootTaskHistoryObjectiveSnapshotIdentity,
} from "./root-task-history-objective-snapshot-codec.js"
import {
  createRootTaskHistorySearchFootprintSnapshotIdentity, createRootTaskHistorySearchFootprintSnapshotPayload,
  readRootTaskHistorySearchFootprintSnapshotPayload, rootTaskHistorySearchFootprintSnapshotKey,
  type RootTaskHistorySearchFootprintContext,
} from "./root-task-history-search-footprint-context.js"

export const ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE = ROOT_TASK_HISTORY_MEMORY_SNAPSHOT_EVENT_TYPE
export const ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE = "agent.plan.root_task_history_search_footprint_snapshot"
const SAFE_ERROR = "Root task history snapshot could not be verified; start a new Turn."

type Row = Record<string, unknown>
type EventRow = Row & {
  id: string; sessionId: string; turnId: string; taskId: string; sequence: string | number | bigint
  type: string; actor: string; itemId: string | null; correlationId: string; causationId: string | null
  idempotencyKey: string; payload: unknown
}

export type RootTaskHistoryObjectiveSnapshotInput = Readonly<{
  client: Pick<pg.PoolClient, "query">
  lease: TurnLease
  rootTaskId: string
  authorization: RootTaskHistorySessionAuthorization
  /** Must be the result of readRootTaskHistoryFence in this same transaction. */
  fence: RootTaskHistoryFence
  /** Built from the checkpoint claimed by this Step-context transaction. */
  acceptedInputRevision: bigint
  steerEvidence: RootTaskHistorySteerEvidence
  /** Set only by the certified explicit Objective builder in the same owner transaction. */
  includeCertifiedReportedCounts?: true
  /** Validated prior-session outcomes on this client. Undefined leaves cold capture retryable. */
  loadOutcomes: (client: Pick<pg.PoolClient, "query">, identity: RootTaskHistoryObjectiveSnapshotIdentity) =>
    Promise<readonly ValidatedRootTaskHistoryOutcome[] | undefined>
}>

export type RootTaskHistoryObjectiveSnapshotResult = Readonly<{
  /** Safe materialized projection inputs. Empty means an immutable empty snapshot was committed. */
  outcomes: readonly ValidatedRootTaskHistoryOutcome[]
  reused: boolean
}>

export type RootTaskHistorySearchFootprintSnapshotInput = Omit<RootTaskHistoryObjectiveSnapshotInput, "loadOutcomes" | "includeCertifiedReportedCounts"> & Readonly<{
  searchFootprintReadAllowed: boolean
  loadSearchFootprints: (client: Pick<pg.PoolClient, "query">) => Promise<RootTaskHistorySearchFootprintContext>
}>

export type RootTaskHistorySearchFootprintSnapshotResult = Readonly<{
  searchFootprints: RootTaskHistorySearchFootprintContext
  reused: boolean
}>

function conflict(): TurnEngineError { return new TurnEngineError("persistence_conflict", SAFE_ERROR) }
function idempotencyId(key: string): string { return `agent-root-task-history-${createHash("sha256").update(key).digest("hex")}` }
function sequence(value: unknown): string | null {
  try { const parsed = BigInt(String(value)); return parsed > 0n ? parsed.toString() : null } catch { return null }
}
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.trim() === value }

async function readEventRows(client: Pick<pg.PoolClient, "query">, key: string, lock: boolean): Promise<EventRow[]> {
  const result = await client.query<EventRow>(`SELECT "id","sessionId","turnId","taskId","sequence","type","actor","itemId",
    "correlationId","causationId","idempotencyKey","payload" FROM "agent_events" WHERE "idempotencyKey"=$1 OR "id"=$2${lock ? " FOR UPDATE" : ""}`,
  [key, idempotencyId(key)])
  return result.rows
}

async function readEvent(client: Pick<pg.PoolClient, "query">, key: string): Promise<EventRow | null> {
  const rows = await readEventRows(client, key, true)
  if (rows.length > 1) throw conflict()
  return rows[0] ?? null
}

function validEvent(row: EventRow, key: string, eventType = ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE): boolean {
  return row.id === idempotencyId(key) && row.idempotencyKey === key
    && row.type === eventType && row.actor === "orchestrator"
    && row.itemId === null && row.causationId === null && text(row.turnId) && text(row.taskId)
    && row.correlationId === row.taskId && sequence(row.sequence) !== null
}

function expectedOutbox(row: EventRow, payload: RepositoryJsonValue): AgentOutboxIdentity {
  const eventPayload: AgentOutboxPayload = { eventId: row.id, sessionId: row.sessionId, turnId: row.turnId,
    taskId: row.taskId, itemId: null, sequence: sequence(row.sequence)!, type: row.type, actor: "orchestrator",
    correlationId: row.taskId, causationId: null, idempotencyKey: row.idempotencyKey, payload }
  return { id: `agent-outbox-${row.id}`, topic: "agent.events", aggregateId: row.sessionId,
    idempotencyKey: `agent-event:${row.id}`, payload: eventPayload }
}

async function matchingOutbox(client: Pick<pg.PoolClient, "query">, expected: AgentOutboxIdentity, lock: boolean): Promise<boolean> {
  const result = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "idempotencyKey"=$1 OR "id"=$2${lock ? " FOR UPDATE" : ""}`, [expected.idempotencyKey, expected.id])
  return result.rows.length === 1 && matchesAgentOutboxIdentity(result.rows[0], expected)
}

async function verifyOutbox(client: Pick<pg.PoolClient, "query">, expected: AgentOutboxIdentity): Promise<void> {
  if (!await matchingOutbox(client, expected, true)) throw conflict()
}

async function hasOutbox(client: Pick<pg.PoolClient, "query">, key: string, lock: boolean): Promise<boolean> {
  const id = idempotencyId(key), rows = await client.query<Row>(`SELECT "id" FROM "agent_outbox"
    WHERE "idempotencyKey"=$1 OR "id"=$2${lock ? " FOR UPDATE" : ""}`, [`agent-event:${id}`, `agent-outbox-${id}`])
  return rows.rows.length > 0
}

async function assertNoOrphanOutbox(client: Pick<pg.PoolClient, "query">, key: string): Promise<void> {
  if (await hasOutbox(client, key, true)) throw conflict()
}

async function assertRetainedOwner(client: Pick<pg.PoolClient, "query">, row: EventRow,
  input: Pick<RootTaskHistoryObjectiveSnapshotInput, "lease" | "rootTaskId">): Promise<void> {
  const result = await client.query<Row>(`SELECT turn."id", root."id" AS "rootId" FROM "agent_turns" turn
    JOIN "agent_sessions" session ON session."id"=turn."sessionId" AND session."userId"=$3
    JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
      AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL AND root."role"='orchestrator' AND root."taskType"='root'
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4`,
  [row.turnId, input.lease.sessionId, input.lease.userId, row.taskId])
  if (row.sessionId !== input.lease.sessionId || result.rows.length !== 1 || result.rows[0]?.id !== row.turnId
    || result.rows[0]?.rootId !== row.taskId) throw conflict()
}

async function appendEvent(client: Pick<pg.PoolClient, "query">, input: Pick<RootTaskHistoryObjectiveSnapshotInput, "lease" | "rootTaskId">,
  key: string, payload: RepositoryJsonValue, eventType = ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE): Promise<EventRow> {
  const id = idempotencyId(key)
  const next = await client.query<{ eventSequence: string | number | bigint }>(`UPDATE "agent_sessions"
    SET "eventSequence"="eventSequence"+1 WHERE "id"=$1 AND "userId"=$2 RETURNING "eventSequence"`,
  [input.lease.sessionId, input.lease.userId])
  const eventSequence = sequence(next.rows[0]?.eventSequence)
  if (!eventSequence) throw conflict()
  await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor",
    "correlationId","causationId","idempotencyKey","payload") VALUES ($1,$2,$3,NULL,$4,$5,$6,'orchestrator',$4,NULL,$7,$8::jsonb)`,
  [id, input.lease.sessionId, input.lease.turnId, input.rootTaskId, eventSequence, eventType,
    key, JSON.stringify(payload)])
  const event: EventRow = { id, sessionId: input.lease.sessionId, turnId: input.lease.turnId, taskId: input.rootTaskId,
    sequence: eventSequence, type: eventType, actor: "orchestrator", itemId: null,
    correlationId: input.rootTaskId, causationId: null, idempotencyKey: key, payload }
  const outbox = expectedOutbox(event, payload)
  await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5::jsonb)`,
  [outbox.id, outbox.topic, outbox.aggregateId, outbox.idempotencyKey, JSON.stringify(toRepositoryJson(outbox.payload))])
  await verifyOutbox(client, outbox)
  return event
}

function countEventMatchesBase(row: EventRow, key: string, base: EventRow): boolean {
  return validEvent(row, key) && row.sessionId === base.sessionId && row.turnId === base.turnId && row.taskId === base.taskId
    && BigInt(sequence(row.sequence)!) === BigInt(sequence(base.sequence)!) + 1n
}

async function replayReportedCounts(client: Pick<pg.PoolClient, "query">, base: EventRow, outcomes: readonly ValidatedRootTaskHistoryOutcome[]) {
  // The event and outbox identity are immutable. Published status may change independently.
  const key = rootTaskHistoryObjectiveCountsKey(base.id), rows = await readEventRows(client, key, false)
  const row = rows.length === 1 ? rows[0] : undefined
  if (!row || !countEventMatchesBase(row, key, base)) return outcomes
  const counts = readRootTaskHistoryObjectiveCounts(base, outcomes, row.payload)
  return counts && await matchingOutbox(client, expectedOutbox(row, counts.payload), false) ? counts.attach() : outcomes
}

async function captureReportedCounts(input: RootTaskHistoryObjectiveSnapshotInput, base: EventRow,
  outcomes: readonly ValidatedRootTaskHistoryOutcome[], captured: readonly ValidatedRootTaskHistoryOutcome[]) {
  const payload = createRootTaskHistoryObjectiveCountsPayload(base, outcomes, captured)
  if (!payload) return outcomes
  const key = rootTaskHistoryObjectiveCountsKey(base.id)
  if ((await readEventRows(input.client, key, false)).length || await hasOutbox(input.client, key, false)) return outcomes
  const counts = readRootTaskHistoryObjectiveCounts(base, outcomes, payload)
  if (!counts) return outcomes
  const row = await appendEvent(input.client, input, key, counts.payload)
  if (!countEventMatchesBase(row, key, base)) throw conflict()
  return counts.attach()
}

/** Persists or replays a per-objective snapshot on the caller's owner-fenced transaction client. */
export async function withRootTaskHistoryObjectiveSnapshot(
  input: RootTaskHistoryObjectiveSnapshotInput,
): Promise<RootTaskHistoryObjectiveSnapshotResult | undefined> {
  const identity = createRootTaskHistoryObjectiveSnapshotIdentity(input)
  if (!identity) return undefined
  const includeCounts = input.includeCertifiedReportedCounts === true && identity.canonicalOrigin === EXPLICIT_OBJECTIVE_HISTORY_ORIGIN
  const key = rootTaskHistoryObjectiveSnapshotKey(identity), prior = await readEvent(input.client, key)
  if (prior) {
    await assertRetainedOwner(input.client, prior, input)
    const outcomes = readRootTaskHistoryObjectiveSnapshotPayload(prior.payload, identity)
    if (!validEvent(prior, key) || !outcomes) throw conflict()
    await verifyOutbox(input.client, expectedOutbox(prior, toRepositoryJson(prior.payload)))
    return { outcomes: includeCounts ? await replayReportedCounts(input.client, prior, outcomes) : outcomes, reused: true }
  }
  await assertNoOrphanOutbox(input.client, key)
  const captured = await input.loadOutcomes(input.client, Object.freeze(identity))
  if (captured === undefined) return undefined
  const payload = createRootTaskHistoryObjectiveSnapshotPayload(identity, captured)
  if (!payload) throw conflict()
  const event = await appendEvent(input.client, input, key, payload)
  const outcomes = readRootTaskHistoryObjectiveSnapshotPayload(payload, identity)
  if (!validEvent(event, key) || !outcomes) throw conflict()
  return { outcomes: includeCounts ? await captureReportedCounts(input, event, outcomes, captured) : outcomes, reused: false }
}

/** Persists or replays the independently authorized searchFootprints channel under its own event key. */
export async function withRootTaskHistorySearchFootprintSnapshot(
  input: RootTaskHistorySearchFootprintSnapshotInput,
): Promise<RootTaskHistorySearchFootprintSnapshotResult | undefined> {
  if (input.searchFootprintReadAllowed !== true) return undefined
  const identity = createRootTaskHistorySearchFootprintSnapshotIdentity(input)
  if (!identity) return undefined
  const key = rootTaskHistorySearchFootprintSnapshotKey(identity), prior = await readEvent(input.client, key)
  if (prior) {
    await assertRetainedOwner(input.client, prior, input)
    const searchFootprints = readRootTaskHistorySearchFootprintSnapshotPayload(prior.payload, identity)
    if (!validEvent(prior, key, ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE) || !searchFootprints) throw conflict()
    await verifyOutbox(input.client, expectedOutbox(prior, toRepositoryJson(prior.payload)))
    return { searchFootprints, reused: true }
  }
  await assertNoOrphanOutbox(input.client, key)
  const payload = createRootTaskHistorySearchFootprintSnapshotPayload(identity, await input.loadSearchFootprints(input.client))
  if (!payload) throw conflict()
  const event = await appendEvent(input.client, input, key, payload, ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE)
  const searchFootprints = readRootTaskHistorySearchFootprintSnapshotPayload(payload, identity)
  if (!validEvent(event, key, ROOT_TASK_HISTORY_SEARCH_FOOTPRINT_SNAPSHOT_EVENT_TYPE) || !searchFootprints) throw conflict()
  return { searchFootprints, reused: false }
}
