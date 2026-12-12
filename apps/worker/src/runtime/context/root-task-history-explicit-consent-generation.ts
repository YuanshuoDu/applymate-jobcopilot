import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8,
  type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Stored = Readonly<{ status: "absent" }> | Readonly<{
  status: "exact"; sourceGeneration: string; consentVersion: number
}> | Readonly<{ status: "invalid" }>
type CapturedIntent = Readonly<{ kind: "bootstrap" }> | Readonly<{ kind: "advance"; expectedSourceGeneration: string }>
type Capture = Readonly<{ userId: string; epoch: number; intent: CapturedIntent; lock: RootTaskHistoryChronologyLock; xid8: string }>
export type RootTaskHistoryExplicitConsentBuildIntent = Readonly<{
  kind: "bootstrap"; expectedConsentVersion: number
}> | Readonly<{ kind: "advance"; expectedConsentVersion: number; expectedSourceGeneration: string }>
export type RootTaskHistoryExplicitConsentBuildResult<T> = Readonly<{ status: "unavailable" }>
  | Readonly<{ status: "bootstrapped"; sourceGeneration: string; replayed: boolean }>
  | Readonly<{ status: "advanced"; sourceGeneration: string; value: T }>
export type RootTaskHistoryExplicitConsentGenerationRead = Readonly<{ status: "unavailable" }>
  | Readonly<{ status: "exact"; sourceGeneration: string; consentVersion: number }>
export type RootTaskHistoryExplicitConsentGenerationStamp = Readonly<{ status: "unavailable" | "absent" }>
  | Readonly<{ status: "older" | "current" | "future"; sourceGeneration: string; consentVersion: number }>

const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
const MAX_GENERATION = 9223372036854775807n

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history consent generation could not be verified.")
}
function validEpoch(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" && value >= 0 && value <= 2_147_483_647
}
function exactFields(value: unknown, fields: readonly string[]): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const keys = Reflect.ownKeys(value)
    return keys.length === fields.length && fields.every(field => {
      const property = Object.getOwnPropertyDescriptor(value, field)
      return property?.enumerable === true && Object.hasOwn(property, "value")
    })
  } catch { return false }
}
function capture(userId: string, intent: RootTaskHistoryExplicitConsentBuildIntent, lock: RootTaskHistoryChronologyLock): Capture {
  const bootstrapShape = exactFields(intent, ["kind", "expectedConsentVersion"])
  const advanceShape = exactFields(intent, ["kind", "expectedConsentVersion", "expectedSourceGeneration"])
  let kind: unknown, epoch: unknown, expectedSourceGeneration: unknown
  try {
    if (bootstrapShape || advanceShape) {
      kind = Object.getOwnPropertyDescriptor(intent, "kind")?.value
      epoch = Object.getOwnPropertyDescriptor(intent, "expectedConsentVersion")?.value
      expectedSourceGeneration = advanceShape ? Object.getOwnPropertyDescriptor(intent, "expectedSourceGeneration")?.value : undefined
    }
  } catch { throw conflict() }
  const bootstrap = bootstrapShape && kind === "bootstrap"
  const advancing = advanceShape && kind === "advance" && isRootTaskHistoryEligibleSourceGeneration(expectedSourceGeneration)
  if ((!bootstrap && !advancing) || !isEligibleHistoryIdentifier(userId)
    || Buffer.from(userId, "utf8").toString("utf8") !== userId || !validEpoch(epoch)) throw conflict()
  const lockOwner = lock?.userId, xid8 = lock?.xid8
  if (!lock || lockOwner !== userId || parseRootTaskHistoryChronologyXid8(xid8) === undefined) throw conflict()
  let capturedIntent: CapturedIntent
  if (bootstrap) capturedIntent = Object.freeze({ kind: "bootstrap" as const })
  else {
    if (typeof expectedSourceGeneration !== "string" || !isRootTaskHistoryEligibleSourceGeneration(expectedSourceGeneration)) throw conflict()
    capturedIntent = Object.freeze({ kind: "advance" as const, expectedSourceGeneration })
  }
  return Object.freeze({ userId, epoch, intent: capturedIntent, lock, xid8 })
}
function assertCapture(value: Capture): void {
  if (value.lock.userId !== value.userId || value.lock.xid8 !== value.xid8) throw conflict()
}
function storedRow(row: Row, value: Capture): Stored {
  const generation = row.generation, consentVersion = row.consentVersion
  if (row.userId !== value.userId || row.semanticsVersion !== 3
    || !isRootTaskHistoryEligibleSourceGeneration(generation) || !validEpoch(consentVersion)) return { status: "invalid" }
  return { status: "exact", sourceGeneration: generation, consentVersion }
}
async function readStored(client: Client, value: Capture, forUpdate: boolean): Promise<Stored> {
  await assertRootTaskHistoryChronologyTransaction(client, value.userId, value.lock)
  assertCapture(value)
  const result = await client.query<Row>(`SELECT "userId", "semanticsVersion", "generation"::text AS "generation", "consentVersion"
    FROM "agent_root_history_eligible_source_generations" WHERE "userId" = $1 AND "semanticsVersion" = $2${forUpdate ? " FOR UPDATE" : ""}`,
  [value.userId, 3])
  assertCapture(value)
  if (result.rowCount !== result.rows.length || result.rows.length > 1) return { status: "invalid" }
  const row = result.rows[0]
  return row ? storedRow(row, value) : { status: "absent" }
}
async function userConsentIsCurrent(client: Client, value: Capture): Promise<boolean> {
  const result = await client.query<Row>(`SELECT "id", "agentTaskHistoryMemoryEnabled", "agentTaskHistoryMemoryConsentVersion"
    FROM "User" WHERE "id" = $1`, [value.userId])
  assertCapture(value)
  if (result.rowCount !== result.rows.length || result.rows.length > 1) return false
  const row = result.rows[0]
  return row?.id === value.userId && row.agentTaskHistoryMemoryEnabled === true
    && row.agentTaskHistoryMemoryConsentVersion === value.epoch
}
async function insertInitial(client: Client, value: Capture): Promise<string> {
  const result = await client.query<Row>(`INSERT INTO "agent_root_history_eligible_source_generations"
      ("userId", "semanticsVersion", "generation", "consentVersion") VALUES ($1, $2, 1::bigint, $3)
    RETURNING "userId", "semanticsVersion", "generation"::text AS "generation", "consentVersion"`,
  [value.userId, 3, value.epoch])
  assertCapture(value)
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1 || !row) throw conflict()
  const saved = storedRow(row, value)
  if (saved.status !== "exact" || saved.sourceGeneration !== "1" || saved.consentVersion !== value.epoch) throw conflict()
  return saved.sourceGeneration
}
async function advanceEpoch(client: Client, value: Capture, stored: Extract<Stored, { status: "exact" }>): Promise<string> {
  const result = await client.query<Row>(`UPDATE "agent_root_history_eligible_source_generations" AS existing
    SET "generation" = existing."generation" + 1::bigint, "consentVersion" = $5
    WHERE existing."userId" = $1 AND existing."semanticsVersion" = $2 AND existing."generation" = $3::bigint
      AND existing."consentVersion" = $4 AND existing."generation" < ${MAX_GENERATION}::bigint
    RETURNING existing."userId", existing."semanticsVersion", existing."generation"::text AS "generation", existing."consentVersion"`,
  [value.userId, 3, stored.sourceGeneration, stored.consentVersion, value.epoch])
  assertCapture(value)
  const row = result.rows[0], saved = row && storedRow(row, value)
  if (result.rowCount !== 1 || result.rows.length !== 1 || saved?.status !== "exact"
    || BigInt(saved.sourceGeneration) !== BigInt(stored.sourceGeneration) + 1n || saved.consentVersion !== value.epoch) throw conflict()
  return saved.sourceGeneration
}

