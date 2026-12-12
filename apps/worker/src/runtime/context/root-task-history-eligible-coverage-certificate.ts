import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { isRootTaskHistoryCoverageSemanticsVersion } from "./root-task-history-origin.js"
import {
  assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock,
} from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { readRootTaskHistoryEligibleVerifierCheckpoint } from "./root-task-history-eligible-verifier-checkpoint.js"
import { readRootTaskHistoryEligibleSourceGenerationForUpdate } from "./root-task-history-eligible-generation.js"

type Queryable = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; semanticsVersion: number }>
export type RootTaskHistoryEligibleCoverageCertificate = Scope & Readonly<{
  sourceGeneration: string
  producerRevision: string
  verifierRevision: string
}>
type Certificate = RootTaskHistoryEligibleCoverageCertificate
type Exact = Readonly<{ status: "exact"; certificate: Certificate }>
type Unavailable = Readonly<{ status: "unavailable" }>
type Issued = (Exact & Readonly<{ replayed: boolean }>) | Readonly<{ status: "conflict" }>

const UNAVAILABLE: Unavailable = Object.freeze({ status: "unavailable" })
const MAX_INT8 = 9223372036854775807n
const SAVEPOINT = "root_history_eligible_coverage_certificate"
const activeSavepoints = new WeakSet<Queryable>()
const FIELDS = ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const
const SELECT_CERTIFICATE = `SELECT "userId", "semanticsVersion", "sourceGeneration"::text AS "sourceGeneration",
  "producerRevision"::text AS "producerRevision", "verifierRevision"::text AS "verifierRevision"
  FROM "agent_root_history_eligible_coverage_certificates" WHERE "userId"=$1 AND "semanticsVersion"=$2`

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history coverage certificate could not be verified.")
}

function parseScope(input: Scope): Scope | null {
  if (!input || typeof input !== "object" || Reflect.ownKeys(input).length !== 2) return null
  const userId: unknown = Object.getOwnPropertyDescriptor(input, "userId")?.value
  const semanticsVersion: unknown = Object.getOwnPropertyDescriptor(input, "semanticsVersion")?.value
  if (!isEligibleHistoryIdentifier(userId) || Buffer.from(userId, "utf8").toString("utf8") !== userId
    || !isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) return null
  return { userId, semanticsVersion }
}

function positiveInt8(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return false
  const integer = BigInt(value)
  return integer <= MAX_INT8 && integer.toString() === value
}

function sameCertificate(left: Certificate, right: Certificate): boolean {
  return FIELDS.every(field => left[field] === right[field])
}

async function currentAuthority(client: Queryable, scope: Scope, lock: RootTaskHistoryChronologyLock): Promise<Certificate | null> {
  const verified = await readRootTaskHistoryEligibleVerifierCheckpoint(client, scope, lock)
  // The verifier read binds the current generation and exhausted producer revision before admitting its checkpoint.
  if (verified.status !== "exact" || verified.checkpoint.phase !== "scans_exhausted"
    || verified.checkpoint.userId !== scope.userId || verified.checkpoint.semanticsVersion !== scope.semanticsVersion) return null
  const { userId, semanticsVersion, sourceGeneration, producerRevision, revision } = verified.checkpoint
  return Object.freeze({ userId, semanticsVersion, sourceGeneration, producerRevision, verifierRevision: revision })
}

async function readStored(client: Queryable, scope: Scope, mode: "FOR SHARE" | "FOR UPDATE"): Promise<Certificate | null> {
  const result = await client.query<Record<string, unknown>>(`${SELECT_CERTIFICATE} ${mode}`, [scope.userId, scope.semanticsVersion])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  if (result.rows.length === 0) return null
  const row = result.rows[0]
  if (!row || Reflect.ownKeys(row).length !== FIELDS.length || FIELDS.some(field => !Object.hasOwn(row, field))
    || row.userId !== scope.userId || row.semanticsVersion !== scope.semanticsVersion
    || !positiveInt8(row.sourceGeneration) || !positiveInt8(row.producerRevision) || !positiveInt8(row.verifierRevision)) {
    throw conflict()
  }
  return Object.freeze({ ...scope, sourceGeneration: row.sourceGeneration,
    producerRevision: row.producerRevision, verifierRevision: row.verifierRevision })
}

