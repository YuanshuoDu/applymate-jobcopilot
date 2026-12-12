import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8,
  type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import {
  readRootTaskHistoryEligibleSourceGenerationForUpdate,
} from "./root-task-history-eligible-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
type ScopeSnapshot = Readonly<{ scope: Scope; lock: RootTaskHistoryChronologyLock; userId: string; semanticsVersion: number; xid8: string }>
type Row = Record<string, unknown>
const ADMISSION_BRAND: unique symbol = Symbol("root-task-history-generation-admission")

export type RootTaskHistoryEligibleGenerationAdmission = Readonly<{
  readonly [ADMISSION_BRAND]: true
  client: Client; userId: string; semanticsVersion: number; generation: string
  lock: RootTaskHistoryChronologyLock; xid8: string
}>
export type RootTaskHistoryEligibleGenerationAdmissionResult = Readonly<{ status: "dormant" }>
  | Readonly<{ status: "admitted"; admission: RootTaskHistoryEligibleGenerationAdmission }>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history generation admission could not be verified.")
}
function hasAdmissionBrand(value: unknown): value is RootTaskHistoryEligibleGenerationAdmission {
  try { return !!value && typeof value === "object" && !Array.isArray(value) && Reflect.get(value, ADMISSION_BRAND) === true }
  catch { return false }
}
function exactScope(value: unknown): Scope {
  let keys: (string | symbol)[]
  try { keys = value && typeof value === "object" && !Array.isArray(value) ? Reflect.ownKeys(value) : [] }
  catch { throw conflict() }
  if (keys.length !== 2 || !keys.includes("userId") || !keys.includes("semanticsVersion")) throw conflict()
  const scope = value as Scope
  if (!isEligibleHistoryIdentifier(scope.userId) || Buffer.from(scope.userId, "utf8").toString("utf8") !== scope.userId
    || !isRootTaskHistoryCoverageSemanticsVersion(scope.semanticsVersion)) throw conflict()
  return Object.freeze({ userId: scope.userId, semanticsVersion: scope.semanticsVersion })
}
function capture(scope: Scope, lock: RootTaskHistoryChronologyLock): ScopeSnapshot {
  const normalized = exactScope(scope), userId = normalized.userId
  const lockOwnerId = lock?.userId, xid8 = lock?.xid8
  if (!lock || lockOwnerId !== userId || parseRootTaskHistoryChronologyXid8(xid8) === undefined) throw conflict()
  return Object.freeze({ scope: normalized, lock, userId, semanticsVersion: normalized.semanticsVersion, xid8 })
}
function assertCapture(snapshot: ScopeSnapshot): void {
  if (snapshot.lock.userId !== snapshot.userId || snapshot.lock.xid8 !== snapshot.xid8) throw conflict()
}
function exactStoredGeneration(row: Row, snapshot: ScopeSnapshot): string {
  if (row.userId !== snapshot.userId || row.semanticsVersion !== snapshot.semanticsVersion
    || row.generation !== "1" || !isRootTaskHistoryEligibleSourceGeneration(row.generation)) throw conflict()
  return row.generation
}

/** Initializes only an absent generation; an existing owner row is preserved exactly. */
export async function bootstrapRootTaskHistoryEligibleSourceGeneration(client: Client, scope: Scope,
  lock: RootTaskHistoryChronologyLock): Promise<Readonly<{ status: "initialized" | "existing"; generation: string }>> {
  const snapshot = capture(scope, lock)
  if (snapshot.semanticsVersion === 3) throw conflict()
  const current = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, snapshot.scope, lock)
  assertCapture(snapshot)
  if (current.status === "exact") return { status: "existing", generation: current.generation }

  await assertRootTaskHistoryChronologyTransaction(client, snapshot.userId, lock)
  assertCapture(snapshot)
  const inserted = await client.query<Row>(`INSERT INTO "agent_root_history_eligible_source_generations"
      ("userId", "semanticsVersion", "generation") VALUES ($1, $2, 1::bigint)
    ON CONFLICT ("userId", "semanticsVersion") DO NOTHING
    RETURNING "userId", "semanticsVersion", "generation"::text AS "generation"`, [snapshot.userId, snapshot.semanticsVersion])
  assertCapture(snapshot)
  if (inserted.rowCount === 1 && inserted.rows.length === 1 && inserted.rows[0]) {
    return { status: "initialized", generation: exactStoredGeneration(inserted.rows[0], snapshot) }
  }
  if (inserted.rowCount !== 0 || inserted.rows.length !== 0) throw conflict()
  const raced = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, snapshot.scope, lock)
  assertCapture(snapshot)
  if (raced.status !== "exact") throw conflict()
  return { status: "existing", generation: raced.generation }
}

/** Locks an existing generation for a future terminal writer; absence remains dormant. */
export async function admitRootTaskHistoryEligibleSourceGeneration(client: Client, scope: Scope,
  lock: RootTaskHistoryChronologyLock): Promise<RootTaskHistoryEligibleGenerationAdmissionResult> {
  const snapshot = capture(scope, lock)
  const current = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, snapshot.scope, lock)
  assertCapture(snapshot)
  if (current.status === "absent") return { status: "dormant" }
  await assertRootTaskHistoryChronologyTransaction(client, snapshot.userId, lock)
  assertCapture(snapshot)
  return { status: "admitted", admission: Object.freeze({ [ADMISSION_BRAND]: true as const, client,
    userId: snapshot.userId, semanticsVersion: snapshot.semanticsVersion, generation: current.generation,
    lock, xid8: snapshot.xid8 }) }
}

/** Revalidates the original client, chronology transaction, owner scope and locked generation row. */
export async function revalidateRootTaskHistoryEligibleSourceGenerationAdmission(client: Client, scope: Scope,
  admission: RootTaskHistoryEligibleGenerationAdmission): Promise<void> {
  if (!hasAdmissionBrand(admission)) throw conflict()
  const snapshot = capture(scope, admission.lock)
  if (client !== admission.client
    || admission.userId !== snapshot.userId || admission.semanticsVersion !== snapshot.semanticsVersion
    || admission.xid8 !== snapshot.xid8 || !isRootTaskHistoryEligibleSourceGeneration(admission.generation)) throw conflict()
  const current = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, snapshot.scope, admission.lock)
  assertCapture(snapshot)
  if (current.status !== "exact" || current.generation !== admission.generation) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, snapshot.userId, admission.lock)
  assertCapture(snapshot)
}
