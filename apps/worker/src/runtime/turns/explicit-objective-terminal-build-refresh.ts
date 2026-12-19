import { Buffer } from "node:buffer"
import type pg from "pg"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION as SEMANTICS } from "../context/root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock, type RootTaskHistoryChronologyOwner,
} from "../context/root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "../context/root-task-history-eligible-run-insert.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "../context/root-task-history-eligible-directory-generation.js"
import type { RootTaskHistoryEligibleTerminalMaintenanceResult } from "../context/root-task-history-eligible-terminal-maintenance.js"
import { persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent } from "../../queue/root-task-history-eligible-owner-build-intent.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "../../queue/root-task-history-owner-build-start-anchor.js"
import { TurnEngineError } from "./turn-engine-output.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const PREPARED: unique symbol = Symbol("explicit-objective-terminal-build-refresh")
const preparations = new WeakMap<object, Readonly<{
  client: Client; owner: RootTaskHistoryChronologyOwner; xid8: string; consentVersion: number
}>>()

export type ExplicitObjectiveTerminalBuildRefresh = Readonly<{ [PREPARED]: true }>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Explicit Objective terminal build refresh could not be verified.")
}
function canonicalId(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function exactOwner(value: unknown): value is RootTaskHistoryChronologyOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const fields = ["userId", "sessionId", "turnId", "rootTaskId"]
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === fields.length
    && fields.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key)
      return field?.enumerable === true && Object.hasOwn(field, "value") && canonicalId(field.value)
    })
}
function rowResult(rows: unknown, rowCount: unknown): Row | undefined {
  if (!Array.isArray(rows) || rowCount !== rows.length || rows.length > 1) throw conflict()
  if (!rows.length) return
  const row: unknown = rows[0]
  if (!row || typeof row !== "object" || Array.isArray(row)) throw conflict()
  return row as Row
}
async function currentConsent(client: Client, userId: string): Promise<number | undefined> {
  const result = await client.query<Row>(`SELECT profile."id",profile."agentTaskHistoryMemoryEnabled",profile."agentTaskHistoryMemoryConsentVersion"
    FROM "User" AS profile WHERE profile."id"=$1 AND profile."id"=NULLIF(current_setting('app.user_id',true),'')
    FOR SHARE OF profile`, [userId])
  const row = rowResult(result.rows, result.rowCount)
  if (!row || row.id !== userId || row.agentTaskHistoryMemoryEnabled !== true) return
  const epoch = row.agentTaskHistoryMemoryConsentVersion
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0 || epoch > 2_147_483_647 || Object.is(epoch, -0)) throw conflict()
  return epoch
}

/** Locks consent after chronology and before the terminal path touches generation or owner rows. */
export async function prepareExplicitObjectiveTerminalBuildRefresh(client: Client,
  owner: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock): Promise<ExplicitObjectiveTerminalBuildRefresh | undefined> {
  if (!exactOwner(owner)) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0))", [owner.userId])
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const tenant = await client.query<Row>(`SELECT NULLIF(current_setting('app.user_id',true),'') AS "userId",
    current_setting('transaction_isolation') AS "isolation"`)
  if (tenant.rowCount !== 1 || tenant.rows.length !== 1 || tenant.rows[0]?.userId !== owner.userId
    || tenant.rows[0]?.isolation !== "read committed") throw conflict()
  const consentVersion = await currentConsent(client, owner.userId)
  if (consentVersion === undefined) return
  const receipt = Object.freeze({ [PREPARED]: true as const })
  preparations.set(receipt, { client, owner: Object.freeze({ ...owner }), xid8: lock.xid8,
    consentVersion })
  return receipt
}

function coverageInvalidation(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== 3) return
  const row = value as Record<string, unknown>
  return row.status === "invalidated" && row.reason === "coverage_unavailable"
    && isRootTaskHistoryEligibleSourceGeneration(row.generation) ? row.generation : undefined
}
function startPayload(value: unknown): Row | undefined {
  let parsed = value
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed) as unknown } catch { return } }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
  const prototype = Object.getPrototypeOf(parsed)
  return prototype === Object.prototype || prototype === null ? parsed as Row : undefined
}

/** Stages a fresh generation-bound v3 advance only after exact terminal invalidation. */
export async function stageExplicitObjectiveTerminalBuildRefresh(client: Client,
  owner: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock,
  prepared: ExplicitObjectiveTerminalBuildRefresh | undefined, result: RootTaskHistoryEligibleTerminalMaintenanceResult): Promise<boolean> {
  const generation = coverageInvalidation(result)
  if (!generation || !prepared) return false
  const proof = preparations.get(prepared as object)
  if (!proof || proof.client !== client || proof.owner.userId !== owner.userId || proof.owner.sessionId !== owner.sessionId
    || proof.owner.turnId !== owner.turnId || proof.owner.rootTaskId !== owner.rootTaskId || proof.xid8 !== lock.xid8) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const consentVersion = await currentConsent(client, owner.userId)
  if (consentVersion !== proof.consentVersion) throw conflict()
  const stored = await client.query<Row>(`SELECT "userId","semanticsVersion","generation"::text AS "generation","consentVersion"
    FROM "agent_root_history_eligible_source_generations" WHERE "userId"=$1 AND "semanticsVersion"=$2 FOR UPDATE`,
  [owner.userId, SEMANTICS])
  const row = rowResult(stored.rows, stored.rowCount)
  if (!row || row.userId !== owner.userId || row.semanticsVersion !== SEMANTICS || row.generation !== generation
    || row.consentVersion !== consentVersion || !isRootTaskHistoryEligibleSourceGeneration(row.generation)) throw conflict()

  const start = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","type","actor","itemId","correlationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "idempotencyKey"=$1 FOR SHARE`, [`turn:${owner.turnId}:event:turn-started`])
  if (start.rows.length === 0 && start.rowCount === 0) return false
  if (start.rowCount !== 1 || start.rows.length !== 1) throw conflict()
  const event = start.rows[0]!, payload = startPayload(event.payload)
  if (!canonicalId(event.id) || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId
    || event.taskId !== owner.rootTaskId || event.type !== "turn.started" || event.actor !== "orchestrator"
    || event.itemId !== null || event.correlationId !== owner.turnId || event.idempotencyKey !== `turn:${owner.turnId}:event:turn-started`
    || payload?.taskId !== owner.rootTaskId || payload.rootTaskId !== owner.rootTaskId) throw conflict()
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, { userId: owner.userId }, {
    sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, nativeStartEventId: event.id,
  }, lock, "explicit-objective-v3")
  if (!anchor) throw conflict()
  const staged = await persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent(client, { userId: owner.userId }, owner.sessionId,
    { kind: "advance", expectedConsentVersion: consentVersion, expectedSourceGeneration: generation }, anchor)
  if (staged.status !== "exact" || staged.sessionId !== owner.sessionId || !staged.jobId) throw conflict()
  return true
}