async function writeExact(client: Queryable, next: Certificate, previous: Certificate | null): Promise<void> {
  const values = [next.userId, next.semanticsVersion, next.sourceGeneration, next.producerRevision, next.verifierRevision]
  const result = previous
    ? await client.query(`UPDATE "agent_root_history_eligible_coverage_certificates"
        SET "sourceGeneration"=$3::bigint, "producerRevision"=$4::bigint, "verifierRevision"=$5::bigint
        WHERE "userId"=$1 AND "semanticsVersion"=$2 AND "sourceGeneration"=$6::bigint
          AND "producerRevision"=$7::bigint AND "verifierRevision"=$8::bigint
          AND "sourceGeneration"<$3::bigint RETURNING 1`,
    [...values, previous.sourceGeneration, previous.producerRevision, previous.verifierRevision])
    : await client.query(`INSERT INTO "agent_root_history_eligible_coverage_certificates"
        ("userId","semanticsVersion","sourceGeneration","producerRevision","verifierRevision")
        VALUES ($1,$2,$3::bigint,$4::bigint,$5::bigint)
        ON CONFLICT ("userId","semanticsVersion") DO NOTHING RETURNING 1`, values)
  if (result.rowCount !== 1 || result.rows.length !== 1) throw conflict()
}

async function inSavepoint<T>(
  client: Queryable, input: Scope, lock: RootTaskHistoryChronologyLock, mode: "read" | "issue",
  operation: (scope: Scope) => Promise<T>,
): Promise<T | Unavailable> {
  if (activeSavepoints.has(client)) return UNAVAILABLE
  let opened = false
  try {
    activeSavepoints.add(client)
    const scope = parseScope(input)
    if (!scope) return UNAVAILABLE
    await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
    const saved = await client.query(`SAVEPOINT ${SAVEPOINT}`)
    opened = true
    if (saved.command !== "SAVEPOINT") throw conflict()
    const result = await operation(scope)
    if ((await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw conflict()
    return result
  } catch {
    if (opened) {
      try {
        if ((await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)).command !== "ROLLBACK"
          || (await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw conflict()
      } catch {
        // If a write cannot be undone here, the transaction owner must roll back.
        if (mode === "issue") throw conflict()
      }
    }
    return UNAVAILABLE
  } finally {
    activeSavepoints.delete(client)
  }
}

/** Private proof only, scoped to the caller's existing chronology transaction. */
export async function readRootTaskHistoryEligibleCoverageCertificate(
  client: Queryable, input: Scope, lock: RootTaskHistoryChronologyLock,
): Promise<Exact | Unavailable> {
  return inSavepoint(client, input, lock, "read", async scope => {
    const authority = await currentAuthority(client, scope, lock)
    if (!authority) return UNAVAILABLE
    const certificate = await readStored(client, scope, "FOR SHARE")
    return certificate && sameCertificate(certificate, authority) ? { status: "exact", certificate } : UNAVAILABLE
  })
}

/** Strict terminal-transaction read: stale rows stay unavailable; SQL failures remain visible to the owner. */
export async function readRootTaskHistoryEligibleCoverageCertificateStrict(
  client: Queryable, input: Scope, lock: RootTaskHistoryChronologyLock,
): Promise<Exact | Unavailable> {
  const scope = parseScope(input)
  if (!scope) return UNAVAILABLE
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  const generation = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, scope, lock)
  if (generation.status !== "exact") return UNAVAILABLE

  // Compare the stored generation before reading checkpoints; a stale certificate needs no verifier probe.
  let stored: Certificate | null
  try { stored = await readStored(client, scope, "FOR SHARE") }
  catch (error: unknown) {
    if (error instanceof TurnEngineError && error.code === "persistence_conflict") return UNAVAILABLE
    throw error
  }
  if (!stored || stored.sourceGeneration !== generation.generation) return UNAVAILABLE

  let authority: Certificate | null
  try { authority = await currentAuthority(client, scope, lock) }
  catch (error: unknown) {
    if (error instanceof TurnEngineError && error.code === "persistence_conflict") return UNAVAILABLE
    throw error
  }
  return authority && sameCertificate(stored, authority) ? { status: "exact", certificate: stored } : UNAVAILABLE
}

/** Seals only the current scans-exhausted proof without changing either checkpoint. */
export async function issueRootTaskHistoryEligibleCoverageCertificate(
  client: Queryable, input: Scope, lock: RootTaskHistoryChronologyLock,
): Promise<Issued | Unavailable> {
  return inSavepoint(client, input, lock, "issue", async scope => {
    const authority = await currentAuthority(client, scope, lock)
    if (!authority) return UNAVAILABLE
    const previous = await readStored(client, scope, "FOR UPDATE")
    if (previous && sameCertificate(previous, authority)) return { status: "exact", replayed: true, certificate: previous }
    if (previous && BigInt(previous.sourceGeneration) >= BigInt(authority.sourceGeneration)) return { status: "conflict" }

    await writeExact(client, authority, previous)
    const saved = await readStored(client, scope, "FOR SHARE")
    const current = await currentAuthority(client, scope, lock)
    if (!saved || !sameCertificate(saved, authority) || !current || !sameCertificate(current, authority)) throw conflict()
    return { status: "exact", replayed: false, certificate: saved }
  })
}