/** Reads only the exact stamped v3 row; the caller holds consent authority and owner chronology. */
export async function readRootTaskHistoryExplicitConsentGeneration(client: Client, userId: string,
  expectedConsentVersion: number, lock: RootTaskHistoryChronologyLock): Promise<RootTaskHistoryExplicitConsentGenerationRead> {
  const value = capture(userId, { kind: "bootstrap", expectedConsentVersion }, lock)
  const stored = await readStored(client, value, false)
  return stored.status === "exact" && stored.consentVersion === value.epoch
    ? { status: "exact", sourceGeneration: stored.sourceGeneration, consentVersion: stored.consentVersion } : UNAVAILABLE
}

/** Classifies the read-only v3 stamp while the caller holds chronology and current consent locks. */
export async function classifyRootTaskHistoryExplicitConsentGenerationStamp(client: Client, userId: string,
  expectedConsentVersion: number, lock: RootTaskHistoryChronologyLock): Promise<RootTaskHistoryExplicitConsentGenerationStamp> {
  const value = capture(userId, { kind: "bootstrap", expectedConsentVersion }, lock)
  const stored = await readStored(client, value, false)
  if (stored.status === "absent") return { status: "absent" }
  if (stored.status !== "exact") return UNAVAILABLE
  const status = stored.consentVersion < value.epoch ? "older"
    : stored.consentVersion === value.epoch ? "current" : "future"
  return { status, sourceGeneration: stored.sourceGeneration, consentVersion: stored.consentVersion }
}

/** Mutates v3 generation only after consent, exact generation admission and the native anchor all pass. */
export async function runRootTaskHistoryExplicitConsentGenerationBuild<T>(client: Client, userId: string,
  intent: RootTaskHistoryExplicitConsentBuildIntent, lock: RootTaskHistoryChronologyLock,
  authorize: () => Promise<boolean>, advance: (generation: string) => Promise<T | undefined>): Promise<RootTaskHistoryExplicitConsentBuildResult<T>> {
  const value = capture(userId, intent, lock)
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0))", [value.userId])
  assertCapture(value)
  if (!await userConsentIsCurrent(client, value)) return UNAVAILABLE
  const current = await readStored(client, value, true)
  if (current.status === "invalid") throw conflict()
  const bootstrap = value.intent.kind === "bootstrap"
  if (!bootstrap && (current.status !== "exact" || current.sourceGeneration !== value.intent.expectedSourceGeneration
    || current.consentVersion !== value.epoch)) return UNAVAILABLE
  if (bootstrap && current.status === "exact" && current.consentVersion > value.epoch) throw conflict()
  const authorized = await authorize()
  assertCapture(value)
  if (!authorized) return UNAVAILABLE

  let generation: string, replayed = false, built: T | undefined
  if (bootstrap) {
    if (current.status === "absent") generation = await insertInitial(client, value)
    else if (current.consentVersion === value.epoch) {
      generation = current.sourceGeneration
      replayed = true
    } else generation = await advanceEpoch(client, value, current)
  } else {
    if (current.status !== "exact") return UNAVAILABLE
    generation = current.sourceGeneration
    built = await advance(generation)
    if (built === undefined) return UNAVAILABLE
  }

  if (!await userConsentIsCurrent(client, value)) return UNAVAILABLE
  const verified = await readStored(client, value, true)
  if (verified.status !== "exact" || verified.sourceGeneration !== generation || verified.consentVersion !== value.epoch) return UNAVAILABLE
  return bootstrap ? { status: "bootstrapped", sourceGeneration: generation, replayed }
    : { status: "advanced", sourceGeneration: generation, value: built as T }
}
